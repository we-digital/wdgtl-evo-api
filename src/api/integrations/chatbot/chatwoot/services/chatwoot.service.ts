import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { InstanceDto } from '@api/dto/instance.dto';
import { Options, Quoted, SendAudioDto, SendMediaDto, SendTextDto } from '@api/dto/sendMessage.dto';
import { FromMeOrigin, fromMeOrigin } from '@api/integrations/channel/whatsapp/api-sent-messages';
import {
  mediaContentType,
  resolveChatwootAttachmentMetadata,
} from '@api/integrations/channel/whatsapp/media-message-metadata';
import { persistNativeForwardMessage } from '@api/integrations/channel/whatsapp/persist-native-forward-message';
import {
  ChatwootDto,
  ChatwootHistoryMappingReconcileDto,
  ChatwootHistoryRecoveryBatchDto,
  ChatwootHistorySyncBatchDto,
  ChatwootHistorySyncDto,
} from '@api/integrations/chatbot/chatwoot/dto/chatwoot.dto';
import { postgresClient } from '@api/integrations/chatbot/chatwoot/libs/postgres.client';
import { albumQuoteAnchor } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-album-quote';
import {
  buildChatwootOutboundProvenance,
  validateChatwootAutoReplyBinding,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-auto-reply-binding';
import {
  AvatarMarker,
  AvatarSyncJob,
  AvatarSyncQueue,
  chatwootContactJid,
  DEFAULT_AVATAR_SYNC_OPTIONS,
  markerIsFresh,
  reusableWhatsappUrl,
  whatsappPictureId,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-avatar-sync';
import { linkBusNativeRows } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-bus-native-link';
import { classifyCachedHistoryRecord } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-cached-history-record';
import {
  CACHED_MEDIA_FILE_LIMIT,
  cachedHistoryMediaType,
  cachedMediaMIMEsEqual,
  nativeCachedMediaPayload,
  prepareCachedRecoveryMedia,
  readRetainedRecoveryMedia,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-cached-media';
import { withCanonicalChatwootMessageBinding } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-canonical-message-binding';
import {
  buildWhatsappGroupParticipantSnapshots,
  extractWhatsappMentionJids,
  formatIncomingWhatsappMentions,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-channel-mentions';
import {
  buildContactDeliveredRequest,
  buildProviderAckTimeoutRequest,
  chunkMessageIds,
  CoalescedContactDelivered,
  ContactDeliveredCoalescer,
  groupAckTimeouts,
  PROVIDER_ACK_SWEEP_MS,
  providerAckTimeoutMs,
  ProviderAckWatchdog,
  RecentKeys,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-contact-delivered';
import {
  checkContactReachability,
  CONTACT_REACHABILITY_EVENT,
  ContactReachabilityReply,
  LocalLookupBudgetStore,
  LookupBudgetStore,
  parseReachabilityPhones,
  RedisLookupBudgetStore,
  takeLookupBudget,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-contact-reachability';
import {
  buildContactReadRequest,
  CoalescedContactRead,
  ContactReadCoalescer,
  ContactReadTarget,
  contactReadTarget,
  isRetryableContactReadStatus,
  nextContactReadDelay,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-contact-read';
import { extractChatwootContacts } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-contact-sync';
import {
  DAILY_COMPARE_CACHE,
  DAILY_COMPARE_KEY,
  dailyCompareReads,
  isCompareState,
  isDailyCompareMode,
  msUntil,
  runDailyCompare,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-daily-compare';
import {
  buildChatwootDeliveryFailureUpdate,
  buildChatwootDeliverySuccessUpdate,
  BUS_OUTBOUND_INVALID,
  ChatwootProviderContext,
  ChatwootProviderDeliveryPart,
  isChatwootDeliveryFailureAcknowledged,
  isChatwootMessageDeletion,
  isChatwootMessageEdit,
  isChatwootNativeArchiveProbe,
  isChatwootNativeMuteProbe,
  isChatwootNativePinProbe,
  isChatwootProviderDeliveryAcknowledged,
  isDeliverableChatwootOutgoing,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-delivery-status';
import { recoverEncryptedHistoryEdit } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-encrypted-history-edit';
import {
  bareWhatsappPhoneJid,
  GroupCreateCoordinator,
  GroupCreateError,
  groupCreateInstanceEnabled,
  groupCreatePeerAllowlistActive,
  GroupCreateStore,
  groupCreateStoreKey,
  LocalGroupCreateStore,
  parseGroupCreateRequest,
  parseGroupStatusRequest,
  RedisGroupCreateStore,
  runGroupCreate,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-group-create';
import { legacyWhatsappGroupContent } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-group-display';
import { groupResolveStats } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-group-resolve-stats';
import { heicMediaAsJpeg } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-heic-jpeg';
import { preserveAlbumContainers } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-history-album';
import {
  ignoresHistoryPeer,
  persistHistoryIngress,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-history-ingress';
import { reconcileHistoryMessageBinding } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-history-message-binding';
import {
  chatwootInboxCacheKey,
  dedupeHistoryMessagesBySourceId,
  historyRecoveryDestination,
  isGroupJid,
  isLidJid,
  isPhoneJid,
  matchesHistoryRecoveryDestination,
  normalizeStoredHistoryMessages,
  prepareStoredHistoryRecoveryMessage,
  resolveProviderClientContext,
  selectUniqueChatwootInbox,
  toCanonicalHistoryJid,
  toChatwootSourceId,
  uniqueHistoryRecoveryInboxId,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-history-sync';
import {
  acquireFullHistoryCapacity,
  acquireHistoryWriter,
  enqueueIncrementalHistorySync,
  tryAcquireHistoryWriter,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-history-sync-coordinator';
import {
  assertIgnoredEditOriginalIdentity,
  captureMissingEncryptedEditOriginal,
  captureMissingPlaintextEditOriginal,
  CONFLICTING_TEXT_EDIT_REJECTION,
  IGNORED_HISTORY_EDIT_REASON,
  ignoredHistoryEditFailure,
  IgnoredHistoryEditKind,
  IgnoredMissingEncryptedOriginalProof,
  IgnoredMissingPlaintextOriginalProof,
  IgnoredNullEditProof,
  ignoredNullEditProof,
  isUnavailableNullEditOriginal,
  UNAVAILABLE_ORIGINAL_EDIT_REASON,
  UnavailableOriginalEditProof,
  UnavailableOriginalEditState,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-ignored-history-edit';
import { chatwootImport } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper';
import {
  prismaNativeGapReader,
  prismaNativeGapWriter,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-native-gaps';
import {
  canonicalInboundBody,
  inboundAcceptedSourceHashes,
  inboundHistoryDocumentProjection,
  inboundNativeSnapshot,
  inboundSourceCandidates,
  inboundSourceIdentityHash,
  isBlankNativeCopy,
  isBlankReactionTwin,
  isInboundTransportOnly,
  MAX_NATIVE_COPIES,
  NATIVE_COPY_QUERY_LIMIT,
  resolveInboundNativeBody,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-native-source';
import {
  ChatwootInboundPrismaStore,
  INBOUND_RETENTION_MS,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-prisma-store';
import {
  ChatwootInboundQueue,
  InboundDelivery,
  inboundDeliveryId,
  inboundLedgerHash,
  inboundLedgerPayloadIntact,
  inboundPayloadHash,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-queue';
import { prismaRecoveryWriter } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-recovery';
import {
  ChatwootIngressDeliveryFence,
  chatwootIngressDeliveryKey,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-ingress-delivery-fence';
import {
  buildChatwootEvoRouteBinding,
  buildChatwootIngressAttributes,
  CHATWOOT_WHATSAPP_READ_SOURCE,
  chatwootEvoInboxAttributes,
  ChatwootEvoRouteBinding,
  chatwootEvoRouteBindingsEqual,
  extractChatwootIngressMentionJids,
  isChatwootLinkedClientSentEvent,
  selectChatwootPhysicalReceiverNumber,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-ingress-scope';
import {
  lateSince,
  lateVerdict,
  mayGoHistoryWay,
  NumberLinks,
  tryAgain,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-late-message';
import {
  describeChatwootError,
  LidReconcileScheduler,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-lid-reconcile';
import {
  deliverWithoutMedia,
  mediaFailureKind,
  mediaUnavailableContent,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-media-unavailable';
import {
  getExactChatwootMessage,
  isChatwootOutgoingMessageType,
  unwrapChatwootPayload,
  updateChatwootMessageJson,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-message-api';
import {
  isPhoneOnly,
  kindArrivedSoon,
  messageKindAsText,
  messageKindMarks,
  messageKindText,
  phoneOnlyReplacement,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-message-kinds';
import { reconcileNativeEventBinding } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-native-event-binding';
import {
  resolveNativeChatProbeId,
  shouldAttemptNativeForward,
  whatsappIdFromSourceId,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-native-guards';
import {
  findNativeMessageByKey,
  findQuotableNativeMessageByKey,
  NativeMessageKeyScope,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-native-message-key';
import {
  chatwootOutboundContactIdentity,
  chatwootOutboundDestination,
  validatesCurrentChatwootOutboundSnapshot,
  validatesLocalChatwootDeletionBinding,
  validatesLocalChatwootOutboundBinding,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-outbound-binding';
import {
  canReusePreparedOutboundSnapshot,
  ChatwootOutboundFenceBinding,
  outboundFenceSnapshotMaxAgeMs,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-outbound-fence';
import { ChatwootOutboundPrismaStore } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-outbound-prisma-store';
import {
  buildChatwootOutboundParts,
  CHATWOOT_OUTBOUND_ALBUM_NOT_NEEDED,
  chatwootNoLinkPreview,
  ChatwootOutboundOrigin,
  ChatwootOutboundPhase,
  ChatwootOutboundQueue,
  chatwootSendWithinMs,
  chatwootSharedContact,
  chatwootWebhookMessageCreatedAt,
  MIN_CHATWOOT_OUTBOUND_ALBUM_ITEMS,
  outboundFailureClass,
  StoredChatwootOutboundOperation,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-outbound-queue';
import {
  ChatwootOutboundWebhookHeaders,
  verifyChatwootOutboundWebhook,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-outbound-webhook-auth';
import {
  confirmProviderDeletionBeforeMarkingLocal,
  markWhatsappKeyDeleted,
  providerDeleteFastPath,
  ProviderDeleteLimiter,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-provider-deletion';
import {
  chatwootProviderEditRequest,
  ChatwootProviderEditTarget,
  chatwootProviderReactionRequest,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-provider-edit-request';
import { resolveWhatsappReactionKey } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-reaction-key';
import {
  buildWhatsappReactionActor,
  isAgentReactionWebhook,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-reactions';
import { buildExternalReadRequest } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-read-state';
import {
  chatwootErrorFields,
  inboundPresentUnverifiedClasses,
  inboundReceiverHttpError,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-receiver-errors';
import {
  chatwootReplyReferences,
  compactReplyToIds,
  extractWhatsappReplyParticipant,
  extractWhatsappReplyStanzaId,
  sameWhatsappUser,
  toChatwootWhatsappSourceId,
  whatsappQuotedMessageContent,
  WhatsappQuoteParticipant,
  whatsappReplyQuoteSnapshotText,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-reply-context';
import {
  readRetainedChatwootGroupVideo,
  readRetainedChatwootMedia,
  RetainedChatwootVideo,
  retainedVideoProxyUrl,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-retained-chatwoot-video';
import { readRetainedGroupMedia } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-retained-group-media';
import {
  retainedHistoryDisplayBody,
  retainedHistoryMedia,
  retainedTemplate,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-retained-history-formats';
import {
  qualifySupersededHistoryEdit,
  SUPERSEDED_HISTORY_EDIT_REASON,
  SupersededHistoryEdit,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-superseded-history-edit';
import {
  requireTrustedChatwootUrl,
  resolveTrustedChatwootBaseUrl,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-trusted-egress';
import { chatwootMarkdownToWhatsapp } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-whatsapp-text';
import { createHistoryDatabaseScope } from '@api/integrations/chatbot/chatwoot/utils/history-database-scope';
import {
  HISTORY_PAGE_SIZE,
  historySourceFingerprint,
  storedHistoryPages,
  withLockedHistoryDependencies,
} from '@api/integrations/chatbot/chatwoot/utils/history-memory-budget';
import { readStoredFile } from '@api/integrations/storage/s3/libs/minio.server';
import { PrismaRepository } from '@api/repository/repository.service';
import { CacheService } from '@api/services/cache.service';
import { WAMonitoringService } from '@api/services/monitor.service';
import {
  isChatwootOutboundEcho,
  isRetainedChatwootOutboundMessageId,
  OutboundMessageProvenance,
} from '@api/types/outbound-provenance';
import { Events } from '@api/types/wa.types';
import { CacheEngine } from '@cache/cacheengine';
import { redisClient } from '@cache/rediscache.client';
import { CacheConf, Chatwoot, ConfigService, Database, HttpServer } from '@config/env.config';
import { Logger } from '@config/logger.config';
import { BadRequestException } from '@exceptions';
import ChatwootClient, {
  ChatwootAPIConfig,
  contact,
  contact_inboxes,
  conversation,
  conversation_show,
  generic_id,
  inbox,
} from '@figuro/chatwoot-sdk';
import { request as chatwootRequest } from '@figuro/chatwoot-sdk/dist/core/request';
import { Chatwoot as ChatwootModel, Contact as ContactModel, Message as MessageModel, Prisma } from '@prisma/client';
import { formatCaughtError } from '@utils/formatCaughtError';
import i18next from '@utils/i18n';
import { sendTelemetry } from '@utils/sendTelemetry';
import { incomingWhatsappName, replaceableWhatsappName, whatsappContactName } from '@utils/whatsapp-contact-name';
import axios from 'axios';
import { WAMessageContent, WAMessageKey } from 'baileys';
import dayjs from 'dayjs';
import FormData from 'form-data';
import { Jimp, JimpMime } from 'jimp';
import Long from 'long';
import mimeTypes from 'mime-types';
import path from 'path';
import { Readable } from 'stream';

import {
  BUS_ENVELOPE_VERSION,
  BUS_FRESH_SEND_MAX_AGE_MS,
  BUS_OUTBOUND_CONSUMER,
  BusEnvelope,
  busFreshSendEnabled,
  busInstanceEnabled,
  BusMediaRef,
  busOutboundMissingId,
  busOutboundPeerAllowed,
  BusOutcome,
  busSubject,
  busTerminalError,
  ChatwootBus,
  INBOUND_BUS_PUBLISHED,
} from '../utils/chatwoot-bus';
import { outboundMediaPrefetch, prefetchableChatwootUrl } from '../utils/chatwoot-outbound-media-prefetch';

interface ChatwootMessage {
  messageId?: number;
  inboxId?: number;
  conversationId?: number;
  contactInboxSourceId?: string;
  isRead?: boolean;
}

interface ChatwootClientContext {
  client: ChatwootClient;
  provider: ChatwootModel;
}

interface InboundCanonicalContext {
  instanceId: string;
  instanceName: string;
  providerFingerprint: string;
  accountId: number;
  inboxId: number;
  peer: string;
  sourceId: string;
  sourceHash: string;
  conversationId: number;
  routeBinding: ChatwootEvoRouteBinding;
}

interface AuthenticatedChatwootClientContext extends ChatwootClientContext {
  instance: InstanceDto;
}

// Chatwoot's Channel::Api uses Rails has_secure_token, whose default token
// length is 24 characters. Accept that production shape without weakening the
// HMAC contract to arbitrary non-empty values.
const CHATWOOT_WEBHOOK_SECRET_MIN_LENGTH = 24;

let groupSyncActive = 0;
const groupSyncWaiters: Array<() => void> = [];
const scheduledGroupSyncs = new Set<string>();
const pendingGroupSyncs = new Map<string, string[] | undefined>();
const groupSyncs = new Map<string, Promise<any>>();

// A group resolution slower than this is logged on its own line.
const GROUP_RESOLVE_SLOW_MS = 2_000;
type ProviderPeerOptions = {
  remoteLid?: string | null;
  peerName?: string | null;
  group?: { subject?: string };
  rosterInboxId?: number;
};
type ProviderPeerConversation = {
  id: number;
  database_id: number;
  contact_id: number;
  inbox_id: number;
  provider: 'whatsapp';
  peer: string;
  status?: string;
};

// Wrapper types whose durable admission validates the persisted byte encoding.
const durableWrappedMediaTypes = ['associatedChildMessage'];

// Conversation id handed to processWhatsappEvent in bus capture mode: Chatwoot
// resolves the real conversation itself when it applies the envelope.
const BUS_CAPTURE_CONVERSATION = -1;
const BUS_ROSTER_RESEND_MS = 30 * 60_000;

interface BusCapture {
  message?: { content: string | null; message_type: string; content_attributes: Record<string, unknown> };
  file?: { bytes: Buffer; fileName: string; contentType?: string };
}

// The same rules processWhatsappEvent applies with provider.ignoreJids.
export function chatwootIgnoresJid(ignoreJids: unknown, remoteJid: unknown): boolean {
  if (!Array.isArray(ignoreJids) || typeof remoteJid !== 'string' || !ignoreJids.length) return false;
  const jids = ignoreJids.filter((jid): jid is string => typeof jid === 'string');
  if (jids.includes('@g.us') && remoteJid.endsWith('@g.us')) return true;
  if (jids.includes('@s.whatsapp.net') && remoteJid.endsWith('@s.whatsapp.net')) return true;
  return jids.includes(remoteJid);
}

// Waits for the transport worker's local history row before the WAID binding (~6 s in all).
const LOCAL_BINDING_ROW_WAITS_MS = [0, 100, 200, 400, 800, 1_600, 3_000];

type ContactReadContext = { service: ChatwootService; instance: InstanceDto };

const contactReadScope = (instance: InstanceDto) => String(instance.instanceId || instance.instanceName);

export class ChatwootService {
  private readonly logger = new Logger('ChatwootService');
  private readonly providerDeletes = new ProviderDeleteLimiter({
    onDrop: (instanceId) =>
      this.logger.warn(JSON.stringify({ event: 'whatsapp_provider_delete_dropped', instanceId, reason: 'queue_full' })),
    onFailure: (instanceId, error, attempt, final) =>
      this.logger[final ? 'error' : 'warn'](
        JSON.stringify({
          event: final ? 'whatsapp_provider_delete_failed' : 'whatsapp_provider_delete_retry',
          instanceId,
          attempt,
          ...chatwootErrorFields(error),
        }),
      ),
  });
  private readonly extendedHistorySyncKey = 'chatwoot:extendedHistorySync';
  private readonly historySyncCheckpointKey = 'chatwoot:historySyncCheckpoint';
  private readonly outboundStore: ChatwootOutboundPrismaStore;
  private readonly outboundQueue: ChatwootOutboundQueue;
  private readonly outboundFenceSnapshotMaxAgeMs: number;
  private readonly inboundStore: ChatwootInboundPrismaStore;
  private readonly inboundQueue: ChatwootInboundQueue;
  private readonly durableInboundBodies = new WeakSet<object>();
  private readonly inboundCanonicalContexts = new WeakMap<object, InboundCanonicalContext>();
  private readonly inboundDeliveryFence = new ChatwootIngressDeliveryFence();
  private readonly receiverIdempotencyChecks = new Map<string, { at: number; value: Promise<boolean> }>();
  private readonly providerConversationCapabilities = new Map<string, { at: number; value: Promise<boolean> }>();
  // Chatwoot contact found for a WhatsApp peer (provider path only). Two filter
  // calls per message dominated Chatwoot load; ids are stable, so a found contact
  // is reused for a few minutes and dropped on any error of the conversation step.
  private readonly providerContacts = new Map<string, { at: number; contact: any }>();
  private static readonly PROVIDER_CONTACT_TTL_MS = 10 * 60_000;
  private static readonly PROVIDER_CONTACT_CACHE_MAX = 20_000;
  // Request-local: a durable delivery may fall back to a media-unavailable text.
  private readonly inboundMediaFallbacks = new WeakMap<object, { attempts: number; used: boolean }>();
  // Bus delivery: processWhatsappEvent runs unchanged and records what it would
  // have sent to Chatwoot instead of calling it (see publishInboundToBus).
  private readonly busCaptures = new WeakMap<object, BusCapture>();
  // Deliveries admitted from the bus in this process: delivery id -> receive time.
  // Process memory on purpose: after a restart every send re-reads Chatwoot.
  private readonly busFreshDeliveries = new Map<string, number>();
  private static canonicalRoutingInstalled = false;
  private static bus: ChatwootBus | null = null;
  private static busOutcomesStarted = false;
  private static readonly busRosterSentAt = new Map<string, number>();

  // One queue per WhatsApp number per process: every channel builds its own ChatwootService,
  // and the API controller has another one; separate maps would pace one number twice.
  private static readonly avatarQueues = new Map<string, AvatarSyncQueue>();
  // Group peer resolutions in flight, shared by every ChatwootService of this process.
  private static readonly providerGroupResolutions = new Map<string, Promise<ProviderPeerConversation>>();
  // "Create group": one coordinator and one fallback store per process (shared locks).
  private static groupCreateCoordinator: GroupCreateCoordinator | null = null;
  private static readonly localGroupCreateStore = new LocalGroupCreateStore();
  private static readonly providerSelfReports = new Map<string, { jid: string; at: number }>();
  // LID → phone reconciles, paced for the whole process (Chatwoot rate-limits per IP).
  private static lidReconcile: LidReconcileScheduler | null = null;
  private static readonly lidReconcileOwners = new Map<string, ChatwootService>();

  // Lock polling delay
  private readonly LOCK_POLLING_DELAY_MS = 300; // Delay between lock status checks

  constructor(
    private readonly waMonitor: WAMonitoringService,
    private readonly configService: ConfigService,
    private readonly prismaRepository: PrismaRepository,
    private readonly cache: CacheService,
  ) {
    this.inboundStore = new ChatwootInboundPrismaStore(prismaRepository);
    const outboundConfig = this.configService.get<Chatwoot>('CHATWOOT');
    this.inboundQueue = new ChatwootInboundQueue(
      this.inboundStore,
      (item) => this.deliverQueuedInbound(item),
      (event, fields) =>
        event === 'chatwoot_inbound_failed'
          ? this.logger.error(JSON.stringify({ event, ...fields }))
          : this.logger.info(JSON.stringify({ event, ...fields })),
      undefined,
      120_000,
      () => new Date(),
      {
        concurrency: Math.max(1, Math.min(32, outboundConfig.INBOUND_CONCURRENCY || 10)),
        failAfterMs: Math.max(3_600_000, outboundConfig.INBOUND_FAIL_AFTER_MS || 86_400_000),
        historyMaxAttempts: Math.max(3, outboundConfig.INBOUND_HISTORY_MAX_ATTEMPTS || 12),
      },
    );
    this.outboundFenceSnapshotMaxAgeMs = outboundFenceSnapshotMaxAgeMs(
      outboundConfig.OUTBOUND_FENCE_SNAPSHOT_MAX_AGE_MS,
    );
    this.outboundStore = new ChatwootOutboundPrismaStore(prismaRepository, {
      maxWait: Math.max(500, Math.min(30_000, outboundConfig.OUTBOUND_ADMISSION_MAX_WAIT_MS)),
      timeout: Math.max(1_000, Math.min(60_000, outboundConfig.OUTBOUND_ADMISSION_TIMEOUT_MS)),
    });
    this.outboundQueue = new ChatwootOutboundQueue(
      this.outboundStore,
      {
        prepare: (operation, signal) => this.prepareQueuedOutbound(operation, signal),
        validate: (operation, phase, signal) => this.validateOutboundBinding(operation, phase, signal),
        revalidateTransport: (operation, signal, context) =>
          this.revalidateQueuedOutboundTransport(operation, signal, context),
        isReady: (operation, context, signal) => this.isOutboundReady(operation, context, signal),
        send: (operation, context, onTransportStart, signal, onTransportComplete) =>
          this.sendQueuedOutbound(operation, context, onTransportStart, signal, onTransportComplete),
        confirm: (operation, callbackParts, signal) => this.confirmQueuedOutbound(operation, callbackParts, signal),
        fail: (operation, signal) => this.failQueuedOutbound(operation, signal),
        delete: (operation, signal) => this.deleteQueuedOutbound(operation, signal),
        observe: (event, metrics) =>
          event === 'chatwoot_outbound_preparation_failed'
            ? this.logger.warn(JSON.stringify({ event, ...metrics }))
            : event === 'chatwoot_outbound_latency' ||
                event === 'chatwoot_outbound_transport_sent' ||
                event === 'chatwoot_outbound_completed'
              ? this.logger.info(JSON.stringify({ event, ...metrics }))
              : this.logger.verbose(() => JSON.stringify({ event, ...metrics })),
      },
      1_000,
      600_000,
      undefined,
      {
        transport: Math.max(1, Math.min(16, outboundConfig.OUTBOUND_TRANSPORT_CONCURRENCY)),
        maintenance: Math.max(1, Math.min(8, outboundConfig.OUTBOUND_MAINTENANCE_CONCURRENCY)),
      },
    );
  }

  public async startOutboundWorker() {
    if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED) {
      this.inboundQueue.start();
      this.startInboundRetention();
      this.startDailyCompare();
      this.startNumberLinks();
    }
    if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && process.env.CHATWOOT_BUS_URL) this.startBusOutcomes();
    if (!this.configService.get<Chatwoot>('CHATWOOT').OUTBOUND_ASYNC_ENABLED) return;
    await this.bootstrapOutboundWebhookSecrets();
    await this.outboundQueue.start();
  }

  private async bootstrapOutboundWebhookSecrets() {
    const providers = await this.prismaRepository.chatwoot.findMany({
      where: { enabled: true, webhookSecret: null },
      select: { instanceId: true },
    });
    for (const provider of providers) {
      const stored = await this.prismaRepository.instance.findUnique({
        where: { id: provider.instanceId },
        select: { id: true, name: true },
      });
      if (!stored) continue;
      try {
        const inbox = await this.getInbox({ instanceId: stored.id, instanceName: stored.name }, false);
        const webhookSecret = (inbox as any)?.secret;
        if (typeof webhookSecret === 'string' && webhookSecret.length >= CHATWOOT_WEBHOOK_SECRET_MIN_LENGTH) {
          await this.prismaRepository.chatwoot.update({
            where: { instanceId: stored.id },
            data: { webhookSecret },
          });
          await this.cache.deleteAll(stored.name);
        } else {
          this.logger.error(JSON.stringify({ event: 'chatwoot_outbound_webhook_secret_bootstrap_failed' }));
        }
      } catch (error) {
        this.logger.error(
          JSON.stringify({
            event: 'chatwoot_outbound_webhook_secret_bootstrap_failed',
            errorClass: error instanceof Error ? error.name : 'Error',
          }),
        );
      }
    }
  }

  /**
   * Deletes settled ledger rows older than CHATWOOT_INBOUND_RETENTION_DAYS (default
   * 14, 0 = off) in batches of 500 with a 1 s pause, at most 100k rows per run: first 5 minutes after start, then hourly.
   * Failed rows are never deleted here; recovery still needs them.
   */
  private startInboundRetention() {
    if (this.inboundRetentionTimer) return;
    const raw = process.env.CHATWOOT_INBOUND_RETENTION_DAYS;
    const days = raw === undefined || raw === '' ? INBOUND_RETENTION_MS / 86_400_000 : Number(raw);
    if (!Number.isFinite(days) || days <= 0) return;
    const keepMs = Math.max(1, days) * 86_400_000;
    const run = async () => {
      if (this.inboundRetentionRunning) return;
      this.inboundRetentionRunning = true;
      const started = Date.now();
      let deleted = 0;
      let batches = 0;
      try {
        const before = new Date(Date.now() - keepMs);
        for (; batches < 200; batches++) {
          const count = await this.inboundStore.prune(before, 500);
          deleted += count;
          if (count < 500) break;
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
        if (deleted)
          this.logger.info(
            JSON.stringify({
              event: 'chatwoot_inbound_retention',
              deleted,
              batches: batches + 1,
              keepDays: days,
              ms: Date.now() - started,
            }),
          );
      } catch (error) {
        this.logger.warn(
          JSON.stringify({ event: 'chatwoot_inbound_retention_failed', deleted, errorClass: error?.name || 'Error' }),
        );
      } finally {
        this.inboundRetentionRunning = false;
      }
    };
    const first = setTimeout(() => void run(), 5 * 60_000);
    first.unref?.();
    this.inboundRetentionTimer = setInterval(() => void run(), 60 * 60_000);
    this.inboundRetentionTimer.unref?.();
  }
  private inboundRetentionTimer: NodeJS.Timeout | null = null;

  /**
   * Nightly comparison with Chatwoot at CHATWOOT_DAILY_COMPARE_AT (UTC, default 18:00),
   * see chatwoot-daily-compare.ts. The mode (off, report, repair) is read from the cache
   * before every read and write, so it works without a restart; without a value it is off.
   */
  private startDailyCompare() {
    if (this.dailyCompareTimer) return;
    const plan = () => {
      this.dailyCompareTimer = setTimeout(
        () => void this.compareWithChatwoot().finally(plan),
        msUntil(process.env.CHATWOOT_DAILY_COMPARE_AT ?? '', Date.now()),
      );
      this.dailyCompareTimer.unref?.();
    };
    plan();
  }
  private dailyCompareTimer: NodeJS.Timeout | null = null;

  private async compareWithChatwoot() {
    const cache = new CacheService(new CacheEngine(this.configService, DAILY_COMPARE_CACHE).getEngine());
    const mode = async () => {
      const value = await cache.hGet(DAILY_COMPARE_KEY, 'mode');
      return isDailyCompareMode(value) ? value : 'off';
    };
    if ((await mode()) === 'off' || !this.isImportHistoryAvailable()) {
      this.logger.info(JSON.stringify({ event: 'chatwoot_daily_compare_off' }));
      return;
    }
    const gaps = prismaNativeGapReader(this.prismaRepository);
    await runDailyCompare({
      ...dailyCompareReads(this.prismaRepository, () => postgresClient.getChatwootConnection()),
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      mode,
      state: async () => {
        const value = await cache.hGet(DAILY_COMPARE_KEY, 'state');
        return isCompareState(value) ? value : null;
      },
      saveState: (state) => cache.hSet(DAILY_COMPARE_KEY, 'state', state),
      routes: () => gaps.routes(),
      notConnected: async () =>
        (
          await this.prismaRepository.instance.findMany({
            where: { Chatwoot: null },
            select: { name: true },
            orderBy: { name: 'asc' },
          })
        ).map(({ name }) => name),
      linkOf: (instanceId) => this.numberLinks.get(instanceId),
      bodies: gaps.bodies,
      outboundIds: gaps.chatwootOutboundIds,
      chatwootSources: async (inboxId, ids) =>
        new Set(
          [...(await chatwootImport.getExistingSourceIds(ids, undefined, inboxId))].map((id) =>
            id.startsWith('WAID:') ? id.slice(5) : id,
          ),
        ),
      gaps: prismaNativeGapWriter(this.prismaRepository),
      recovery: prismaRecoveryWriter(this.prismaRepository),
      report: (event, data) => this.logger.info(JSON.stringify({ event, ...data })),
    });
  }
  private inboundRetentionRunning = false;

  // Inbound media prefetch: the download starts when the message is admitted to the
  // ledger, not when its per-chat lane reaches it, so a photo or album no longer
  // waits behind the messages ahead of it and text behind it waits less.
  private static readonly MEDIA_PREFETCH_TYPES = new Set([
    'imageMessage',
    'documentMessage',
    'documentWithCaptionMessage',
    'videoMessage',
    'audioMessage',
    'stickerMessage',
    'ptvMessage',
  ]);
  private static readonly MEDIA_PREFETCH_TTL_MS = 120_000;
  private static readonly MEDIA_PREFETCH_MAX_ENTRIES = 24;
  private static readonly MEDIA_PREFETCH_MAX_INFLIGHT = 4;
  private static readonly MEDIA_PREFETCH_MAX_BYTES = 150 * 1024 * 1024;
  private readonly mediaPrefetch = new Map<string, { at: number; promise: Promise<any | null>; bytes: number }>();
  private mediaPrefetchInflight = 0;
  private mediaPrefetchBytes = 0;

  private mediaPrefetchKey(instance: InstanceDto, body: any): string | null {
    const key = body?.key;
    if (!instance?.instanceId || typeof key?.id !== 'string' || typeof key?.remoteJid !== 'string') return null;
    return [instance.instanceId, key.remoteJid, key.id, String(key.fromMe)].join('|');
  }

  private dropMediaPrefetch(key: string) {
    const entry = this.mediaPrefetch.get(key);
    if (!entry) return;
    this.mediaPrefetch.delete(key);
    this.mediaPrefetchBytes = Math.max(0, this.mediaPrefetchBytes - entry.bytes);
  }

  private prefetchInboundMedia(instance: InstanceDto, body: any) {
    try {
      if (!ChatwootService.MEDIA_PREFETCH_TYPES.has(body?.messageType)) return;
      const key = this.mediaPrefetchKey(instance, body);
      if (!key || this.mediaPrefetch.has(key)) return;
      const now = Date.now();
      for (const [old, entry] of this.mediaPrefetch)
        if (now - entry.at > ChatwootService.MEDIA_PREFETCH_TTL_MS) this.dropMediaPrefetch(old);
      if (
        this.mediaPrefetchInflight >= ChatwootService.MEDIA_PREFETCH_MAX_INFLIGHT ||
        this.mediaPrefetch.size >= ChatwootService.MEDIA_PREFETCH_MAX_ENTRIES ||
        this.mediaPrefetchBytes >= ChatwootService.MEDIA_PREFETCH_MAX_BYTES
      )
        return;
      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      if (!waInstance?.getBase64FromMediaMessage) return;
      this.mediaPrefetchInflight++;
      const entry = { at: now, bytes: 0, promise: null as Promise<any | null> };
      entry.promise = Promise.resolve()
        .then(() => waInstance.getBase64FromMediaMessage({ message: structuredClone(body) }))
        .then((result: any) => {
          const bytes = typeof result?.base64 === 'string' ? result.base64.length : 0;
          if (this.mediaPrefetch.get(key) === entry) {
            entry.bytes = bytes;
            this.mediaPrefetchBytes += bytes;
            if (this.mediaPrefetchBytes > ChatwootService.MEDIA_PREFETCH_MAX_BYTES) this.dropMediaPrefetch(key);
          }
          return result ?? null;
        })
        .catch(() => null)
        .finally(() => {
          this.mediaPrefetchInflight--;
        });
      this.mediaPrefetch.set(key, entry);
    } catch {
      // Prefetch is an optimisation only; the lane downloads by itself.
    }
  }

  /** The prefetched download when there is a usable one, else a fresh download (same call as before). */
  private async downloadInboundMedia(instance: InstanceDto, body: any, waInstance: any): Promise<any> {
    const key = this.mediaPrefetchKey(instance, body);
    const entry = key ? this.mediaPrefetch?.get(key) : undefined;
    if (entry) {
      const started = Date.now();
      const result = await entry.promise;
      this.dropMediaPrefetch(key!);
      if (result?.base64 && Date.now() - entry.at <= ChatwootService.MEDIA_PREFETCH_TTL_MS) {
        this.logger.verbose(() =>
          JSON.stringify({
            event: 'chatwoot_inbound_media_prefetch_used',
            instanceId: instance.instanceId,
            waitedMs: Date.now() - started,
          }),
        );
        return result;
      }
    }
    return waInstance?.getBase64FromMediaMessage({ message: structuredClone(body) });
  }

  public async stopOutboundWorker() {
    if (this.inboundRetentionTimer) clearInterval(this.inboundRetentionTimer);
    this.inboundRetentionTimer = null;
    await Promise.all([this.outboundQueue.stop(), this.inboundQueue.stop()]);
    // Drain after the queues: in-flight publishes and acks complete first.
    await ChatwootService.bus?.stop();
  }

  public async authenticateOutboundWebhook(
    instanceName: string,
    rawBody: Buffer | undefined,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<ChatwootOutboundWebhookHeaders | undefined> {
    const config = this.configService.get<Chatwoot>('CHATWOOT');
    if (!config.OUTBOUND_ASYNC_ENABLED) return undefined;
    const instance = await this.prismaRepository.instance.findUnique({
      where: { name: instanceName },
      select: { id: true },
    });
    const provider = instance
      ? await this.prismaRepository.chatwoot.findUnique({ where: { instanceId: instance.id } })
      : null;
    if (!provider?.enabled) {
      throw Object.assign(new Error('Chatwoot webhook route is unavailable'), {
        name: 'ChatwootWebhookRouteUnavailable',
        status: 404,
      });
    }
    const verified = verifyChatwootOutboundWebhook({
      rawBody,
      headers,
      secrets: {
        current: provider.webhookSecret || '',
        previous: provider.webhookPreviousSecret,
        previousValidUntil: provider.webhookPreviousSecretValidUntil,
      },
      maxAgeMs: config.OUTBOUND_WEBHOOK_MAX_AGE_MS,
      maxBodyBytes: config.OUTBOUND_WEBHOOK_MAX_BODY_BYTES,
    });
    return { ...verified, routeInstanceId: instance.id, routeProviderId: provider.id };
  }

  private pgClient = postgresClient.getChatwootConnection();

  private async getProvider(instance: InstanceDto): Promise<ChatwootModel | null> {
    const cacheKey = `${instance.instanceName}:getProvider`;
    if (await this.cache.has(cacheKey)) {
      const provider = (await this.cache.get(cacheKey)) as ChatwootModel;

      return provider;
    }

    const provider = await this.waMonitor.waInstances[instance.instanceName]?.findChatwoot();

    if (!provider) {
      this.logger.warn('provider not found');
      return null;
    }

    this.cache.set(cacheKey, provider);

    return provider;
  }

  private async clientCw(instance: InstanceDto): Promise<ChatwootClientContext | null> {
    return resolveProviderClientContext(
      () => this.getProvider(instance),
      (provider) =>
        new ChatwootClient({
          config: this.getClientCwConfig(provider),
        }),
    );
  }

  private async authenticatedClientCw(
    instance: InstanceDto,
    admission: ChatwootOutboundWebhookHeaders,
  ): Promise<AuthenticatedChatwootClientContext | null> {
    if (!admission.routeInstanceId || !admission.routeProviderId) return null;
    const storedInstance = await this.prismaRepository.instance.findUnique({
      where: { id: admission.routeInstanceId },
      select: { id: true, name: true, ownerJid: true, number: true },
    });
    if (!storedInstance || storedInstance.name !== instance.instanceName) return null;
    const provider = await this.prismaRepository.chatwoot.findUnique({ where: { instanceId: storedInstance.id } });
    if (
      !provider?.enabled ||
      provider.id !== admission.routeProviderId ||
      provider.instanceId !== admission.routeInstanceId
    )
      return null;

    return {
      instance: {
        instanceId: storedInstance.id,
        instanceName: storedInstance.name,
        ownerJid: storedInstance.ownerJid,
        number: storedInstance.number,
      },
      provider,
      client: new ChatwootClient({ config: this.getClientCwConfig(provider) }),
    };
  }

  public getClientCwConfig(
    provider: ChatwootModel,
  ): ChatwootAPIConfig & { nameInbox: string; mergeBrazilContacts: boolean } {
    return {
      basePath: provider.url,
      with_credentials: true,
      credentials: 'include',
      headers: {
        'api-access-token': provider.token,
      },
      nameInbox: provider.nameInbox,
      mergeBrazilContacts: provider.mergeBrazilContacts,
    };
  }

  private trustedChatwootBaseUrl(provider: ChatwootModel): string | null {
    const trustedBaseUrl = this.configService.get<Chatwoot>('CHATWOOT').TRUSTED_BASE_URL;
    return resolveTrustedChatwootBaseUrl(provider.url, trustedBaseUrl);
  }

  private async privilegedChatwootRead(provider: ChatwootModel, path: string): Promise<unknown> {
    const config = this.configService.get<Chatwoot>('CHATWOOT');
    const url = requireTrustedChatwootUrl(provider.url, config.TRUSTED_BASE_URL, path);
    if (!config.NATIVE_BRIDGE_TOKEN) throw new Error('Chatwoot native bridge token is not configured');

    const response = await axios.request({
      method: 'GET',
      url,
      headers: {
        'api-access-token': provider.token,
        'X-Chatwoot-Native-Bridge-Token': config.NATIVE_BRIDGE_TOKEN,
      },
      timeout: 20_000,
      maxRedirects: 0,
    });
    return response.data;
  }

  private async privilegedChatwootRequest(
    provider: ChatwootModel,
    params: { method: 'POST' | 'PATCH' | 'DELETE'; path: string; data: Record<string, unknown> },
  ): Promise<void> {
    const config = this.configService.get<Chatwoot>('CHATWOOT');
    const url = requireTrustedChatwootUrl(provider.url, config.TRUSTED_BASE_URL, params.path);
    if (!config.NATIVE_BRIDGE_TOKEN) throw new Error('Chatwoot native bridge token is not configured');

    await axios.request({
      method: params.method,
      url,
      data: params.data,
      headers: {
        'api-access-token': provider.token,
        'X-Chatwoot-Native-Bridge-Token': config.NATIVE_BRIDGE_TOKEN,
        'Content-Type': 'application/json',
      },
      timeout: 20_000,
      maxRedirects: 0,
    });
  }

  // Chatwoot advertises create-or-return-existing by (inbox_id, source_id) only
  // while its partial unique index is valid. Checked at most once a minute per
  // inbox; any error means the verified path.
  private async receiverIdempotent(provider: ChatwootModel, inboxId: number): Promise<boolean> {
    if (!this.configService.get<Chatwoot>('CHATWOOT').INBOUND_RECEIVER_IDEMPOTENCY) return false;
    const key = `${provider.id}:${provider.accountId}:${inboxId}`;
    const cached = this.receiverIdempotencyChecks.get(key);
    if (cached && Date.now() - cached.at < 60_000) return cached.value;
    const value = this.providerConversationRequest(provider, 'GET', { inbox_id: inboxId })
      .then((capability) => capability?.message_source_idempotency_contract_version === '2026-11-10')
      .catch(() => false);
    this.receiverIdempotencyChecks.set(key, { at: Date.now(), value });
    return value;
  }

  private async providerConversationRequest(
    provider: ChatwootModel,
    method: 'GET' | 'POST',
    data: Record<string, unknown>,
    rosterInboxId?: number,
  ): Promise<Record<string, any>> {
    const config = this.configService.get<Chatwoot>('CHATWOOT');
    const url = requireTrustedChatwootUrl(
      provider.url,
      config.TRUSTED_BASE_URL,
      `/api/v1/accounts/${provider.accountId}/provider_conversations`,
    );
    if (!config.NATIVE_BRIDGE_TOKEN) throw new Error('Chatwoot native bridge token is not configured');
    const response = await axios.request({
      method,
      url,
      ...(method === 'GET' ? { params: data } : { data }),
      headers: {
        'api-access-token': provider.token,
        'X-Chatwoot-Native-Bridge-Token': config.NATIVE_BRIDGE_TOKEN,
        ...(rosterInboxId
          ? { 'X-Chatwoot-History-Import': '1', 'X-Chatwoot-History-Inbox-Id': String(rosterInboxId) }
          : {}),
      },
      timeout: 20_000,
      maxRedirects: 0,
    });
    return response.data;
  }

  private async providerConversationsEnabled(provider: ChatwootModel, inboxId: number): Promise<boolean> {
    if (!this.configService.get<Chatwoot>('CHATWOOT').PROVIDER_CONVERSATION_BINDINGS) return false;
    // Same capability endpoint as receiverIdempotent; asked once a minute per inbox
    // instead of on every message. A failed check is not cached.
    const key = `${provider.id}:${provider.accountId}:${inboxId}`;
    const cached = this.providerConversationCapabilities.get(key);
    if (cached && Date.now() - cached.at < 60_000) return cached.value;
    const value = this.providerConversationRequest(provider, 'GET', { inbox_id: inboxId }).then((capability) => {
      if (capability.enabled === false) return false;
      if (capability.enabled !== true || capability.provider !== 'whatsapp') {
        throw new Error('Chatwoot provider conversation contract does not match WhatsApp');
      }
      return true;
    });
    this.providerConversationCapabilities.set(key, { at: Date.now(), value });
    value.catch(() => {
      if (this.providerConversationCapabilities.get(key)?.value === value)
        this.providerConversationCapabilities.delete(key);
    });
    return value;
  }

  private async canonicalProviderConversation(
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxId: number,
    peer: string,
    body: any,
    rosterGroup?: { subject?: string },
  ): Promise<number> {
    const remoteLid = isLidJid(body.key.remoteJid) ? toCanonicalHistoryJid(body.key.remoteJid) : null;
    const resolved = await this.resolveProviderPeerConversation(instance, provider, inboxId, peer, {
      remoteLid,
      peerName: incomingWhatsappName(body),
      group: rosterGroup,
      rosterInboxId: rosterGroup ? inboxId : undefined,
    });
    if (isGroupJid(peer) && !rosterGroup) {
      await this.ensureProviderGroupParticipant(instance, inboxId, body);
      await this.scheduleProviderGroupRoster(instance, provider, inboxId, peer, resolved.id);
    }
    return resolved.id;
  }

  // One participant roster sync per group conversation every 30 minutes.
  private async scheduleProviderGroupRoster(
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxId: number,
    peer: string,
    conversationId: number,
    force = false,
  ) {
    const rosterKey = `${instance.instanceName}:providerParticipants-${inboxId}-${peer}`;
    if (!force && (await this.cache.get(rosterKey)) === conversationId) return;
    await this.cache.set(rosterKey, conversationId, 1800);
    void this.syncWhatsappGroupParticipants(instance, provider, conversationId, peer);
  }

  /**
   * The canonical Chatwoot contact and conversation of one WhatsApp peer,
   * without an inbound message: inbound ingress and "Create group" share it.
   *
   * Group peers are single-flight per process across every ChatwootService
   * (each channel builds its own): a create from Chatwoot and the first message
   * in the new group resolve once. Across processes Chatwoot's unique contact
   * identifier (422 → existing) and the provider binding (create-or-return)
   * converge on one contact and one conversation.
   */
  private resolveProviderPeerConversation(
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxId: number,
    peer: string,
    options: ProviderPeerOptions = {},
  ): Promise<ProviderPeerConversation> {
    if (!isGroupJid(peer)) return this.resolveProviderPeerConversationOnce(instance, provider, inboxId, peer, options);
    const key = `${provider.id}:${inboxId}:${peer}:${options.rosterInboxId ? 'roster' : 'live'}`;
    const fields = { instance: instance.instanceName, inboxId, peer, roster: Boolean(options.rosterInboxId) };
    const running = ChatwootService.providerGroupResolutions.get(key);
    if (running) {
      groupResolveStats.join();
      this.logger.info(JSON.stringify({ event: 'chatwoot_group_peer_resolve_joined', ...fields }));
      return running;
    }
    const finish = groupResolveStats.begin();
    const task = this.resolveProviderPeerConversationOnce(instance, provider, inboxId, peer, options)
      .then(
        (resolved) => {
          const ms = finish(true);
          if (ms >= GROUP_RESOLVE_SLOW_MS)
            this.logger.info(
              JSON.stringify({ event: 'chatwoot_group_peer_resolve_slow', ...fields, conversationId: resolved.id, ms }),
            );
          return resolved;
        },
        (error) => {
          const ms = finish(false);
          this.logger.warn(
            JSON.stringify({
              event: 'chatwoot_group_peer_resolve_failed',
              ...fields,
              ms,
              errorClass: (error as Error)?.name || 'Error',
              detail: String((error as Error)?.message || '').slice(0, 200),
            }),
          );
          throw error;
        },
      )
      .finally(() => {
        if (ChatwootService.providerGroupResolutions.get(key) === task)
          ChatwootService.providerGroupResolutions.delete(key);
        const summary = groupResolveStats.takeSummary();
        if (summary) this.logger.info(JSON.stringify({ event: 'chatwoot_group_peer_resolve_summary', ...summary }));
      });
    ChatwootService.providerGroupResolutions.set(key, task);
    return task;
  }

  private async resolveProviderPeerConversationOnce(
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxId: number,
    peer: string,
    options: ProviderPeerOptions,
  ): Promise<ProviderPeerConversation> {
    const { remoteLid = null, group: knownGroup, rosterInboxId } = options;
    let contact: any = await this.findProviderContact(instance, peer);
    const isGroup = isGroupJid(peer);
    const user = peer.split('@')[0];
    let peerName = options.peerName ?? null;
    if (!isGroup && !peerName && (!contact || replaceableWhatsappName(contact.name, user))) {
      const stored = await this.prismaRepository.contact.findFirst({
        where: { instanceId: provider.instanceId, remoteJid: peer },
        select: { pushName: true },
      });
      peerName = whatsappContactName(stored?.pushName);
    }
    if (!contact) {
      const group = isGroup
        ? knownGroup || (await this.waMonitor.waInstances[instance.instanceName].client.groupMetadata(peer))
        : null;
      contact = await this.createContact(
        instance,
        isGroup ? peer : user,
        inboxId,
        isGroup,
        isGroup ? `${group.subject} (GROUP)` : peerName || user,
        undefined,
        peer,
        rosterInboxId,
      );
    }
    if (
      contact?.id &&
      contact.identifier === peer &&
      !isGroup &&
      peerName &&
      replaceableWhatsappName(contact.name, user)
    ) {
      await this.updateContact(instance, contact.id, { name: peerName });
    }
    const contactId = Number(contact?.payload?.id || contact?.payload?.contact?.id || contact?.id);
    if (!Number.isSafeInteger(contactId) || contactId <= 0)
      throw new Error('Provider contact could not be established');
    const resolved = await this.providerConversationRequest(
      provider,
      'POST',
      {
        inbox_id: inboxId,
        contact_id: contactId,
        provider: 'whatsapp',
        peer,
        aliases: remoteLid && remoteLid !== peer ? [remoteLid] : [],
        ...(provider.conversationPending ? { status: 'pending' } : {}),
      },
      rosterInboxId,
    );
    if (
      !Number.isSafeInteger(resolved.id) ||
      resolved.id <= 0 ||
      !Number.isSafeInteger(resolved.database_id) ||
      resolved.database_id <= 0 ||
      resolved.contact_id !== contactId ||
      resolved.inbox_id !== inboxId ||
      resolved.provider !== 'whatsapp' ||
      resolved.peer !== peer
    ) {
      throw new Error('Chatwoot canonical provider conversation result is ambiguous');
    }
    if (!rosterInboxId && provider.conversationPending && resolved.status !== 'open' && resolved.status !== 'pending') {
      if (!['resolved', 'snoozed'].includes(resolved.status))
        throw new Error('Provider conversation status is unavailable');
      const context = await this.clientCw(instance);
      await context.client.conversations.toggleStatus({
        accountId: Number(provider.accountId),
        conversationId: resolved.id,
        data: { status: 'pending' },
      });
    }
    return resolved as ProviderPeerConversation;
  }

  private async acquireGroupSyncSlot() {
    if (groupSyncActive < 2) {
      groupSyncActive++;
    } else {
      await new Promise<void>((resolve) => groupSyncWaiters.push(resolve));
    }
  }

  private releaseGroupSyncSlot() {
    const next = groupSyncWaiters.shift();
    if (next) next();
    else groupSyncActive--;
  }

  public async syncParticipatingGroups(instance: InstanceDto, dryRun = true, peers?: string[]) {
    const active = groupSyncs.get(instance.instanceName);
    if (active) {
      await active;
      return this.syncParticipatingGroups(instance, dryRun, peers);
    }
    const task = (async () => {
      await this.acquireGroupSyncSlot();
      try {
        return await this.reconcileParticipatingGroups(instance, dryRun, peers);
      } finally {
        this.releaseGroupSyncSlot();
      }
    })();
    groupSyncs.set(instance.instanceName, task);
    try {
      return await task;
    } finally {
      groupSyncs.delete(instance.instanceName);
    }
  }

  private async findRosterDestinations(provider: ChatwootModel, inboxId: number, peers: string[]) {
    if (!this.pgClient || !this.isImportHistoryAvailable()) return null;
    const destinations = new Map<string, { contact: any; conversation: any; bindingPresent: boolean }>();
    if (!peers.length) return destinations;
    if (peers.length > 10_000) throw new Error('Native group roster exceeds its lookup bound');
    const accountId = Number(provider.accountId);
    if (!Number.isSafeInteger(accountId) || accountId <= 0) throw new Error('Roster account is unavailable');
    const { rows } = await this.pgClient.query(
      `SELECT ct.id AS contact_id, ct.account_id AS contact_account_id, ct.identifier,
              c.id AS database_id, c.display_id AS conversation_id,
              c.account_id AS conversation_account_id, c.inbox_id, c.status,
              pb.provider AS binding_provider, pb.peer AS binding_peer
       FROM contacts ct
       LEFT JOIN conversations c
         ON c.contact_id = ct.id AND c.account_id = ct.account_id AND c.inbox_id = $2
       LEFT JOIN provider_conversation_bindings pb
         ON pb.conversation_id = c.id
       WHERE ct.account_id = $1 AND ct.identifier = ANY($3::text[])
       ORDER BY ct.identifier, ct.id, c.id`,
      [accountId, inboxId, peers],
    );
    for (const row of rows) {
      if (
        !peers.includes(row.identifier) ||
        destinations.has(row.identifier) ||
        row.contact_account_id !== accountId ||
        !Number.isSafeInteger(row.contact_id) ||
        row.contact_id <= 0 ||
        (row.database_id !== null &&
          (!Number.isSafeInteger(row.database_id) ||
            row.database_id <= 0 ||
            !Number.isSafeInteger(row.conversation_id) ||
            row.conversation_id <= 0 ||
            row.conversation_account_id !== accountId ||
            row.inbox_id !== inboxId)) ||
        (row.binding_provider !== null && (row.binding_provider !== 'whatsapp' || row.binding_peer !== row.identifier))
      )
        throw new Error('Group roster destination identity conflicts');
      destinations.set(row.identifier, {
        contact: { id: row.contact_id },
        bindingPresent: row.binding_provider !== null,
        conversation:
          row.database_id === null
            ? null
            : {
                id: row.conversation_id,
                database_id: row.database_id,
                contact_id: row.contact_id,
                inbox_id: row.inbox_id,
                provider: 'whatsapp',
                peer: row.identifier,
              },
      });
    }
    return destinations;
  }

  private async reconcileParticipatingGroups(instance: InstanceDto, dryRun: boolean, peers?: string[]) {
    const waInstance = this.waMonitor.waInstances[instance.instanceName];
    const context = await this.clientCw(instance);
    const inbox = await this.getInbox(instance);
    if (!context?.provider?.enabled || !inbox || !waInstance?.client?.authState?.creds?.me?.id)
      throw new BadRequestException('An authenticated provider and its bound inbox are required');
    if (waInstance.localSettings?.groupsIgnore)
      throw new BadRequestException('Group ingestion is disabled for this instance');
    const capability = await this.providerConversationRequest(context.provider, 'GET', { inbox_id: inbox.id });
    if (
      capability.enabled !== true ||
      capability.provider !== 'whatsapp' ||
      capability.whatsapp_group_roster_contract_version !== 1
    )
      throw new BadRequestException('The silent canonical WhatsApp group roster contract is required');
    // This authenticated IQ returns the current session's joined groups. A community
    // or LID roster need not repeat the receiver as a PN participant in its metadata.
    const groups = Object.values(await waInstance.client.groupFetchAllParticipating(false)) as any[];
    const rosterPeers = groups
      .filter((group) => isGroupJid(group.id) && (!peers || peers.includes(group.id)))
      .map((group) => group.id);
    const destinations = await this.findRosterDestinations(context.provider, inbox.id, rosterPeers);
    const results = [];
    for (const group of groups) {
      if (!isGroupJid(group.id) || (peers && !peers.includes(group.id))) continue;
      const destination = destinations?.get(group.id);
      const contact = destinations ? destination?.contact : await this.findProviderContact(instance, group.id);
      const existing = destinations
        ? { conversation: destination?.conversation }
        : contact
          ? await this.providerConversationRequest(context.provider, 'GET', {
              inbox_id: inbox.id,
              contact_id: contact.id,
              provider: 'whatsapp',
              peer: group.id,
            })
          : null;
      const conversation = existing?.conversation;
      if (
        conversation &&
        (conversation.inbox_id !== inbox.id ||
          conversation.peer !== group.id ||
          conversation.contact_id !== contact.id ||
          conversation.provider !== 'whatsapp')
      )
        throw new Error('Group conversation identity conflicts');
      // Discovery is read-only even for an unbound existing group: a create-capable
      // POST could race with empty-card deletion. Message ingress owns resolution.
      const id = conversation?.id ?? null;
      results.push({ peer: group.id, subject: group.subject, conversationId: id, missing: !conversation });
    }
    return { instance: instance.instanceName, inboxId: inbox.id, dryRun, groups: results };
  }

  private scheduleParticipatingGroups(instance: InstanceDto, peers?: string[]) {
    const name = instance.instanceName;
    const pending = pendingGroupSyncs.get(name);
    pendingGroupSyncs.set(
      name,
      pendingGroupSyncs.has(name) ? (pending && peers ? [...new Set([...pending, ...peers])] : undefined) : peers,
    );
    if (scheduledGroupSyncs.has(name)) return;
    scheduledGroupSyncs.add(name);
    // Bounded background reconciliation never holds the live ingestion handler.
    void (async () => {
      try {
        while (pendingGroupSyncs.has(name)) {
          const selected = pendingGroupSyncs.get(name);
          pendingGroupSyncs.delete(name);
          try {
            await this.syncParticipatingGroups(instance, false, selected);
          } catch (error) {
            this.logger.error(`Group roster reconciliation failed for ${name}: ${error.message}`);
          }
        }
      } finally {
        scheduledGroupSyncs.delete(name);
      }
    })();
  }

  private async ensureProviderGroupParticipant(instance: InstanceDto, inboxId: number, body: any): Promise<void> {
    if (body.key.fromMe || !body.key.participant) return;
    const nativeParticipant =
      isLidJid(body.key.participant) && isPhoneJid(body.key.participantAlt)
        ? body.key.participantAlt
        : body.key.participant;
    const participant = toCanonicalHistoryJid(nativeParticipant);
    if (!isPhoneJid(participant) && !isLidJid(participant))
      throw new Error('Group participant native identity is unsupported');
    const contact = await this.findProviderContact(instance, participant);
    const user = participant.split('@')[0];
    if (contact) {
      if ((isPhoneJid(contact.identifier) || isLidJid(contact.identifier)) && contact.identifier !== participant)
        throw new Error('Group participant contact identity conflicts');
      if (incomingWhatsappName(body) && replaceableWhatsappName(contact.name, user))
        await this.updateContact(instance, contact.id, { name: body.pushName });
      return;
    }
    const result: any = await this.createContact(
      instance,
      user,
      inboxId,
      false,
      body.pushName || user,
      undefined,
      participant,
    );
    const created = result?.payload?.contact || result?.payload || result;
    const createdId = created?.id;
    if (
      typeof createdId !== 'number' ||
      !Number.isSafeInteger(createdId) ||
      createdId <= 0 ||
      created?.identifier !== participant
    )
      throw new Error('Group participant contact creation could not be verified');
  }

  private providerContactKey(provider: ChatwootModel, peer: string) {
    return `${provider.id}:${provider.accountId}:${peer}`;
  }

  private rememberProviderContact(provider: ChatwootModel, peer: string, contact: any) {
    if (!contact || !peer) return;
    if (this.providerContacts.size >= ChatwootService.PROVIDER_CONTACT_CACHE_MAX) {
      // Map keeps insertion order: drop the oldest tenth.
      let drop = Math.ceil(ChatwootService.PROVIDER_CONTACT_CACHE_MAX / 10);
      for (const key of this.providerContacts.keys()) {
        this.providerContacts.delete(key);
        if (--drop <= 0) break;
      }
    }
    this.providerContacts.set(this.providerContactKey(provider, peer), { at: Date.now(), contact });
  }

  private forgetProviderContact(provider: ChatwootModel, peer?: string | null) {
    if (!peer) return;
    this.providerContacts.delete(this.providerContactKey(provider, peer));
    this.providerContacts.delete(this.providerContactKey(provider, toCanonicalHistoryJid(peer)));
  }

  /** Drops every cached peer that points at this Chatwoot contact (after an update). */
  private forgetProviderContactId(contactId: number) {
    for (const [key, entry] of this.providerContacts)
      if (entry.contact?.id === contactId) this.providerContacts.delete(key);
  }

  private async findProviderContact(instance: InstanceDto, peer: string) {
    const context = await this.clientCw(instance);
    if (!context) throw new Error('Provider contact lookup context is unavailable');
    const cacheKey = this.providerContactKey(context.provider, peer);
    const cached = this.providerContacts.get(cacheKey);
    if (cached && Date.now() - cached.at < ChatwootService.PROVIDER_CONTACT_TTL_MS) return cached.contact;
    const found = await this.lookupProviderContact(context, peer);
    if (found) this.rememberProviderContact(context.provider, peer, found);
    else this.providerContacts.delete(cacheKey);
    return found;
  }

  private async lookupProviderContact(context: any, peer: string) {
    const lookup = async (attribute: 'identifier' | 'phone_number', value: string) => {
      const response: any = await context.client.contacts.filter({
        accountId: Number(context.provider.accountId),
        payload: [{ attribute_key: attribute, filter_operator: 'equal_to', values: [value] }],
      });
      if (!Array.isArray(response) && !Array.isArray(response?.payload) && !Array.isArray(response?.data?.payload))
        throw new Error('Provider contact lookup result is unavailable');
      const contacts = extractChatwootContacts(response);
      const count = response?.meta?.count ?? response?.data?.meta?.count;
      if (
        contacts.length > 1 ||
        (count !== undefined && (!Number.isSafeInteger(count) || count !== contacts.length)) ||
        contacts.some(
          (item) =>
            item[attribute] !== value || typeof item.id !== 'number' || !Number.isSafeInteger(item.id) || item.id <= 0,
        )
      )
        throw new Error('Provider contact lookup identity is ambiguous');
      return contacts[0] || null;
    };
    const exact = await lookup('identifier', peer);
    if (exact || !isPhoneJid(peer)) return exact;
    const phone = await lookup('phone_number', `+${peer.split('@')[0]}`);
    if (
      phone &&
      (isPhoneJid(phone.identifier) || isLidJid(phone.identifier) || isGroupJid(phone.identifier)) &&
      phone.identifier !== peer
    )
      throw new Error('Provider phone contact identity conflicts');
    return phone;
  }

  public async applyWhatsappProviderEdit(provider: ChatwootModel, target: ChatwootProviderEditTarget): Promise<void> {
    await this.privilegedChatwootRequest(provider, chatwootProviderEditRequest(provider.accountId, target));
  }

  public getCache() {
    return this.cache;
  }

  /**
   * The customer read our message `key` (WhatsApp READ/PLAYED receipt).
   *
   * Looked up by id and direction only: the receipt names the chat by LID while
   * the stored message often carries the phone JID (or an older LID), so an
   * exact remoteJid match drops the receipt. Our own message ids are unique.
   */
  private async forwardWhatsappContactRead(instance: InstanceDto, key: WAMessageKey, attempt: number): Promise<void> {
    let message: MessageModel | null;
    try {
      message = await this.getMessageByKeyId(instance, key.id, { fromMe: true });
    } catch {
      return this.retryContactRead(instance, 'lookup_failed', attempt, undefined, () =>
        this.forwardWhatsappContactRead(instance, key, attempt + 1),
      );
    }
    const target = contactReadTarget(message);
    if (!target) {
      return this.retryContactRead(instance, 'unbound', attempt, undefined, () =>
        this.forwardWhatsappContactRead(instance, key, attempt + 1),
      );
    }

    const token = this.configService.get<Chatwoot>('CHATWOOT').READ_STATE_INGRESS_TOKEN;
    if (!token) {
      await this.legacyContactLastSeen(instance, message);
      return;
    }

    ChatwootService.contactReads().add(contactReadScope(instance), target, attempt, { service: this, instance });
  }

  // Shared by every ChatwootService of the process (one per channel), so a burst
  // for one conversation is sent once whichever service received it.
  private static contactReadCoalescer: ContactReadCoalescer<ContactReadContext> | null = null;

  private static contactReads(): ContactReadCoalescer<ContactReadContext> {
    ChatwootService.contactReadCoalescer ??= new ContactReadCoalescer<ContactReadContext>(
      (read) => read.context.service.sendCoalescedContactRead(read),
      undefined,
      undefined,
      (error: any) =>
        new Logger('ChatwootService').warn(
          JSON.stringify({ event: 'chatwoot_contact_read_failed', errorClass: error?.name || 'Error' }),
        ),
    );
    return ChatwootService.contactReadCoalescer;
  }

  private async sendCoalescedContactRead(read: CoalescedContactRead<ContactReadContext>): Promise<void> {
    const { instance } = read.context;
    const token = this.configService.get<Chatwoot>('CHATWOOT').READ_STATE_INGRESS_TOKEN;
    if (!token) return;

    try {
      await this.contactRead(instance, read.target, token);
    } catch (error) {
      const status = error?.response?.status;
      if (isRetryableContactReadStatus(status)) {
        // Back into the coalescer: a newer receipt that arrived meanwhile rides along.
        return this.retryContactRead(instance, 'chatwoot_unavailable', read.attempt, status, async () =>
          ChatwootService.contactReads().add(contactReadScope(instance), read.target, read.attempt + 1, read.context),
        );
      }
      this.logger.warn(
        JSON.stringify({ event: 'chatwoot_contact_read_rejected', instanceId: instance.instanceId, status }),
      );
      return;
    }
    this.logger.info(
      JSON.stringify({
        event: 'chatwoot_contact_read_forwarded',
        instanceId: instance.instanceId,
        attempts: read.attempt + 1,
        receipts: read.receipts,
      }),
    );
  }

  private retryContactRead(
    instance: InstanceDto,
    reason: string,
    attempt: number,
    status: number | undefined,
    next: () => Promise<void>,
    eventPrefix = 'chatwoot_contact_read',
  ): void {
    const delay = nextContactReadDelay(attempt);
    if (delay === null) {
      this.logger.warn(
        JSON.stringify({
          event: `${eventPrefix}_dropped`,
          instanceId: instance.instanceId,
          reason,
          status: status ?? null,
          attempts: attempt + 1,
        }),
      );
      return;
    }
    const timer = setTimeout(() => {
      next().catch((error) =>
        this.logger.warn(
          JSON.stringify({
            event: `${eventPrefix}_failed`,
            instanceId: instance.instanceId,
            errorClass: error?.name || 'Error',
          }),
        ),
      );
    }, delay);
    timer.unref?.();
  }

  /**
   * The customer's phone received our message `key` (WhatsApp DELIVERY_ACK).
   * Same lookup and retries as reads: by id and direction, so a LID receipt
   * finds a message stored under the phone JID, and an ack that arrives before
   * the Chatwoot binding waits for it.
   */
  private async forwardWhatsappDelivered(instance: InstanceDto, key: WAMessageKey, attempt: number): Promise<void> {
    const token = this.configService.get<Chatwoot>('CHATWOOT').READ_STATE_INGRESS_TOKEN;
    if (!token) return;
    const retry = (reason: string) =>
      this.retryContactRead(
        instance,
        reason,
        attempt,
        undefined,
        () => this.forwardWhatsappDelivered(instance, key, attempt + 1),
        'chatwoot_contact_delivered',
      );

    let message: MessageModel | null;
    try {
      message = await this.getMessageByKeyId(instance, key.id, { fromMe: true });
    } catch {
      return retry('lookup_failed');
    }
    const target = contactReadTarget(message);
    if (!target) return retry('unbound');

    ChatwootService.contactDeliveries().add(
      contactReadScope(instance),
      target.conversationId,
      [target.messageId],
      attempt,
      {
        service: this,
        instance,
      },
    );
  }

  private static contactDeliveredCoalescer: ContactDeliveredCoalescer<ContactReadContext> | null = null;
  // One DELIVERY_ACK per recipient device: only the first one is looked up.
  private static readonly deliveredSeen = new RecentKeys();

  private static contactDeliveries(): ContactDeliveredCoalescer<ContactReadContext> {
    ChatwootService.contactDeliveredCoalescer ??= new ContactDeliveredCoalescer<ContactReadContext>(
      (batch) => batch.context.service.sendCoalescedContactDelivered(batch),
      undefined,
      undefined,
      (error: any) =>
        new Logger('ChatwootService').warn(
          JSON.stringify({ event: 'chatwoot_contact_delivered_failed', errorClass: error?.name || 'Error' }),
        ),
    );
    return ChatwootService.contactDeliveredCoalescer;
  }

  private async sendCoalescedContactDelivered(batch: CoalescedContactDelivered<ContactReadContext>): Promise<void> {
    const { instance } = batch.context;
    const token = this.configService.get<Chatwoot>('CHATWOOT').READ_STATE_INGRESS_TOKEN;
    if (!token) return;

    for (const messageIds of chunkMessageIds(batch.messageIds)) {
      try {
        await this.postProviderMessages(
          instance,
          token,
          buildContactDeliveredRequest,
          batch.conversationId,
          messageIds,
        );
      } catch (error) {
        const status = error?.response?.status;
        if (isRetryableContactReadStatus(status)) {
          this.retryContactRead(
            instance,
            'chatwoot_unavailable',
            batch.attempt,
            status,
            async () =>
              ChatwootService.contactDeliveries().add(
                contactReadScope(instance),
                batch.conversationId,
                messageIds,
                batch.attempt + 1,
                batch.context,
              ),
            'chatwoot_contact_delivered',
          );
          continue;
        }
        this.logger.warn(
          JSON.stringify({ event: 'chatwoot_contact_delivered_rejected', instanceId: instance.instanceId, status }),
        );
        continue;
      }
      this.logger.info(
        JSON.stringify({
          event: 'chatwoot_contact_delivered_forwarded',
          instanceId: instance.instanceId,
          attempts: batch.attempt + 1,
          receipts: batch.receipts,
          messages: messageIds.length,
        }),
      );
    }
  }

  private async postProviderMessages(
    instance: InstanceDto,
    token: string,
    build: typeof buildContactDeliveredRequest,
    conversationId: number,
    messageIds: number[],
  ): Promise<any> {
    const provider = await this.getProvider(instance);
    const trustedBaseUrl = provider && this.trustedChatwootBaseUrl(provider);
    if (!trustedBaseUrl) throw Object.assign(new Error('Chatwoot provider unavailable'), { response: { status: 503 } });

    const request = build({
      baseUrl: trustedBaseUrl,
      accountId: provider.accountId,
      conversationId,
      messageIds,
      token,
    });
    return axios.post(request.url, request.data, { headers: request.headers, timeout: 20_000, maxRedirects: 0 });
  }

  /**
   * WhatsApp acknowledged our message: the server ack of the stanza, our
   * phone's SERVER_ACK, or a DELIVERY_ACK/READ/PLAYED receipt. Cheap and
   * synchronous: called for every ack of the instance.
   */
  public noteWhatsappProviderAck(instance: InstanceDto, whatsappMessageId: unknown): void {
    ChatwootService.ackWatchdog().ack(contactReadScope(instance), whatsappMessageId);
  }

  /** A WhatsApp DELIVERY_ACK for one of our messages in a direct chat. */
  public noteWhatsappDelivered(instance: InstanceDto, key: WAMessageKey): void {
    if (typeof key?.id !== 'string' || !key.id || key.fromMe !== true) return;
    if (!this.configService.get<Chatwoot>('CHATWOOT').READ_STATE_INGRESS_TOKEN) return;
    const seenKey = `${contactReadScope(instance)}:${key.id}`;
    if (!ChatwootService.deliveredSeen.claim(seenKey)) return;
    this.forwardWhatsappDelivered(instance, key, 0).catch((error) => {
      ChatwootService.deliveredSeen.release(seenKey);
      this.logger.warn(
        JSON.stringify({
          event: 'chatwoot_contact_delivered_failed',
          instanceId: instance.instanceId,
          errorClass: error?.name || 'Error',
        }),
      );
    });
  }

  private static providerAckWatchdog: ProviderAckWatchdog<ContactReadContext> | null = null;

  private static ackWatchdog(): ProviderAckWatchdog<ContactReadContext> {
    if (!ChatwootService.providerAckWatchdog) {
      const watchdog = new ProviderAckWatchdog<ContactReadContext>(providerAckTimeoutMs());
      ChatwootService.providerAckWatchdog = watchdog;
      if (watchdog.enabled) {
        const timer = setInterval(() => {
          for (const group of groupAckTimeouts(watchdog.sweep())) {
            group.context.service.sendAckTimeouts(group.context.instance, group, 0).catch(() => undefined);
          }
        }, PROVIDER_ACK_SWEEP_MS);
        timer.unref?.();
      }
    }
    return ChatwootService.providerAckWatchdog;
  }

  /** Watch a Chatwoot send until WhatsApp acknowledges it. */
  private watchProviderAck(instance: InstanceDto, whatsappMessageId: string, target: ContactReadTarget): void {
    if (!this.configService.get<Chatwoot>('CHATWOOT').READ_STATE_INGRESS_TOKEN) return;
    ChatwootService.ackWatchdog().watch(contactReadScope(instance), whatsappMessageId, target, {
      service: this,
      instance,
    });
  }

  private async sendAckTimeouts(
    instance: InstanceDto,
    group: { conversationId: number; messageIds: number[]; whatsappMessageIds: string[] },
    attempt: number,
  ): Promise<void> {
    const token = this.configService.get<Chatwoot>('CHATWOOT').READ_STATE_INGRESS_TOKEN;
    if (!token) return;
    if (attempt === 0)
      this.logger.warn(
        JSON.stringify({
          event: 'whatsapp_provider_ack_timeout',
          instanceId: instance.instanceId,
          providerMessageIds: group.whatsappMessageIds.slice(0, 20),
          chatwootMessageIds: group.messageIds.slice(0, 20),
        }),
      );
    try {
      for (const messageIds of chunkMessageIds(group.messageIds)) {
        await this.postProviderMessages(
          instance,
          token,
          buildProviderAckTimeoutRequest,
          group.conversationId,
          messageIds,
        );
      }
    } catch (error) {
      const status = error?.response?.status;
      if (isRetryableContactReadStatus(status)) {
        return this.retryContactRead(
          instance,
          'chatwoot_unavailable',
          attempt,
          status,
          () => this.sendAckTimeouts(instance, group, attempt + 1),
          'chatwoot_provider_ack_timeout',
        );
      }
      this.logger.warn(
        JSON.stringify({ event: 'chatwoot_provider_ack_timeout_rejected', instanceId: instance.instanceId, status }),
      );
    }
  }

  private async contactRead(instance: InstanceDto, target: ContactReadTarget, token: string): Promise<void> {
    const provider = await this.getProvider(instance);
    const trustedBaseUrl = provider && this.trustedChatwootBaseUrl(provider);
    if (!trustedBaseUrl) throw Object.assign(new Error('Chatwoot provider unavailable'), { response: { status: 503 } });

    const request = buildContactReadRequest({
      baseUrl: trustedBaseUrl,
      accountId: provider.accountId,
      conversationId: target.conversationId,
      messageId: target.messageId,
      token,
    });
    await axios.post(request.url, request.data, { headers: request.headers, timeout: 20_000, maxRedirects: 0 });
  }

  // Without the read-state token: the public contact API marks the whole
  // conversation seen "now" (older behaviour, kept for deployments without it).
  private async legacyContactLastSeen(instance: InstanceDto, message: MessageModel): Promise<void> {
    const context = await this.clientCw(instance);
    if (!context) return;
    const { client, provider } = context;
    const conversationId = message.chatwootConversationId;
    let sourceId = message.chatwootContactInboxSourceId;
    const inbox = (await this.getInbox(instance)) as inbox & { inbox_identifier?: string };

    if (!sourceId && inbox) {
      const conversation = (await client.conversations.get({
        accountId: Number(provider.accountId),
        conversationId: conversationId,
      })) as conversation_show & {
        last_non_activity_message: { conversation: { contact_inbox: contact_inboxes } };
      };
      sourceId = conversation.last_non_activity_message?.conversation?.contact_inbox?.source_id;
    }

    if (sourceId && inbox?.inbox_identifier) {
      await chatwootRequest(this.getClientCwConfig(provider), {
        method: 'POST',
        url:
          `/public/api/v1/inboxes/${inbox.inbox_identifier}/contacts/${encodeURIComponent(sourceId)}` +
          `/conversations/${conversationId}/update_last_seen`,
      });
    }
  }

  public async externalRead(
    instance: InstanceDto,
    params: { conversationId: number; messageId: number; sourceCursor: string },
  ): Promise<{ owners_updated?: number; owners_unchanged?: number } | null> {
    const token = this.configService.get<Chatwoot>('CHATWOOT').READ_STATE_INGRESS_TOKEN;
    if (!token) return null;

    const provider = await this.getProvider(instance);
    if (!provider) {
      this.logger.warn('provider not found for external read');
      return null;
    }

    const trustedBaseUrl = this.trustedChatwootBaseUrl(provider);
    if (!trustedBaseUrl) {
      this.logger.warn('provider URL is not the operator-controlled Chatwoot destination');
      return null;
    }

    const request = buildExternalReadRequest({
      baseUrl: trustedBaseUrl,
      accountId: provider.accountId,
      conversationId: params.conversationId,
      messageId: params.messageId,
      sourceCursor: params.sourceCursor,
      token,
    });
    const response = await axios.post(request.url, request.data, {
      headers: request.headers,
      timeout: 20_000,
      maxRedirects: 0,
    });

    return response.data;
  }

  public async create(instance: InstanceDto, data: ChatwootDto) {
    // The HTTP route contains only instanceName. Resolve the durable ID before
    // persisting the inbox signing secret; never trust a query-supplied ID.
    const storedInstance = await this.prismaRepository.instance.findUniqueOrThrow({
      where: { name: instance.instanceName },
      select: { id: true },
    });
    instance = { ...instance, instanceId: storedInstance.id };
    await this.waMonitor.waInstances[instance.instanceName].setChatwoot(data);

    if (data.autoCreate) {
      this.logger.log('Auto create chatwoot instance');
      const urlServer = this.configService.get<HttpServer>('SERVER').URL;

      await this.initInstanceChatwoot(
        instance,
        data.nameInbox ?? instance.instanceName.split('-cwId-')[0],
        `${urlServer}/chatwoot/webhook/${encodeURIComponent(instance.instanceName)}`,
        true,
        data.number,
        data.organization,
        data.logo,
      );
    } else {
      const inbox = await this.getInbox(instance, true);
      const webhookSecret = (inbox as any)?.secret;
      if (typeof webhookSecret === 'string' && webhookSecret.length >= CHATWOOT_WEBHOOK_SECRET_MIN_LENGTH) {
        await this.prismaRepository.chatwoot.update({
          where: { instanceId: instance.instanceId },
          data: { webhookSecret },
        });
        await this.cache.deleteAll(instance.instanceName);
      }
    }
    return data;
  }

  public async find(instance: InstanceDto): Promise<ChatwootDto> {
    try {
      return await this.waMonitor.waInstances[instance.instanceName].findChatwoot();
    } catch {
      this.logger.error('chatwoot not found');
      return { enabled: null, url: '' };
    }
  }

  public async getContact(instance: InstanceDto, id: number) {
    const context = await this.clientCw(instance);

    if (!context) {
      this.logger.warn('client not found');
      return null;
    }
    const { client, provider } = context;

    if (!id) {
      this.logger.warn('id is required');
      return null;
    }

    const contact = await client.contact.getContactable({
      accountId: Number(provider.accountId),
      id,
    });

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    return contact;
  }

  public async initInstanceChatwoot(
    instance: InstanceDto,
    inboxName: string,
    webhookUrl: string,
    qrcode: boolean,
    number: string,
    organization?: string,
    logo?: string,
  ) {
    const context = await this.clientCw(instance);

    if (!context) {
      this.logger.warn('client not found');
      return null;
    }
    const { client, provider } = context;

    const findInbox: any = await client.inboxes.list({
      accountId: Number(provider.accountId),
    });

    const checkDuplicate = findInbox.payload.map((inbox) => inbox.name).includes(inboxName);

    let inboxId: number;
    let selectedInbox: inbox;

    this.logger.log('Creating chatwoot inbox');
    if (!checkDuplicate) {
      const data = {
        type: 'api',
        webhook_url: webhookUrl,
        additional_attributes: {
          we_digital_provider: 'evo_whatsapp',
          we_digital_provider_contract_version: 2,
          read_status_source: CHATWOOT_WHATSAPP_READ_SOURCE,
        },
      };

      const inbox = await client.inboxes.create({
        accountId: Number(provider.accountId),
        data: {
          name: inboxName,
          channel: data as any,
        },
      });

      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      inboxId = inbox.id;
      selectedInbox = inbox;
    } else {
      const inbox = findInbox.payload.find((inbox) => inbox.name === inboxName);

      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      inboxId = inbox.id;
      selectedInbox = inbox;
    }
    await this.reconcileChatwootRouteBinding(instance, provider, selectedInbox, true);
    const webhookSecret = (selectedInbox as any)?.secret;
    if (typeof webhookSecret === 'string' && webhookSecret.length >= CHATWOOT_WEBHOOK_SECRET_MIN_LENGTH) {
      await this.prismaRepository.chatwoot.update({
        where: { instanceId: instance.instanceId },
        data: { webhookSecret },
      });
      await this.cache.deleteAll(instance.instanceName);
    }
    this.logger.log(`Inbox created - inboxId: ${inboxId}`);

    if (!this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT) {
      this.logger.log('Chatwoot bot contact is disabled');

      return true;
    }

    this.logger.log('Creating chatwoot bot contact');
    const contact =
      (await this.findContact(instance, '123456')) ||
      ((await this.createContact(
        instance,
        '123456',
        inboxId,
        false,
        organization ? organization : 'EvolutionAPI',
        logo ? logo : 'https://evolution-api.com/files/evolution-api-favicon.png',
      )) as any);

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const contactId = contact.id || contact.payload.contact.id;
    this.logger.log(`Contact created - contactId: ${contactId}`);

    if (qrcode) {
      this.logger.log('QR code enabled');
      const data = {
        contact_id: contactId.toString(),
        inbox_id: inboxId.toString(),
      };

      const conversation = await client.conversations.create({
        accountId: Number(provider.accountId),
        data,
      });

      if (!conversation) {
        this.logger.warn('conversation not found');
        return null;
      }

      let contentMsg = 'init';

      if (number) {
        contentMsg = `init:${number}`;
      }

      const message = await client.messages.create({
        accountId: Number(provider.accountId),
        conversationId: conversation.id,
        data: {
          content: contentMsg,
          message_type: 'outgoing',
        },
      });

      if (!message) {
        this.logger.warn('conversation not found');
        return null;
      }
      this.logger.log('Init message sent');
    }

    return true;
  }

  public async createContact(
    instance: InstanceDto,
    phoneNumber: string,
    inboxId: number,
    isGroup: boolean,
    name?: string,
    avatar_url?: string,
    jid?: string,
    rosterInboxId?: number,
  ) {
    try {
      const context = await this.clientCw(instance);

      if (!context) {
        this.logger.warn('client not found');
        return null;
      }
      const { provider } = context;
      const config = this.configService.get<Chatwoot>('CHATWOOT');
      const client = rosterInboxId
        ? new ChatwootClient({
            config: {
              ...this.getClientCwConfig(provider),
              headers: {
                ...this.getClientCwConfig(provider).headers,
                'X-Chatwoot-Native-Bridge-Token': config.NATIVE_BRIDGE_TOKEN,
                'X-Chatwoot-History-Import': '1',
                'X-Chatwoot-History-Inbox-Id': String(rosterInboxId),
              },
            },
          })
        : context.client;

      let data: any = {};
      if (!isGroup) {
        const isLidIdentifier = typeof jid === 'string' && (jid.endsWith('@lid') || jid.endsWith('@hosted.lid'));
        data = {
          inbox_id: inboxId,
          name: whatsappContactName(name) || phoneNumber,
          identifier: jid,
          avatar_url: avatar_url,
        };

        // Provisional LID contacts must not invent a phone_number from the LID user id.
        if (!isLidIdentifier && (!jid || jid.includes('@'))) {
          data['phone_number'] = `+${phoneNumber}`;
        }
      } else {
        data = {
          inbox_id: inboxId,
          name: name || phoneNumber,
          identifier: phoneNumber,
          avatar_url: avatar_url,
        };
      }

      const contact = await client.contacts.create({
        accountId: Number(provider.accountId),
        data,
      });

      if (!contact) {
        this.logger.warn('contact not found');
        return null;
      }

      const createdContact = contact as any;
      const createdContactId =
        createdContact?.payload?.id || createdContact?.payload?.contact?.id || createdContact?.id;
      const persistedContact = createdContactId
        ? null
        : jid
          ? await this.findContactByIdentifier(instance, jid)
          : await this.findContact(instance, phoneNumber);
      const contactId = createdContactId || persistedContact?.id;

      if (contactId && !rosterInboxId) {
        await this.addLabelToContact(provider.nameInbox, contactId);
      }

      return contact;
    } catch (error) {
      if ((error.status === 422 || error.response?.status === 422) && jid) {
        this.logger.warn(`Contact with identifier ${jid} creation failed (422). Checking if it already exists...`);
        const existingContact = await this.findContactByIdentifier(instance, jid);
        if (existingContact) {
          const contactId = existingContact.id;
          const provider = await this.getProvider(instance);
          if (!provider) {
            return null;
          }
          if (!rosterInboxId) await this.addLabelToContact(provider.nameInbox, contactId);
          return existingContact;
        }
      }

      this.logger.error('Error creating contact');
      return null;
    }
  }

  public async updateContact(instance: InstanceDto, id: number, data: any) {
    if (Object.prototype.hasOwnProperty.call(data, 'name') && !whatsappContactName(data.name)) {
      data = { ...data };
      delete data.name;
      if (Object.keys(data).length === 0) return null;
    }
    const context = await this.clientCw(instance);

    if (!context) {
      this.logger.warn('client not found');
      return null;
    }
    const { client, provider } = context;

    if (!id) {
      this.logger.warn('id is required');
      return null;
    }

    try {
      // The cached provider contact carries the old name/identifier. Optional call:
      // contact-boundary tests evaluate this method on a bare object.
      this.forgetProviderContactId?.(Number(id));
      const contact = await client.contacts.update({
        accountId: Number(provider.accountId),
        id,
        data,
      });

      return contact;
    } catch {
      return null;
    }
  }

  public async addLabelToContact(nameInbox: string, contactId: number) {
    try {
      const uri = this.configService.get<Chatwoot>('CHATWOOT').IMPORT.DATABASE.CONNECTION.URI;

      if (!uri) return false;

      const sqlTags = `SELECT id, taggings_count FROM tags WHERE name = $1 LIMIT 1`;
      const tagData = (await this.pgClient.query(sqlTags, [nameInbox]))?.rows[0];
      let tagId = tagData?.id;
      const taggingsCount = tagData?.taggings_count || 0;

      const sqlTag = `INSERT INTO tags (name, taggings_count) 
                      VALUES ($1, $2) 
                      ON CONFLICT (name) 
                      DO UPDATE SET taggings_count = tags.taggings_count + 1 
                      RETURNING id`;

      tagId = (await this.pgClient.query(sqlTag, [nameInbox, taggingsCount + 1]))?.rows[0]?.id;

      const sqlCheckTagging = `SELECT 1 FROM taggings 
                               WHERE tag_id = $1 AND taggable_type = 'Contact' AND taggable_id = $2 AND context = 'labels' LIMIT 1`;

      const taggingExists = (await this.pgClient.query(sqlCheckTagging, [tagId, contactId]))?.rowCount > 0;

      if (!taggingExists) {
        const sqlInsertLabel = `INSERT INTO taggings (tag_id, taggable_type, taggable_id, context, created_at) 
                                VALUES ($1, 'Contact', $2, 'labels', NOW())`;

        await this.pgClient.query(sqlInsertLabel, [tagId, contactId]);
      }

      return true;
    } catch {
      return false;
    }
  }

  public async findContactByIdentifier(instance: InstanceDto, identifier: string) {
    const context = await this.clientCw(instance);

    if (!context) {
      this.logger.warn('client not found');
      return null;
    }
    const { client, provider } = context;

    const searchResult = await client.contacts.search({
      accountId: Number(provider.accountId),
      q: identifier,
      sort: 'name',
    });
    const searchContacts = extractChatwootContacts(searchResult);
    const exactSearchMatch = searchContacts.find((contact) => contact.identifier === identifier);
    if (exactSearchMatch) {
      return exactSearchMatch;
    }

    const filterResult = await client.contacts.filter({
      accountId: Number(provider.accountId),
      payload: [
        {
          attribute_key: 'identifier',
          filter_operator: 'equal_to',
          values: [identifier],
        },
      ],
    });
    const filteredContacts = extractChatwootContacts(filterResult);

    return filteredContacts.find((contact) => contact.identifier === identifier) || filteredContacts[0] || null;
  }

  public async findContact(instance: InstanceDto, phoneNumber: string) {
    const context = await this.clientCw(instance);

    if (!context) {
      this.logger.warn('client not found');
      return null;
    }
    const { client, provider } = context;

    let query: any;
    const isGroup = phoneNumber.includes('@g.us');

    if (!isGroup) {
      query = `+${phoneNumber}`;
    } else {
      query = phoneNumber;
    }

    let contact: any;

    if (isGroup) {
      contact = await client.contacts.search({
        accountId: Number(provider.accountId),
        q: query,
      });
    } else {
      contact = await chatwootRequest(this.getClientCwConfig(provider), {
        method: 'POST',
        url: `/api/v1/accounts/${provider.accountId}/contacts/filter`,
        body: {
          payload: this.getFilterPayload(query),
        },
      });
    }

    const contacts = extractChatwootContacts(contact);
    if (contacts.length === 0) {
      this.logger.warn('contact not found');
      return null;
    }

    if (!isGroup) {
      return contacts.length > 1 ? this.findContactInContactList(contacts, query, provider) : contacts[0];
    } else {
      return contacts.find((contact) => contact.identifier === query);
    }
  }

  public async mergeContacts(baseId: number, mergeId: number, provider: ChatwootModel) {
    try {
      const contact = await chatwootRequest(this.getClientCwConfig(provider), {
        method: 'POST',
        url: `/api/v1/accounts/${provider.accountId}/actions/contact_merge`,
        body: {
          base_contact_id: baseId,
          mergee_contact_id: mergeId,
        },
      });

      return contact;
    } catch {
      this.logger.error('Error merging contacts');
      return null;
    }
  }

  private async mergeBrazilianContacts(contacts: any[], provider: ChatwootModel) {
    try {
      const contact = await chatwootRequest(this.getClientCwConfig(provider), {
        method: 'POST',
        url: `/api/v1/accounts/${provider.accountId}/actions/contact_merge`,
        body: {
          base_contact_id: contacts.find((contact) => contact.phone_number.length === 14)?.id,
          mergee_contact_id: contacts.find((contact) => contact.phone_number.length === 13)?.id,
        },
      });

      return contact;
    } catch {
      this.logger.error('Error merging contacts');
      return null;
    }
  }

  private findContactInContactList(contacts: any[], query: string, provider: ChatwootModel) {
    const phoneNumbers = this.getNumbers(query);
    const searchableFields = this.getSearchableFields();

    // eslint-disable-next-line prettier/prettier
    if (contacts.length === 2 && this.getClientCwConfig(provider).mergeBrazilContacts && query.startsWith('+55')) {
      const contact = this.mergeBrazilianContacts(contacts, provider);
      if (contact) {
        return contact;
      }
    }

    const phone = phoneNumbers.reduce(
      (savedNumber, number) => (number.length > savedNumber.length ? number : savedNumber),
      '',
    );

    const contact_with9 = contacts.find((contact) => contact.phone_number === phone);
    if (contact_with9) {
      return contact_with9;
    }

    for (const contact of contacts) {
      for (const field of searchableFields) {
        if (contact[field] && phoneNumbers.includes(contact[field])) {
          return contact;
        }
      }
    }

    return null;
  }

  private getNumbers(query: string) {
    const numbers = [];
    numbers.push(query);

    if (query.startsWith('+55') && query.length === 14) {
      const withoutNine = query.slice(0, 5) + query.slice(6);
      numbers.push(withoutNine);
    } else if (query.startsWith('+55') && query.length === 13) {
      const withNine = query.slice(0, 5) + '9' + query.slice(5);
      numbers.push(withNine);
    }

    return numbers;
  }

  private getSearchableFields() {
    return ['phone_number'];
  }

  private getFilterPayload(query: string) {
    const filterPayload = [];

    const numbers = this.getNumbers(query);
    const fieldsToSearch = this.getSearchableFields();

    fieldsToSearch.forEach((field, index1) => {
      numbers.forEach((number, index2) => {
        const queryOperator = fieldsToSearch.length - 1 === index1 && numbers.length - 1 === index2 ? null : 'OR';
        filterPayload.push({
          attribute_key: field,
          filter_operator: 'equal_to',
          values: [number.replace('+', '')],
          query_operator: queryOperator,
        });
      });
    });

    return filterPayload;
  }

  public async createConversation(instance: InstanceDto, body: any) {
    if (body && this.busCaptures?.has(body)) return BUS_CAPTURE_CONVERSATION;
    const remoteJid = typeof body?.key?.remoteJid === 'string' ? body.key.remoteJid : '';
    if (!remoteJid) {
      this.logger.warn('createConversation: missing remoteJid');
      return null;
    }

    const isGroup = remoteJid.endsWith('@g.us');
    const isDirectLid = !isGroup && (body.key.addressingMode === 'lid' || isLidJid(remoteJid));
    let phoneNumber: string | undefined = isDirectLid
      ? typeof body.key.remoteJidAlt === 'string'
        ? body.key.remoteJidAlt
        : undefined
      : remoteJid;

    // Baileys sometimes omits remoteJidAlt for LID chats. Resolve PN when possible;
    // otherwise keep a provisional @lid identity so ingress does not drop the message.
    if (isDirectLid && !isPhoneJid(phoneNumber)) {
      const lidJid = isLidJid(remoteJid) ? remoteJid : phoneNumber;
      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      const resolved =
        lidJid && waInstance?.resolvePhoneJidForLid ? await waInstance.resolvePhoneJidForLid(lidJid) : null;
      if (isPhoneJid(resolved)) {
        phoneNumber = resolved;
        body.key.remoteJidAlt = resolved;
        this.logger.verbose(`Resolved LID ${lidJid} → ${resolved} for createConversation`);
      } else if (isLidJid(lidJid)) {
        phoneNumber = toCanonicalHistoryJid(lidJid);
        this.logger.warn(`Using provisional LID contact for createConversation: ${phoneNumber}`);
      } else {
        this.logger.warn(`Unable to resolve LID for createConversation: ${remoteJid}`);
        return null;
      }
    }

    const isProvisionalLid = isDirectLid && isLidJid(phoneNumber);
    const cacheKey = `${instance.instanceName}:createConversation-${remoteJid}`;
    const lockKey = `${instance.instanceName}:lock:createConversation-${remoteJid}`;
    const maxWaitTime = 5000; // 5 seconds
    const context = await this.clientCw(instance);
    if (!context) return null;
    const { client, provider } = context;

    try {
      const providerInbox = await this.getInbox(instance);
      if (!providerInbox) return null;
      if (await this.providerConversationsEnabled(provider, Number(providerInbox.id))) {
        // A legacy cache entry must not bypass the shared database binding.
        const canonicalPeer = toCanonicalHistoryJid(phoneNumber);
        try {
          return await this.canonicalProviderConversation(
            instance,
            provider,
            Number(providerInbox.id),
            canonicalPeer,
            body,
          );
        } catch (error) {
          // A cached contact may have been merged or deleted in Chatwoot: look it up again.
          this.forgetProviderContact(provider, canonicalPeer);
          this.forgetProviderContact(provider, body?.key?.participantAlt);
          this.forgetProviderContact(provider, body?.key?.participant);
          throw error;
        }
      }

      // Processa atualização de contatos já criados @lid (only when we have a real PN)
      if (phoneNumber && remoteJid && !isGroup && !isProvisionalLid) {
        const contact = await this.findContact(instance, phoneNumber.split('@')[0]);
        if (contact && contact.identifier !== remoteJid) {
          this.logger.verbose(
            `Identifier needs update: (contact.identifier: ${contact.identifier}, phoneNumber: ${phoneNumber}, body.key.remoteJidAlt: ${remoteJid}`,
          );
          const updateContact = await this.updateContact(instance, contact.id, {
            identifier: phoneNumber,
            phone_number: `+${phoneNumber.split('@')[0]}`,
          });

          if (updateContact === null) {
            const baseContact = await this.findContact(instance, phoneNumber.split('@')[0]);
            if (baseContact) {
              await this.mergeContacts(baseContact.id, contact.id, provider);
              this.logger.verbose(
                `Merge contacts: (${baseContact.id}) ${baseContact.phone_number} and (${contact.id}) ${contact.phone_number}`,
              );
            }
          }
        }
      }
      this.logger.verbose(`--- Start createConversation ---`);
      this.logger.verbose(() => `Instance: ${JSON.stringify(instance)}`);

      // If it already exists in the cache, return conversationId
      if (await this.cache.has(cacheKey)) {
        const conversationId = (await this.cache.get(cacheKey)) as number;
        this.logger.verbose(`Found conversation to: ${phoneNumber}, conversation ID: ${conversationId}`);
        let conversationExists: any;
        try {
          conversationExists = await client.conversations.get({
            accountId: Number(provider.accountId),
            conversationId: conversationId,
          });
          this.logger.verbose(
            `Conversation exists: ID: ${conversationExists.id} - Name: ${conversationExists.meta.sender.name} - Identifier: ${conversationExists.meta.sender.identifier}`,
          );
        } catch (error) {
          this.logger.error(`Error getting conversation: ${error}`);
          conversationExists = false;
        }
        if (!conversationExists) {
          this.logger.verbose('Conversation does not exist, re-calling createConversation');
          this.cache.delete(cacheKey);
          return await this.createConversation(instance, body);
        }
        return conversationId;
      }

      // If lock already exists, wait until release or timeout
      if (await this.cache.has(lockKey)) {
        this.logger.verbose(`Operação de criação já em andamento para ${remoteJid}, aguardando resultado...`);
        const start = Date.now();
        while (await this.cache.has(lockKey)) {
          if (Date.now() - start > maxWaitTime) {
            this.logger.warn(`Timeout aguardando lock para ${remoteJid}`);
            break;
          }
          await new Promise((res) => setTimeout(res, this.LOCK_POLLING_DELAY_MS));
          if (await this.cache.has(cacheKey)) {
            const conversationId = (await this.cache.get(cacheKey)) as number;
            this.logger.verbose(`Resolves creation of: ${remoteJid}, conversation ID: ${conversationId}`);
            return conversationId;
          }
        }
      }

      // Adquire lock
      await this.cache.set(lockKey, true, 30);
      this.logger.verbose(`Bloqueio adquirido para: ${lockKey}`);

      try {
        /*
        Double check after lock
        Utilizei uma nova verificação para evitar que outra thread execute entre o terminio do while e o set lock
        */
        if (await this.cache.has(cacheKey)) {
          return (await this.cache.get(cacheKey)) as number;
        }

        const chatId = isGroup ? remoteJid : isProvisionalLid ? phoneNumber : phoneNumber.split('@')[0].split(':')[0];
        let nameContact = incomingWhatsappName(body) || chatId;
        const filterInbox = await this.getInbox(instance);
        if (!filterInbox) return null;

        if (isGroup) {
          this.logger.verbose(`Processing group conversation`);
          const group = await this.waMonitor.waInstances[instance.instanceName].client.groupMetadata(chatId);
          this.logger.verbose(`Group metadata: JID:${group.JID} - Subject:${group?.subject || group?.Name}`);

          const participantJid =
            !body.key.fromMe && isLidJid(body.key.participant) && isPhoneJid(body.key.participantAlt)
              ? body.key.participantAlt
              : body.key.participant;
          const isProvisionalParticipantLid = isLidJid(participantJid);
          nameContact = `${group.subject} (GROUP)`;

          const picture_url = { profilePictureUrl: await this.cachedAvatarUrl(instance, participantJid) };

          const findParticipant = isProvisionalParticipantLid
            ? await this.findContactByIdentifier(instance, participantJid)
            : await this.findContact(instance, participantJid.split('@')[0]);

          if (findParticipant) {
            this.logger.verbose(
              `Found participant: ID:${findParticipant.id} - Name: ${findParticipant.name} - identifier: ${findParticipant.identifier}`,
            );
            if (!findParticipant.name || findParticipant.name === chatId) {
              await this.updateContact(instance, findParticipant.id, { name: body.pushName });
            }
            this.enqueueAvatarSync(instance, {
              jid: participantJid,
              lane: 'live',
              contactId: Number(findParticipant.id) || undefined,
              hasAvatar: !!findParticipant.thumbnail,
              reason: 'group-activity',
            });
          } else {
            await this.createContact(
              instance,
              participantJid.split('@')[0].split(':')[0],
              filterInbox.id,
              false,
              body.pushName,
              picture_url.profilePictureUrl || null,
              participantJid,
            );
            this.enqueueAvatarSync(instance, { jid: participantJid, lane: 'live', reason: 'group-activity' });
          }
        }

        // Avatars come from the throttled avatar sync, never from a WhatsApp query here.
        const pictureLookupId = isProvisionalLid ? phoneNumber : chatId;
        const avatarJid = isGroup || isProvisionalLid ? pictureLookupId : `${chatId}@s.whatsapp.net`;
        const picture_url = { profilePictureUrl: await this.cachedAvatarUrl(instance, avatarJid) };

        this.logger.verbose(`Searching contact for: ${chatId}`);
        let contact = isProvisionalLid
          ? await this.findContactByIdentifier(instance, phoneNumber)
          : await this.findContact(instance, chatId);

        if (contact) {
          this.logger.verbose(`Found contact: ID:${contact.id} - Name:${contact.name}`);
          // The old file-name comparison against Chatwoot's blob thumbnail never matched,
          // so every 30-minute cache miss re-sent avatar_url. The avatar sync decides now.
          this.enqueueAvatarSync(instance, {
            jid: avatarJid,
            lane: 'live',
            contactId: Number(contact.id) || undefined,
            hasAvatar: !!contact.thumbnail,
            reason: 'conversation-activity',
          });
          if (!body.key.fromMe && replaceableWhatsappName(contact.name, chatId)) {
            contact = await this.updateContact(instance, contact.id, { name: nameContact });
          }
        } else {
          contact = await this.createContact(
            instance,
            isProvisionalLid ? phoneNumber.split('@')[0] : chatId,
            filterInbox.id,
            isGroup,
            nameContact,
            picture_url.profilePictureUrl || null,
            phoneNumber,
          );
          if (!picture_url.profilePictureUrl) {
            const createdId = contact?.payload?.id || contact?.payload?.contact?.id || contact?.id;
            this.enqueueAvatarSync(instance, {
              jid: avatarJid,
              lane: 'live',
              contactId: Number(createdId) || undefined,
              hasAvatar: false,
              reason: 'new-contact',
            });
          }
        }

        if (!contact) {
          this.logger.warn(`Contact not created or found`);
          return null;
        }

        const contactId = contact?.payload?.id || contact?.payload?.contact?.id || contact?.id;
        this.logger.verbose(`Contact ID: ${contactId}`);

        const contactConversations = (await client.contacts.listConversations({
          accountId: Number(provider.accountId),
          id: contactId,
        })) as any;

        if (!contactConversations || !contactConversations.payload) {
          this.logger.error(`No conversations found or payload is undefined`);
          return null;
        }

        let inboxConversation = contactConversations.payload.find(
          (conversation) => conversation.inbox_id == filterInbox.id,
        );
        if (inboxConversation) {
          if (provider.reopenConversation) {
            this.logger.verbose(
              `Found conversation in reopenConversation mode: ID: ${inboxConversation.id} - Name: ${inboxConversation.meta.sender.name} - Identifier: ${inboxConversation.meta.sender.identifier}`,
            );
            if (inboxConversation && provider.conversationPending && inboxConversation.status !== 'open') {
              await client.conversations.toggleStatus({
                accountId: Number(provider.accountId),
                conversationId: inboxConversation.id,
                data: {
                  status: 'pending',
                },
              });
            }
          } else {
            inboxConversation = contactConversations.payload.find(
              (conversation) =>
                conversation && conversation.status !== 'resolved' && conversation.inbox_id == filterInbox.id,
            );
            this.logger.verbose(() => `Found conversation: ${JSON.stringify(inboxConversation)}`);
          }

          if (inboxConversation) {
            this.logger.verbose(`Returning existing conversation ID: ${inboxConversation.id}`);
            this.cache.set(cacheKey, inboxConversation.id, 1800);
            if (isGroup) {
              void this.syncWhatsappGroupParticipants(instance, provider, Number(inboxConversation.id), chatId);
            }
            return inboxConversation.id;
          }
        }

        const data = {
          contact_id: contactId.toString(),
          inbox_id: filterInbox.id.toString(),
        };

        if (provider.conversationPending) {
          data['status'] = 'pending';
        }

        const conversation = await client.conversations.create({
          accountId: Number(provider.accountId),
          data,
        });

        if (!conversation) {
          this.logger.warn(`Conversation not created or found`);
          return null;
        }

        this.logger.verbose(`New conversation created of ${remoteJid} with ID: ${conversation.id}`);
        this.cache.set(cacheKey, conversation.id, 1800);
        if (isGroupJid(remoteJid)) {
          void this.syncWhatsappGroupParticipants(instance, provider, Number(conversation.id), remoteJid);
        }
        return conversation.id;
      } finally {
        await this.cache.delete(lockKey);
        this.logger.verbose(`Block released for: ${lockKey}`);
      }
    } catch (error) {
      this.logger.error(`Error in createConversation: ${error}`);
      return null;
    }
  }

  // One live groupMetadata + custom_attributes write per group conversation per
  // minute. A mention message used to run it twice (delivery and render) and every
  // mention in a busy group ran it again.
  private readonly groupParticipantSyncs = new Map<
    string,
    { at: number; value: Promise<ReturnType<typeof buildWhatsappGroupParticipantSnapshots>> }
  >();

  private syncWhatsappGroupParticipants(
    instance: InstanceDto,
    provider: ChatwootModel,
    conversationId: number,
    groupJid: string,
  ): Promise<ReturnType<typeof buildWhatsappGroupParticipantSnapshots>> {
    if (conversationId === BUS_CAPTURE_CONVERSATION) return this.localGroupParticipants(instance, groupJid);
    const key = `${instance.instanceName}|${provider.id}|${conversationId}|${groupJid}`;
    const cached = this.groupParticipantSyncs.get(key);
    if (cached && Date.now() - cached.at < 60_000) return cached.value;
    if (this.groupParticipantSyncs.size > 5_000) this.groupParticipantSyncs.clear();
    const value = this.runWhatsappGroupParticipantSync(instance, provider, conversationId, groupJid);
    this.groupParticipantSyncs.set(key, { at: Date.now(), value });
    // A failed sync (empty result) is retried on the next message.
    void value.then((snapshots) => {
      if (!snapshots.length && this.groupParticipantSyncs.get(key)?.value === value)
        this.groupParticipantSyncs.delete(key);
    });
    return value;
  }

  private async runWhatsappGroupParticipantSync(
    instance: InstanceDto,
    provider: ChatwootModel,
    conversationId: number,
    groupJid: string,
  ): Promise<ReturnType<typeof buildWhatsappGroupParticipantSnapshots>> {
    try {
      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      if (!waInstance?.findParticipants) return [];
      const groupParticipants = await waInstance.findParticipants({ groupJid });
      const snapshots = buildWhatsappGroupParticipantSnapshots(groupParticipants?.participants || []);
      if (!snapshots.length) return [];

      await chatwootRequest(this.getClientCwConfig(provider), {
        method: 'POST',
        url: `/api/v1/accounts/${provider.accountId}/conversations/${conversationId}/custom_attributes`,
        body: {
          merge: true,
          custom_attributes: {
            whatsapp_group_participants: snapshots,
          },
        },
      });
      return snapshots;
    } catch (error) {
      this.logger.warn(
        JSON.stringify({
          event: 'chatwoot_group_participants_sync_failed',
          conversationId,
          groupJid,
          errorClass: (error as any)?.name || 'Error',
          message: (error as any)?.message,
        }),
      );
      return [];
    }
  }

  private buildEvoRouteBinding(
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxId: number,
  ): ChatwootEvoRouteBinding | null {
    const localWaInstance = this.waMonitor.waInstances[instance.instanceName] as any;
    const waInstance =
      !instance.instanceId || localWaInstance?.instanceId === instance.instanceId ? localWaInstance : undefined;
    const runtimeInstance = waInstance?.instance || {};
    const ownerJid = runtimeInstance.ownerJid || instance.ownerJid;
    const receiverNumber = selectChatwootPhysicalReceiverNumber({
      ownerJid,
      number: runtimeInstance.number || instance.number,
    });

    return buildChatwootEvoRouteBinding({
      inboxId,
      instanceId: runtimeInstance.id || waInstance?.instanceId || instance.instanceId,
      instanceName: runtimeInstance.name || instance.instanceName,
      receiverNumber,
      signingKey: provider.token,
    });
  }

  private inboxRouteBinding(inboxRecord: inbox): ChatwootEvoRouteBinding | null {
    const additionalAttributes = (inboxRecord as any)?.additional_attributes;
    const binding = additionalAttributes?.we_digital_route_binding;
    return binding && typeof binding === 'object' ? (binding as ChatwootEvoRouteBinding) : null;
  }

  private async reconcileChatwootRouteBinding(
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxRecord: inbox,
    allowRebind: boolean,
  ): Promise<inbox> {
    const expectedBinding = this.buildEvoRouteBinding(instance, provider, inboxRecord.id);
    if (!expectedBinding) {
      this.logger.warn(`Chatwoot route unavailable for ${instance.instanceName}`);
      return inboxRecord;
    }

    const currentAttributes = (inboxRecord as any)?.additional_attributes;
    const currentBinding = this.inboxRouteBinding(inboxRecord);
    const bindingCurrent = chatwootEvoRouteBindingsEqual(currentBinding, expectedBinding);
    const readSourceCurrent = currentAttributes?.read_status_source === CHATWOOT_WHATSAPP_READ_SOURCE;
    if (bindingCurrent && readSourceCurrent) return inboxRecord;

    if (!bindingCurrent && currentBinding && !allowRebind) {
      this.logger.warn(`Chatwoot route changed for ${instance.instanceName}; explicit integration update required`);
      return inboxRecord;
    }

    const additionalAttributes = chatwootEvoInboxAttributes(currentAttributes, expectedBinding);

    try {
      await axios.patch(
        `${provider.url}/api/v1/accounts/${provider.accountId}/inboxes/${inboxRecord.id}`,
        { channel: { additional_attributes: additionalAttributes } },
        {
          headers: { 'api-access-token': provider.token },
          timeout: 20_000,
        },
      );
      return { ...inboxRecord, additional_attributes: additionalAttributes } as inbox;
    } catch (error) {
      this.logger.error(`Failed to bind Chatwoot route for ${instance.instanceName}: ${formatCaughtError(error)}`);
      return inboxRecord;
    }
  }

  private async ingressAttributes(
    instance: InstanceDto,
    provider: ChatwootModel,
    messageBody: any,
    clientSent = false,
  ) {
    const inboxRecord = await this.getInbox(instance);
    const expectedBinding = inboxRecord ? this.buildEvoRouteBinding(instance, provider, inboxRecord.id) : null;
    const storedBinding = inboxRecord ? this.inboxRouteBinding(inboxRecord) : null;
    const route = chatwootEvoRouteBindingsEqual(storedBinding, expectedBinding) ? expectedBinding : null;

    const user = this.waMonitor.waInstances[instance.instanceName]?.client?.user;
    const attributes = buildChatwootIngressAttributes(messageBody, route, clientSent, [user?.id, user?.lid]);
    const origin = await this.ingressOrigin(instance, messageBody);
    return {
      ...attributes,
      we_digital_ingress: {
        ...attributes.we_digital_ingress,
        source_payload_sha256: messageBody?.key && messageBody?.message ? inboundPayloadHash(messageBody) : null,
        ...(origin ? { origin } : {}),
        ...messageKindMarks(messageBody?.message),
      },
    };
  }

  // we:Digital (owner, 2026-11-16): a fromMe message is "api" when this API recorded its id before sending,
  // otherwise "native" (phone, WhatsApp Web, another linked device). One primary-key lookup, no WhatsApp call.
  private async ingressOrigin(instance: InstanceDto, messageBody: any): Promise<FromMeOrigin | null> {
    if (messageBody?.key?.fromMe !== true) return null;
    const instanceId = instance.instanceId ?? this.waMonitor.waInstances[instance.instanceName]?.instanceId;
    try {
      return await fromMeOrigin(this.prismaRepository as any, instanceId, messageBody.key.id);
    } catch (error) {
      // Unknown origin keeps Chatwoot's previous rule for the message; delivery never waits on this.
      this.logger.warn(`fromMe origin lookup failed: ${formatCaughtError(error)}`);
      return null;
    }
  }

  public async getInbox(instance: InstanceDto, allowRebind = false): Promise<inbox | null> {
    const provider = await this.getProvider(instance);
    if (!provider) {
      this.logger.warn('provider not found');
      return null;
    }

    const cacheKey = chatwootInboxCacheKey(instance.instanceName, provider);
    if (await this.cache.has(cacheKey)) {
      const cachedInbox = (await this.cache.get(cacheKey)) as inbox;
      if (cachedInbox?.name === provider.nameInbox) {
        const reconciledInbox = await this.reconcileChatwootRouteBinding(instance, provider, cachedInbox, allowRebind);
        this.cache.set(cacheKey, reconciledInbox);
        return reconciledInbox;
      }
      await this.cache.delete(cacheKey);
    }

    const client = new ChatwootClient({
      config: this.getClientCwConfig(provider),
    });

    const inboxList = (await client.inboxes.list({
      accountId: Number(provider.accountId),
    })) as any;

    if (!Array.isArray(inboxList?.payload)) {
      this.logger.warn('inbox not found');
      return null;
    }

    const findByName = selectUniqueChatwootInbox(inboxList.payload, provider.nameInbox);

    if (!findByName) {
      const matchingInboxes = inboxList.payload.filter((candidate) => candidate.name === provider.nameInbox).length;
      this.logger.warn(`Expected one Chatwoot inbox for ${instance.instanceName}, found ${matchingInboxes}`);
      return null;
    }

    const reconciledInbox = await this.reconcileChatwootRouteBinding(instance, provider, findByName, allowRebind);
    this.cache.set(cacheKey, reconciledInbox);
    return reconciledInbox;
  }

  public async createMessage(
    instance: InstanceDto,
    conversationId: number,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    privateMessage?: boolean,
    attachments?: {
      content: unknown;
      encoding: string;
      filename: string;
    }[],
    messageBody?: any,
    sourceId?: string,
    quotedMsg?: MessageModel,
    clientSent = false,
  ) {
    const context = await this.clientCw(instance);

    if (!context) {
      this.logger.warn('client not found');
      return null;
    }
    const { client, provider } = context;

    const replyToIds = await this.getReplyToIds(messageBody, instance);

    const sourceReplyId = quotedMsg?.chatwootMessageId || null;

    const ingressAttributes = await this.ingressAttributes(instance, provider, messageBody, clientSent);
    const request = {
      accountId: Number(provider.accountId),
      conversationId: conversationId,
      data: {
        content: content,
        message_type: messageType,
        attachments: attachments,
        private: privateMessage || false,
        source_id: sourceId,
        content_attributes: {
          ...replyToIds,
          ...ingressAttributes,
        },
        source_reply_id: sourceReplyId ? sourceReplyId.toString() : null,
      },
    };
    const capture = messageBody && this.busCaptures?.get(messageBody);
    if (capture) {
      capture.message = {
        content: content ?? null,
        message_type: messageType,
        content_attributes: request.data.content_attributes,
      };
      return { id: BUS_CAPTURE_CONVERSATION } as any;
    }
    const queued = messageBody && this.durableInboundBodies.has(messageBody);
    const message = queued
      ? (
          await axios.post(
            requireTrustedChatwootUrl(
              provider.url,
              this.configService.get<Chatwoot>('CHATWOOT').TRUSTED_BASE_URL,
              `/api/v1/accounts/${provider.accountId}/conversations/${conversationId}/messages`,
            ),
            request.data,
            {
              // The bridge credential engages Chatwoot's create-or-return-existing
              // by (inbox_id, source_id); without it a replay is a 422 unique violation.
              headers: {
                'api-access-token': provider.token,
                'X-Chatwoot-Native-Bridge-Token': this.configService.get<Chatwoot>('CHATWOOT').NATIVE_BRIDGE_TOKEN,
              },
              timeout: 30_000,
              maxRedirects: 0,
            },
          )
        ).data
      : await client.messages.create(request);

    if (!message) {
      this.logger.warn('message not found');
      return null;
    }

    if (!queued) await this.bindInboundChatwootMessageId(sourceId, message, instance, conversationId);

    return message;
  }

  public async getOpenConversationByContact(
    instance: InstanceDto,
    inbox: inbox,
    contact: generic_id & contact,
  ): Promise<conversation> {
    const context = await this.clientCw(instance);

    if (!context) {
      this.logger.warn('client not found');
      return null;
    }
    const { client, provider } = context;

    const conversations = (await client.contacts.listConversations({
      accountId: Number(provider.accountId),
      id: contact.id,
    })) as any;

    return (
      conversations.payload.find(
        (conversation) => conversation.inbox_id === inbox.id && conversation.status === 'open',
      ) || undefined
    );
  }

  public async createBotMessage(
    instance: InstanceDto,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    attachments?: {
      content: unknown;
      encoding: string;
      filename: string;
    }[],
  ) {
    const context = await this.clientCw(instance);

    if (!context) {
      this.logger.warn('client not found');
      return null;
    }
    const { client, provider } = context;

    const contact = await this.findContact(instance, '123456');

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const filterInbox = await this.getInbox(instance);

    if (!filterInbox) {
      this.logger.warn('inbox not found');
      return null;
    }

    const conversation = await this.getOpenConversationByContact(instance, filterInbox, contact);

    if (!conversation) {
      this.logger.warn('conversation not found');
      return;
    }

    const message = await client.messages.create({
      accountId: Number(provider.accountId),
      conversationId: conversation.id,
      data: {
        content: content,
        message_type: messageType,
        attachments: attachments,
      },
    });

    if (!message) {
      this.logger.warn('message not found');
      return null;
    }

    return message;
  }

  private async sendData(
    conversationId: number,
    fileStream: Readable,
    fileName: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    content?: string,
    instance?: InstanceDto,
    messageBody?: any,
    sourceId?: string,
    quotedMsg?: MessageModel,
    provider?: ChatwootModel,
    clientSent = false,
    recovery?: {
      inboxId: number;
      timestamp: number;
      peer: string;
      mimetype: string;
      size: number;
      sha256: string;
      mediaType: string;
      nativeSource?: { message_type: string; sha256: string };
    },
    // The type WhatsApp gave the file (after HEIC→JPEG); never guessed from a
    // possibly cut name (C289).
    fileContentType?: string,
  ) {
    const busCapture = !recovery && messageBody ? this.busCaptures?.get(messageBody) : undefined;
    if (sourceId && !busCapture && this.isImportHistoryAvailable()) {
      const messageAlreadySaved = await chatwootImport.getExistingSourceIds([sourceId], conversationId);
      if (messageAlreadySaved) {
        if (messageAlreadySaved.size > 0) {
          if (recovery) throw new Error('cached_media_destination_rotated_before_import');
          this.logger.warn('Message already saved on chatwoot');
          return null;
        }
      }
    }
    // form-data buffers a stream source up to maxDataSize (2 MB by default) and then errors with
    // "DelayedStream#maxDataSize of 2097152 bytes exceeded": every inbound photo, video or PDF over 2 MB failed and
    // was retried forever. Chatwoot enforces its own attachment limit, so no cap here.
    const data = new FormData({ maxDataSize: Infinity });

    if (content) {
      data.append('content', content);
    }

    data.append('message_type', messageType);

    data.append('attachments[]', fileStream, {
      filename: fileName,
      ...(recovery ? { contentType: recovery.mimetype } : fileContentType ? { contentType: fileContentType } : {}),
    });

    let expectedContentAttributes: Record<string, unknown> = {};
    const sourceReplyId = quotedMsg?.chatwootMessageId || null;

    if (!provider) {
      this.logger.warn('provider not found');
      return null;
    }

    if (messageBody && instance) {
      const replyToIds = await this.getReplyToIds(messageBody, instance);
      const ingressAttributes = await this.ingressAttributes(instance, provider, messageBody, clientSent);
      const contentAttributes = JSON.stringify({
        ...replyToIds,
        ...ingressAttributes,
        ...(recovery
          ? {
              provider_history_native: {
                message_id: messageBody.id,
                from_me: messageBody.key.fromMe,
                remote_jid: messageBody.key.remoteJid,
                participant: messageBody.key.participant ?? messageBody.participant ?? null,
                participant_alt: messageBody.key.participantAlt ?? null,
                push_name: messageBody.pushName ?? null,
                ...(recovery.nativeSource ? { source: recovery.nativeSource } : {}),
                ...(messageBody.message?.templateMessage
                  ? { template: retainedTemplate(messageBody.message).metadata }
                  : {}),
              },
            }
          : {}),
      });
      expectedContentAttributes = JSON.parse(contentAttributes);
      data.append('content_attributes', contentAttributes);
    }

    if (busCapture) {
      const chunks: Buffer[] = [];
      for await (const chunk of fileStream) chunks.push(Buffer.from(chunk));
      busCapture.message = {
        content: content || null,
        message_type: messageType,
        content_attributes: expectedContentAttributes,
      };
      busCapture.file = { bytes: Buffer.concat(chunks), fileName, contentType: fileContentType };
      return { id: BUS_CAPTURE_CONVERSATION } as any;
    }

    if (sourceReplyId) {
      data.append('source_reply_id', sourceReplyId.toString());
    }

    if (sourceId) {
      data.append('source_id', sourceId);
    }

    if (recovery) {
      if (!['incoming', 'outgoing'].includes(messageType) || !instance || !sourceId || !provider)
        throw new Error('cached_media_silent_import_unavailable');
      data.append('external_created_at', String(recovery.timestamp));
      data.append('private', 'false');
      data.append('provider_peer', recovery.peer);
      data.append('provider_file_sha256', recovery.sha256);
      data.append('provider_file_bytes', String(recovery.size));
      data.append('provider_media_type', recovery.mediaType);
      data.append('provider_instance_id', instance.instanceId || messageBody.instanceId);
      data.append('provider_instance_name', instance.instanceName);
      const binding = await this.assertSilentHistoryMediaCapability(instance, provider, recovery.inboxId);
      data.append('provider_receiver_fingerprint', binding.receiver_fingerprint);
    }
    const durable = !recovery && this.durableInboundBodies.has(messageBody);
    const config = {
      method: 'post',
      maxBodyLength: Infinity,
      url:
        recovery || durable
          ? requireTrustedChatwootUrl(
              provider.url,
              this.configService.get<Chatwoot>('CHATWOOT').TRUSTED_BASE_URL,
              `/api/v1/accounts/${provider.accountId}/conversations/${conversationId}/messages`,
            )
          : `${provider.url}/api/v1/accounts/${provider.accountId}/conversations/${conversationId}/messages`,
      ...(recovery || this.durableInboundBodies.has(messageBody) ? { timeout: 30_000, maxRedirects: 0 } : {}),
      headers: {
        'api-access-token': provider.token,
        ...(recovery
          ? {
              'X-Chatwoot-Native-Bridge-Token': this.configService.get<Chatwoot>('CHATWOOT').NATIVE_BRIDGE_TOKEN,
              'X-Chatwoot-History-Import': '1',
              'X-Chatwoot-History-Inbox-Id': String(recovery.inboxId),
            }
          : durable
            ? { 'X-Chatwoot-Native-Bridge-Token': this.configService.get<Chatwoot>('CHATWOOT').NATIVE_BRIDGE_TOKEN }
            : {}),
        ...data.getHeaders(),
      },
      data: data,
    };

    try {
      const { data } = await axios.request(config);

      if (!recovery && !this.durableInboundBodies.has(messageBody))
        await this.bindInboundChatwootMessageId(sourceId, data, instance, conversationId);

      return recovery ? { message: data, expectedContentAttributes } : data;
    } catch (error) {
      if (recovery) throw new Error('cached_media_import_write_outcome_unconfirmed');
      // A durable delivery needs the receiver outcome (status/code), not a silent null.
      if (durable) throw error;
      this.logger.error(error);
    }
  }

  private readCachedRecoveryObject(name: string, limit: number, mime: string) {
    return readStoredFile(name, limit, mime);
  }

  private async readRecoveryMedia(message: MessageModel, provider: ChatwootModel): Promise<Buffer> {
    const key = message.key as { id?: string; remoteJid?: string };
    if (isGroupJid(key.remoteJid || '') && key.id) {
      if (!provider.accountId || !provider.url) throw new Error('cached_media_retained_account_unavailable');
      // Reuse authenticated stored bytes from the same group in this account before a provider download.
      const routes = await this.prismaRepository.chatwoot.findMany({
        where: { enabled: true, accountId: provider.accountId, url: provider.url },
        select: { instanceId: true },
      });
      if (routes.length > 100) throw new Error('cached_media_retained_route_limit');
      const candidates = await this.prismaRepository.message.findMany({
        where: {
          instanceId: { in: routes.map((route) => route.instanceId) },
          messageType: message.messageType,
          messageTimestamp: message.messageTimestamp,
          AND: [{ key: { path: ['id'], equals: key.id } }, { key: { path: ['remoteJid'], equals: key.remoteJid } }],
          Media: { isNot: null },
        },
        include: { Media: true },
        take: 26,
        orderBy: { id: 'asc' },
      });
      const bytes = await readRetainedGroupMedia(
        message,
        candidates.flatMap(({ Media, ...source }) => (Media ? [{ message: source, media: Media }] : [])),
        async (name, limit, mime) => this.readCachedRecoveryObject(name, limit, mime),
      );
      if (bytes) {
        const current = await this.prismaRepository.message.findMany({
          where: { id: { in: candidates.map((candidate) => candidate.id) } },
          include: { Media: true },
          orderBy: { id: 'asc' },
        });
        if (!isDeepStrictEqual(current, candidates)) throw new Error('cached_media_retained_source_rotated');
        return bytes;
      }
      if (
        [
          'videoMessage',
          'documentMessage',
          'imageMessage',
          'audioMessage',
          'stickerMessage',
          'associatedChildMessage',
        ].includes(message.messageType)
      ) {
        const retained = await this.readRecoveryChatwootVideo(
          message,
          provider,
          routes.map((route) => route.instanceId),
        );
        if (retained) return retained;
      }
    }
    return readRetainedRecoveryMedia(message);
  }

  private async readRecoveryChatwootVideo(message: MessageModel, provider: ChatwootModel, instanceIds: string[]) {
    const key = message.key as { id: string; remoteJid: string };
    const readNatives = () =>
      this.prismaRepository.message.findMany({
        where: {
          instanceId: { in: instanceIds },
          AND: [{ key: { path: ['id'], equals: key.id } }, { key: { path: ['remoteJid'], equals: key.remoteJid } }],
        },
        take: 26,
        orderBy: { id: 'asc' },
      });
    const nativeCandidates = await readNatives();
    const readCopies = async () =>
      (
        await postgresClient.getChatwootConnection().query(
          `SELECT m.id,m.account_id,m.inbox_id,m.source_id,m.message_type,m.private,
             extract(epoch from m.created_at)::double precision AS created_at_epoch,c.display_id,
             b.peer,ch.additional_attributes->'we_digital_route_binding'->>'instance_id' AS instance_id,
             a.id AS attachment_id,bl.id::text AS blob_id,bl.key,bl.byte_size::text,bl.content_type,bl.checksum
           FROM messages m JOIN conversations c ON c.id=m.conversation_id
             AND c.account_id=m.account_id AND c.inbox_id=m.inbox_id
           JOIN provider_conversation_bindings b ON b.conversation_id=c.id
             AND b.account_id=c.account_id AND b.inbox_id=c.inbox_id AND b.provider='whatsapp'
           JOIN contacts ct ON ct.id=c.contact_id AND ct.account_id=c.account_id
           JOIN contact_inboxes ci ON ci.id=c.contact_inbox_id AND ci.contact_id=ct.id AND ci.inbox_id=c.inbox_id
           JOIN inboxes i ON i.id=c.inbox_id AND i.account_id=c.account_id AND i.channel_type='Channel::Api'
           JOIN channel_api ch ON ch.id=i.channel_id AND ch.account_id=c.account_id
           JOIN attachments a ON a.message_id=m.id AND a.account_id=m.account_id
           JOIN active_storage_attachments sa ON sa.record_type='Attachment' AND sa.record_id=a.id AND sa.name='file'
           JOIN active_storage_blobs bl ON bl.id=sa.blob_id
           WHERE m.account_id=$1 AND m.source_id=ANY($2::text[]) AND b.peer=$3 AND ct.identifier=$3
             AND ch.additional_attributes->>'we_digital_provider'='evo_whatsapp'
             AND ch.additional_attributes->'we_digital_route_binding'->>'instance_id'=ANY($4::text[])
           ORDER BY m.id,a.id LIMIT 26`,
          [Number(provider.accountId), [key.id, toChatwootSourceId(key.id)], key.remoteJid, instanceIds],
        )
      ).rows as RetainedChatwootVideo[];
    const copies = await readCopies();
    const trusted = this.configService.get<Chatwoot>('CHATWOOT');
    const bytes = await readRetainedChatwootGroupVideo(
      message,
      nativeCandidates,
      copies,
      Number(provider.accountId),
      async (copy, limit) => {
        const response = await axios.request({
          method: 'GET',
          url: requireTrustedChatwootUrl(
            provider.url,
            trusted.TRUSTED_BASE_URL,
            `/api/v1/accounts/${provider.accountId}/conversations/${copy.display_id}/messages`,
          ),
          params: { source_ids: [copy.source_id] },
          headers: {
            'api-access-token': provider.token,
            'X-Chatwoot-Native-Bridge-Token': trusted.NATIVE_BRIDGE_TOKEN,
          },
          timeout: 60_000,
          maxRedirects: 0,
          maxContentLength: 1024 * 1024,
        });
        const url = retainedVideoProxyUrl(copy, response.data?.payload, new URL(trusted.TRUSTED_BASE_URL).origin);
        const stored = await readRetainedChatwootMedia(url, (target, hop) =>
          axios.request({
            method: 'GET',
            url: target,
            responseType: 'arraybuffer',
            timeout: 60_000,
            maxRedirects: 0,
            maxContentLength: limit,
            validateStatus: (status) => status >= 200 && status < (hop ? 400 : 300),
          }),
        );
        if (stored.headers['content-type']?.split(';')[0] !== copy.content_type)
          throw new Error('retained_cw_video_response_mime');
        return Buffer.from(stored.data);
      },
    );
    if (!bytes) return null;
    const current = await readNatives();
    const currentRoutes = await this.prismaRepository.chatwoot.findMany({
      where: { enabled: true, accountId: provider.accountId, url: provider.url },
      select: { instanceId: true },
    });
    if (
      !isDeepStrictEqual(current, nativeCandidates) ||
      !isDeepStrictEqual(await readCopies(), copies) ||
      !isDeepStrictEqual(currentRoutes.map((route) => route.instanceId).sort(), [...instanceIds].sort())
    )
      throw new Error('retained_cw_video_source_rotated');
    return bytes;
  }

  private async assertSilentHistoryMediaCapability(instance: InstanceDto, provider: ChatwootModel, inboxId: number) {
    const payload = await this.providerConversationRequest(provider, 'GET', { inbox_id: inboxId });
    const binding = this.buildEvoRouteBinding(instance, provider, inboxId);
    if (
      payload?.enabled !== true ||
      payload?.provider !== 'whatsapp' ||
      payload?.whatsapp_history_import_contract_version !== 1 ||
      !binding ||
      !chatwootEvoRouteBindingsEqual(binding, payload.binding)
    )
      throw new Error('cached_media_silent_import_unavailable');
    return binding;
  }

  private async assertTaggedHistoryMediaStored(
    messages: MessageModel[],
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxId: number,
    requiredSources = new Set<string>(),
  ) {
    if (!messages.length) return new Set<string>();
    const bySource = new Map(
      messages.map((message) => [toChatwootSourceId((message.key as { id: string }).id), message]),
    );
    const aliases = Array.from(bySource.keys()).flatMap((source) => [source, source.substring(5)]);
    const query = await postgresClient.getChatwootConnection().query(
      `SELECT m.id, m.source_id, m.message_type, m.private, m.created_at, extract(epoch from m.created_at)::double precision AS created_at_epoch, c.display_id, a.id AS attachment_id,
         a.meta AS attachment_meta, a.file_type, b.byte_size, pc.peer
       FROM messages m JOIN conversations c ON c.id=m.conversation_id AND c.account_id=m.account_id AND c.inbox_id=m.inbox_id
       JOIN attachments a ON a.message_id=m.id AND a.account_id=m.account_id
       JOIN active_storage_attachments sa ON sa.record_type='Attachment' AND sa.record_id=a.id AND sa.name='file'
       JOIN active_storage_blobs b ON b.id=sa.blob_id
       JOIN provider_conversation_bindings pc ON pc.conversation_id=c.id AND pc.account_id=c.account_id
         AND pc.inbox_id=c.inbox_id AND pc.provider='whatsapp'
       WHERE m.account_id=$1 AND m.inbox_id=$2 AND m.source_id=ANY($3::text[]) AND a.meta ? 'whatsapp_history_sha256'`,
      [Number(provider.accountId), inboxId, aliases],
    );
    const seen = new Set<string>();
    for (const row of query.rows) {
      const sourceId = toChatwootSourceId(row.source_id);
      const message = bySource.get(sourceId);
      const sha256 = row.attachment_meta?.whatsapp_history_sha256;
      const mediaType = message ? cachedHistoryMediaType(message) : undefined;
      const nativeMedia = message ? nativeCachedMediaPayload(message) : null;
      const nativePeers = message ? Array.from(chatwootImport.createMessagesMapByIdentity([message]).keys()) : [];
      if (
        !message ||
        seen.has(sourceId) ||
        !/^[0-9a-f]{64}$/.test(sha256) ||
        !['image', 'audio', 'video', 'document'].includes(mediaType) ||
        row.attachment_meta?.whatsapp_history_media_type !== mediaType ||
        !nativeMedia ||
        nativeMedia.digest.toString('hex') !== sha256 ||
        nativePeers.length !== 1 ||
        nativePeers[0] !== row.peer ||
        !Number.isSafeInteger(Number(row.byte_size)) ||
        Number(row.byte_size) < 1 ||
        Number(row.byte_size) > CACHED_MEDIA_FILE_LIMIT ||
        typeof (message.key as any).fromMe !== 'boolean' ||
        Number(row.message_type) !== ((message.key as any).fromMe ? 1 : 0) ||
        row.private !== false ||
        typeof row.created_at_epoch !== 'number' ||
        !Number.isFinite(row.created_at_epoch) ||
        Math.floor(row.created_at_epoch) !== message.messageTimestamp ||
        !Number.isSafeInteger(Number(row.display_id)) ||
        Number(row.display_id) < 1 ||
        typeof row.peer !== 'string' ||
        !row.peer
      )
        throw new Error('cached_media_tagged_destination_unconfirmed');
      // Reported native length may be inconsistent. The native SHA must match
      // above, and the authenticated receiver must prove the physical bytes
      // and measured blob size below before this source is accepted.
      await this.verifyTaggedMediaStorageProof(instance, provider, inboxId, message, row, mediaType, sha256);
      seen.add(sourceId);
    }
    if ([...requiredSources].some((source) => !seen.has(source)))
      throw new Error('cached_media_tagged_destination_rotated');
    return seen;
  }

  private async verifyTaggedMediaStorageProof(
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxId: number,
    message: MessageModel,
    row: any,
    mediaType: string,
    sha256: string,
  ) {
    const binding = await this.assertSilentHistoryMediaCapability(instance, provider, inboxId);
    let proof: any;
    try {
      const response = await axios.request({
        method: 'GET',
        maxRedirects: 0,
        timeout: 15_000,
        url: requireTrustedChatwootUrl(
          provider.url,
          this.configService.get<Chatwoot>('CHATWOOT').TRUSTED_BASE_URL,
          `/api/v1/accounts/${provider.accountId}/inboxes/${inboxId}/conversations/${row.display_id}/messages/${row.id}`,
        ),
        headers: {
          'api-access-token': provider.token,
          'X-Chatwoot-Native-Bridge-Token': this.configService.get<Chatwoot>('CHATWOOT').NATIVE_BRIDGE_TOKEN,
        },
        params: {
          history_media_proof: '1',
          provider_instance_id: instance.instanceId || message.instanceId,
          provider_instance_name: instance.instanceName,
          provider_receiver_fingerprint: binding.receiver_fingerprint,
          provider_peer: row.peer,
          source_id: toChatwootSourceId((message.key as { id: string }).id),
          message_type: (message.key as any).fromMe ? 'outgoing' : 'incoming',
          private: 'false',
          external_created_at: String(message.messageTimestamp),
          provider_file_sha256: sha256,
          provider_file_bytes: String(row.byte_size),
          provider_media_type: mediaType,
        },
      });
      proof = response.data?.whatsapp_history_media_proof;
    } catch {
      throw new Error('cached_media_stored_bytes_unconfirmed');
    }
    if (
      proof?.verified !== true ||
      proof.message_id !== Number(row.id) ||
      proof.source_id !== toChatwootSourceId((message.key as { id: string }).id) ||
      proof.attachment_id !== Number(row.attachment_id) ||
      proof.sha256 !== sha256 ||
      proof.byte_size !== Number(row.byte_size) ||
      proof.media_type !== mediaType
    )
      throw new Error('cached_media_stored_bytes_unconfirmed');
  }

  private async verifyRecoveryMediaDestination(
    message: MessageModel,
    provider: ChatwootModel,
    inboxId: number,
    descriptor: { filename: string; mimetype: string; size: number; digest: Buffer },
    bytes: Buffer,
    expected: { conversationId: number; displayId: number; content: string; attributes: Record<string, unknown> },
  ) {
    const rows = await postgresClient.getChatwootConnection().query(
      `SELECT m.id, m.message_type, m.private, m.account_id, m.inbox_id, m.created_at, extract(epoch from m.created_at)::double precision AS created_at_epoch, m.content, m.content_attributes, c.id AS conversation_id, c.display_id,
         c.account_id AS conversation_account, c.inbox_id AS conversation_inbox,
         a.id AS attachment_id, a.meta AS attachment_meta, b.byte_size, b.content_type, b.filename, b.checksum
       FROM messages m JOIN conversations c ON c.id=m.conversation_id
       JOIN attachments a ON a.message_id=m.id AND a.account_id=m.account_id
       JOIN active_storage_attachments sa ON sa.record_type='Attachment' AND sa.record_id=a.id AND sa.name='file'
       JOIN active_storage_blobs b ON b.id=sa.blob_id
       WHERE m.inbox_id=$1 AND m.source_id=ANY($2::text[])`,
      [inboxId, [toChatwootSourceId((message.key as { id: string }).id), (message.key as { id: string }).id]],
    );
    const row = rows.rows[0];
    let contentAttributes: unknown = row?.content_attributes;
    try {
      if (typeof contentAttributes === 'string') contentAttributes = JSON.parse(contentAttributes);
    } catch {
      throw new Error('cached_media_import_postimage_unconfirmed');
    }
    if (
      !contentAttributes ||
      typeof contentAttributes !== 'object' ||
      Array.isArray(contentAttributes) ||
      Object.getPrototypeOf(contentAttributes) !== Object.prototype
    )
      throw new Error('cached_media_import_postimage_unconfirmed');
    if (
      rows.rows.length !== 1 ||
      Number(row.message_type) !== ((message.key as { fromMe: boolean }).fromMe ? 1 : 0) ||
      row.private !== false ||
      Number(row.account_id) !== Number(provider.accountId) ||
      Number(row.conversation_account) !== Number(provider.accountId) ||
      Number(row.conversation_inbox) !== inboxId ||
      Number(row.byte_size) !== bytes.length ||
      Number(row.conversation_id) !== expected.conversationId ||
      Number(row.display_id) !== expected.displayId ||
      row.content !== (expected.content || null) ||
      Object.entries(expected.attributes).some(
        ([key, value]) => !isDeepStrictEqual((contentAttributes as Record<string, unknown>)[key], value),
      ) ||
      row.attachment_meta?.whatsapp_history_sha256 !== descriptor.digest.toString('hex') ||
      row.attachment_meta?.whatsapp_history_media_type !== cachedHistoryMediaType(message) ||
      (!cachedMediaMIMEsEqual(retainedHistoryMedia(message).type, descriptor.mimetype, row.content_type) &&
        !(
          message.messageType === 'lottieStickerMessage' &&
          descriptor.mimetype === 'application/was' &&
          row.content_type === 'application/zip'
        )) ||
      row.filename !== descriptor.filename ||
      row.checksum !== createHash('md5').update(bytes).digest('base64') ||
      typeof row.created_at_epoch !== 'number' ||
      !Number.isFinite(row.created_at_epoch) ||
      Math.floor(row.created_at_epoch) !== message.messageTimestamp
    )
      throw new Error('cached_media_import_postimage_unconfirmed');
  }

  public async createBotQr(
    instance: InstanceDto,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    fileStream?: Readable,
    fileName?: string,
  ) {
    const context = await this.clientCw(instance);

    if (!context) {
      this.logger.warn('client not found');
      return null;
    }
    const { provider } = context;

    if (!this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT) {
      this.logger.log('Chatwoot bot contact is disabled');

      return true;
    }

    const contact = await this.findContact(instance, '123456');

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const filterInbox = await this.getInbox(instance);

    if (!filterInbox) {
      this.logger.warn('inbox not found');
      return null;
    }

    const conversation = await this.getOpenConversationByContact(instance, filterInbox, contact);

    if (!conversation) {
      this.logger.warn('conversation not found');
      return;
    }

    // form-data buffers a stream source up to maxDataSize (2 MB by default) and then errors with
    // "DelayedStream#maxDataSize of 2097152 bytes exceeded": every inbound photo, video or PDF over 2 MB failed and
    // was retried forever. Chatwoot enforces its own attachment limit, so no cap here.
    const data = new FormData({ maxDataSize: Infinity });

    if (content) {
      data.append('content', content);
    }

    data.append('message_type', messageType);

    if (fileStream && fileName) {
      data.append('attachments[]', fileStream, { filename: fileName });
    }

    const config = {
      method: 'post',
      maxBodyLength: Infinity,
      url: `${provider.url}/api/v1/accounts/${provider.accountId}/conversations/${conversation.id}/messages`,
      headers: {
        'api-access-token': provider.token,
        ...data.getHeaders(),
      },
      data: data,
    };

    try {
      const { data } = await axios.request(config);

      return data;
    } catch (error) {
      this.logger.error(error);
    }
  }

  // The WhatsApp media type sendAttachment uses for a Chatwoot attachment URL;
  // album planning counts photos/videos with the same decision.
  private async chatwootAttachmentSendType(media: any, signal?: AbortSignal) {
    // Only the content type is needed here; the send downloads the file once.
    // HEAD first, then a one-byte range read for servers that refuse HEAD.
    const metadata = await resolveChatwootAttachmentMetadata(media, async () => {
      const prefetched = typeof media === 'string' ? await outboundMediaPrefetch.peek(media) : null;
      if (prefetched?.contentType) return prefetched.contentType;
      try {
        const head = await axios.head(media, { signal: signal, timeout: 15_000 });
        if (head.headers['content-type']) return head.headers['content-type'];
      } catch (error) {
        if (signal?.aborted) throw error;
      }
      const response = await axios.get(media, {
        responseType: 'arraybuffer',
        headers: { Range: 'bytes=0-0' },
        signal: signal,
        timeout: 30_000,
      });
      return response.headers['content-type'];
    });
    const fileName = metadata.fileName || 'document';
    const mimeType = metadata.mimetype || '';

    const parsedMedia = path.parse(fileName);

    let type = 'document';

    switch (mimeType.split('/')[0]) {
      case 'image':
        type = 'image';
        break;
      case 'video':
        type = 'video';
        break;
      case 'audio':
        type = 'audio';
        break;
      default:
        type = 'document';
        break;
    }
    const documentExtensions = ['.gif', '.svg', '.tiff', '.tif', '.dxf', '.dwg'];
    if (type === 'image' && parsedMedia && documentExtensions.includes(parsedMedia?.ext)) {
      type = 'document';
    }
    return { type, fileName, mimeType };
  }

  public async sendAttachment(
    waInstance: any,
    number: string,
    media: any,
    caption?: string,
    options?: Options,
    provenance?: OutboundMessageProvenance,
  ) {
    try {
      const { type, fileName, mimeType } = await this.chatwootAttachmentSendType(media, options?.signal);

      if (type === 'audio') {
        const data: SendAudioDto = {
          number: number,
          audio: media,
          // The durable queue (transport fence present) sends without an
          // artificial typing wait; legacy paths keep their delay.
          delay: options?.beforeTransport ? undefined : Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
          quoted: options?.quoted,
          mentioned: options?.mentioned,
          messageId: options?.messageId,
          beforeTransport: options?.beforeTransport,
          afterTransport: options?.afterTransport,
          signal: options?.signal,
        };

        sendTelemetry('/message/sendWhatsAppAudio');

        const messageSent = await waInstance?.audioWhatsapp(data, null, true, provenance);

        return messageSent;
      }

      const data: SendMediaDto = {
        number: number,
        mediatype: type as any,
        fileName: fileName,
        mimetype: mimeType || undefined,
        media: media,
        delay: options?.beforeTransport ? undefined : 1200,
        quoted: options?.quoted,
        mentioned: options?.mentioned,
        messageId: options?.messageId,
        beforeTransport: options?.beforeTransport,
        afterTransport: options?.afterTransport,
        signal: options?.signal,
        // Only photos and videos can join a WhatsApp album; anything else stays a separate message.
        ...(options?.albumParentKey && (type === 'image' || type === 'video')
          ? { albumParentKey: options.albumParentKey }
          : {}),
      };

      sendTelemetry('/message/sendMedia');

      if (caption) {
        data.caption = caption;
      }

      const messageSent = await waInstance?.mediaMessage(data, null, true, provenance);

      return messageSent;
    } catch (error) {
      if (options?.signal?.aborted) {
        const aborted = new Error('Outbound operation aborted during attachment preparation');
        aborted.name = 'OutboundOperationAborted';
        throw aborted;
      }
      this.logger.error(
        JSON.stringify({ event: 'chatwoot_attachment_send_error', errorClass: error?.name || 'Error' }),
      );
      throw error; // Re-throw para que o erro seja tratado pelo caller
    }
  }

  private normalizeChatwootBaseUrl(url: string) {
    return url.replace(/\/+$/, '');
  }

  // Chatwoot deletes fail-closed (since 2026-09-18): it asks EVO first with a
  // native_delete_probe and marks the message deleted only after EVO answers
  // "deleted", so the current message is normally not deleted yet, and an
  // agent edit may have changed its content since the send. The deletion read
  // therefore accepts either deleted state and any content, while provider,
  // origin, route, destination and contact still have to match.
  private currentDeletionContext(operation: StoredChatwootOutboundOperation, signal: AbortSignal) {
    return this.currentOutboundContext(operation, signal, false, false, true);
  }

  private outboundBindingMismatch() {
    const error = new Error('Chatwoot outbound origin or route binding changed');
    error.name = 'OutboundBindingMismatch';
    return error;
  }

  private outboundMessageDeleted() {
    const error = new Error('Chatwoot outbound message was authoritatively deleted');
    error.name = 'OutboundMessageDeleted';
    return error;
  }

  private async outboundInstance(operation: StoredChatwootOutboundOperation): Promise<InstanceDto | null> {
    const stored = await this.prismaRepository.instance.findUnique({
      where: { id: operation.instanceId },
      select: { id: true, name: true, ownerJid: true, number: true },
    });
    return stored
      ? {
          instanceId: stored.id,
          instanceName: stored.name,
          ownerJid: stored.ownerJid,
          number: stored.number,
        }
      : null;
  }

  private async awaitCancelable<T>(request: Promise<T> & { cancel?: () => void }, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      request.cancel?.();
      const error = new Error('Outbound operation aborted');
      error.name = 'OutboundOperationAborted';
      throw error;
    }
    const cancel = () => request.cancel?.();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      let result: T;
      try {
        result = await request;
      } catch (error) {
        if (!signal.aborted) throw error;
        const aborted = new Error('Outbound operation aborted');
        aborted.name = 'OutboundOperationAborted';
        throw aborted;
      }
      if (signal.aborted) {
        const error = new Error('Outbound operation aborted');
        error.name = 'OutboundOperationAborted';
        throw error;
      }
      return result;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  private async currentOutboundContext(
    operation: StoredChatwootOutboundOperation,
    signal: AbortSignal,
    expectedDeleted = false,
    allowAuthoritativeDeletion = false,
    forDeletion = false,
  ) {
    const [instance, provider] = await Promise.all([
      this.outboundInstance(operation),
      this.prismaRepository.chatwoot.findUnique({ where: { instanceId: operation.instanceId } }),
    ]);
    if (!instance) return null;
    const localWaInstance = this.waMonitor.waInstances[instance.instanceName];
    const waInstance = localWaInstance?.instanceId === operation.instanceId ? localWaInstance : null;
    if (
      !provider?.id ||
      provider.enabled !== true ||
      !provider.url ||
      !provider.token ||
      !provider.accountId ||
      !provider.nameInbox
    )
      return null;

    const origin = operation.payload.origin;
    const expectedRoute = this.buildEvoRouteBinding(instance, provider, origin.inboxId);
    if (origin.routeBinding.instance_name !== instance.instanceName) {
      return null;
    }

    const client = new ChatwootClient({ config: this.getClientCwConfig(provider) });
    const snapshotStartedAt = Date.now();
    const exactViaBus: any = await this.awaitCancelable(
      (this.chatwootApiViaBus?.(
        provider,
        'GET',
        `/api/v1/accounts/${origin.accountId}/inboxes/${origin.inboxId}/conversations/${origin.conversationId}/messages/${origin.messageId}`,
      ) ?? Promise.resolve(undefined)) as any,
      signal,
    );
    const exactMessageResponse = exactViaBus?.handled
      ? exactViaBus.data
      : await this.awaitCancelable(
          getExactChatwootMessage(
            this.getClientCwConfig(provider),
            origin.accountId,
            origin.inboxId,
            origin.conversationId,
            origin.messageId,
          ) as any,
          signal,
        );
    const currentMessage = unwrapChatwootPayload(exactMessageResponse);
    // Only a destination mismatch needs the compatibility read. The prior
    // Chatwoot image fingerprints raw opaque labels; the fresh conversation
    // verifies the current phone before an EVO-first production cutover sends.
    const legacyDestinationCandidate =
      typeof currentMessage?.destination === 'string' &&
      currentMessage.destination.length > 0 &&
      currentMessage.destination !== operation.payload.chatId;
    const currentConversation = legacyDestinationCandidate
      ? unwrapChatwootPayload(
          await this.awaitCancelable(
            client.conversations.get({ accountId: origin.accountId, conversationId: origin.conversationId }) as any,
            signal,
          ),
        )
      : null;
    const snapshot = {
      operation,
      provider,
      currentInbox: null,
      conversation: null,
      currentMessage,
      currentConversation,
      expectedRoute,
      currentRoute: currentMessage?.route?.binding,
    };
    const exact = validatesCurrentChatwootOutboundSnapshot({ ...snapshot, expectedDeleted, forDeletion });
    const authoritativelyDeleted =
      !expectedDeleted &&
      allowAuthoritativeDeletion &&
      !exact &&
      validatesCurrentChatwootOutboundSnapshot({ ...snapshot, expectedDeleted: true });
    if (!exact && !authoritativelyDeleted) return null;

    return {
      instance,
      waInstance,
      provider,
      client,
      currentMessage,
      authoritativelyDeleted,
      snapshotStartedAt,
      fenceBinding: this.outboundFenceBinding(instance, provider, origin.inboxId, waInstance),
      providerContext: {
        snapshot_version: Number(currentMessage.outbound_snapshot.version),
        snapshot_fingerprint: String(currentMessage.outbound_snapshot.fingerprint),
        binding: currentMessage.route.binding,
      },
    };
  }

  private rememberBusFreshDelivery(deliveryId: string) {
    const now = Date.now();
    if (this.busFreshDeliveries.size > 1000) {
      for (const [id, at] of this.busFreshDeliveries)
        if (now - at > BUS_FRESH_SEND_MAX_AGE_MS) this.busFreshDeliveries.delete(id);
    }
    this.busFreshDeliveries.set(deliveryId, now);
  }

  /**
   * A first attempt of a send that arrived over the bus seconds ago skips the
   * exact Chatwoot message read. The bus authenticates the publisher (NKey),
   * and a delete issued before the send cancels the queued operation, so the
   * read only matters once a send has waited or failed: retries, deferrals and
   * anything older than BUS_FRESH_SEND_MAX_AGE_MS still re-read Chatwoot.
   */
  private async freshBusOutboundContext(operation: StoredChatwootOutboundOperation) {
    const deliveryId = operation.webhookDeliveryId;
    const receivedAt = deliveryId ? this.busFreshDeliveries.get(deliveryId) : undefined;
    if (receivedAt === undefined) return null;
    this.busFreshDeliveries.delete(deliveryId!);
    if (
      operation.preparationAttempts !== 0 ||
      operation.sendAttempts !== 0 ||
      operation.transportOutcomeUnresolved ||
      Date.now() - receivedAt > BUS_FRESH_SEND_MAX_AGE_MS
    )
      return null;
    const origin = operation.payload.origin;
    if (!/^[a-f0-9]{64}$/.test(String(origin.snapshotFingerprint || ''))) return null;
    const [instance, provider] = await Promise.all([
      this.outboundInstance(operation),
      this.prismaRepository.chatwoot.findUnique({ where: { instanceId: operation.instanceId } }),
    ]);
    if (!instance || !provider?.id || !provider.url || !provider.token || !provider.accountId || !provider.nameInbox)
      return null;
    if (origin.routeBinding.instance_name !== instance.instanceName) return null;
    const expectedRoute = this.buildEvoRouteBinding(instance, provider, origin.inboxId);
    if (!validatesLocalChatwootOutboundBinding({ operation, provider, expectedRoute })) return null;
    const localWaInstance = this.waMonitor.waInstances[instance.instanceName];
    const waInstance = localWaInstance?.instanceId === operation.instanceId ? localWaInstance : null;
    this.busObserve('chatwoot_bus_outbound_fresh_send', {
      instanceId: operation.instanceId,
      deliveryId,
      ageMs: Date.now() - receivedAt,
    });
    return {
      instance,
      waInstance,
      provider,
      client: new ChatwootClient({ config: this.getClientCwConfig(provider) }),
      currentMessage: null,
      authoritativelyDeleted: false,
      snapshotStartedAt: Date.now(),
      fenceBinding: this.outboundFenceBinding(instance, provider, origin.inboxId, waInstance),
      providerContext: {
        snapshot_version: 1,
        snapshot_fingerprint: String(origin.snapshotFingerprint),
        binding: origin.routeBinding,
      },
    };
  }

  private async prepareQueuedOutbound(operation: StoredChatwootOutboundOperation, signal: AbortSignal) {
    const context =
      (await this.freshBusOutboundContext(operation)) ??
      (await this.currentOutboundContext(operation, signal, false, true));
    if (!context) return { validation: 'mismatch' as const };
    return {
      validation: context.authoritativelyDeleted ? ('deleted' as const) : ('valid' as const),
      context,
    };
  }

  private outboundFenceBinding(
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxId: number,
    waInstance: unknown,
  ): ChatwootOutboundFenceBinding {
    const updatedAt = (provider as any).updatedAt;
    return {
      instanceId: instance.instanceId,
      instanceName: instance.instanceName,
      ownerJid: instance.ownerJid ?? null,
      number: instance.number ?? null,
      providerId: provider.id,
      providerUpdatedAt: updatedAt instanceof Date ? updatedAt.getTime() : null,
      providerEnabled: provider.enabled === true,
      providerUrl: provider.url,
      providerToken: provider.token,
      providerAccountId: provider.accountId,
      providerNameInbox: provider.nameInbox,
      route: this.buildEvoRouteBinding(instance, provider, inboxId),
      waInstance,
    };
  }

  /**
   * Reuses this claim's preparation snapshot at the transport fence when it is
   * fresh and the local binding it was validated against is unchanged; the
   * instance and provider rows are re-read (two indexed lookups) instead of a
   * second exact Chatwoot message read. Returns null to require the fresh read.
   */
  private async reusablePreparedOutboundContext(operation: StoredChatwootOutboundOperation, preparedContext: unknown) {
    const prepared = preparedContext as Awaited<ReturnType<ChatwootService['currentOutboundContext']>>;
    const maxAgeMs = this.outboundFenceSnapshotMaxAgeMs;
    if (!prepared?.fenceBinding || maxAgeMs <= 0 || Date.now() - prepared.snapshotStartedAt > maxAgeMs) return null;
    const [instance, provider] = await Promise.all([
      this.outboundInstance(operation),
      this.prismaRepository.chatwoot.findUnique({ where: { instanceId: operation.instanceId } }),
    ]);
    if (!instance || !provider?.id) return null;
    const localWaInstance = this.waMonitor.waInstances[instance.instanceName];
    const waInstance = localWaInstance?.instanceId === operation.instanceId ? localWaInstance : null;
    const current = this.outboundFenceBinding(instance, provider, operation.payload.origin.inboxId, waInstance);
    return canReusePreparedOutboundSnapshot({ prepared, current, now: Date.now(), maxAgeMs }) ? prepared : null;
  }

  private async revalidateQueuedOutboundTransport(
    operation: StoredChatwootOutboundOperation,
    signal: AbortSignal,
    preparedContext?: unknown,
  ) {
    const reused = await this.reusablePreparedOutboundContext(operation, preparedContext);
    const context = reused ?? (await this.currentOutboundContext(operation, signal, false, true));
    if (!context) return { validation: 'mismatch' as const };
    if (!context.waInstance || context.waInstance.connectionStatus?.state !== 'open') {
      throw Object.assign(new Error('WhatsApp socket is not ready'), { name: 'WhatsappNotReady' });
    }
    return {
      validation: context.authoritativelyDeleted ? ('deleted' as const) : ('valid' as const),
      providerContext: context.providerContext,
      snapshotReused: reused !== null,
    };
  }

  private async validateOutboundBinding(
    operation: StoredChatwootOutboundOperation,
    phase: ChatwootOutboundPhase,
    signal: AbortSignal,
  ): Promise<'valid' | 'deleted' | 'mismatch'> {
    void phase;
    const context = await this.currentOutboundContext(operation, signal, false, true);
    if (!context) return 'mismatch';
    return context.authoritativelyDeleted ? 'deleted' : 'valid';
  }

  private async isOutboundReady(
    _operation: StoredChatwootOutboundOperation,
    preparedContext: unknown,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted)
      throw Object.assign(new Error('Outbound operation aborted'), { name: 'OutboundOperationAborted' });
    const context = preparedContext as Awaited<ReturnType<ChatwootService['currentOutboundContext']>>;
    if (context?.authoritativelyDeleted) throw this.outboundMessageDeleted();
    return context?.waInstance?.connectionStatus?.state === 'open';
  }

  private async albumOperations(operation: StoredChatwootOutboundOperation) {
    return (
      await this.outboundStore.retainedOperations(operation.instanceId, operation.payload.origin.messageId)
    ).filter((candidate) => candidate.messageSetHash === operation.messageSetHash);
  }

  private async outboundAlbumCounts(operation: StoredChatwootOutboundOperation, signal: AbortSignal) {
    const members = (await this.albumOperations(operation)).filter(
      (candidate) =>
        candidate.payload.albumParentWhatsappMessageId === operation.plannedWhatsappMessageId &&
        candidate.payload.attachmentUrl,
    );
    const counts = { expectedImageCount: 0, expectedVideoCount: 0 };
    for (const member of members) {
      const { type } = await this.chatwootAttachmentSendType(member.payload.attachmentUrl, signal);
      if (type === 'image') counts.expectedImageCount += 1;
      if (type === 'video') counts.expectedVideoCount += 1;
    }
    return counts;
  }

  // The lane sends parts in order, so the header is settled before its media.
  private async outboundAlbumHeaderSent(operation: StoredChatwootOutboundOperation): Promise<boolean> {
    const parentId = operation.payload.albumParentWhatsappMessageId;
    if (!parentId) return false;
    const header = (await this.albumOperations(operation)).find(
      (candidate) => candidate.payload.album && candidate.plannedWhatsappMessageId === parentId,
    );
    return Boolean(
      header && header.whatsappMessageId === parentId && ['callback_pending', 'completed'].includes(header.state),
    );
  }

  private async sendQueuedOutbound(
    operation: StoredChatwootOutboundOperation,
    preparedContext: unknown,
    onTransportStart: () => Promise<void>,
    signal: AbortSignal,
    onTransportComplete?: (sent: { whatsappMessageId: string; result: unknown }) => Promise<void>,
  ): Promise<{ whatsappMessageId: string; result: unknown }> {
    const context = preparedContext as Awaited<ReturnType<ChatwootService['currentOutboundContext']>>;
    if (!context) throw this.outboundBindingMismatch();
    if (context.authoritativelyDeleted) throw this.outboundMessageDeleted();
    const { instance, waInstance } = context;
    if (
      !waInstance ||
      waInstance.instanceId !== operation.instanceId ||
      waInstance.connectionStatus?.state !== 'open'
    ) {
      throw Object.assign(new Error('WhatsApp socket is not ready'), { name: 'WhatsappNotReady' });
    }

    const payload = operation.payload;
    const quoted = await this.getQuotedMessage(
      {
        content_attributes: {
          in_reply_to: payload.quotedChatwootMessageId,
          in_reply_to_external_id: payload.quotedWhatsappMessageId,
          quote_text: payload.quoteText,
        },
      },
      instance,
      { operationId: operation.id, chatwootMessageId: operation.chatwootMessageId, partIndex: operation.partIndex },
    );
    const provenance: OutboundMessageProvenance = {
      version: 1,
      origin: 'chatwoot',
      requestId: operation.operationKey,
      chatwootMessageId: payload.origin.messageId,
      chatwootInboxId: payload.origin.inboxId,
      chatwootConversationId: payload.origin.conversationId,
    };
    // Commit the exact WAID as soon as WhatsApp accepted the relay, before
    // local history, media storage and webhooks; that releases the chat lane.
    const afterTransport = onTransportComplete
      ? async (receipt: any) => {
          const whatsappMessageId = receipt?.key?.id;
          if (whatsappMessageId !== operation.plannedWhatsappMessageId) return;
          await onTransportComplete({
            whatsappMessageId,
            result: {
              key: receipt.key,
              messageTimestamp: Long.isLong(receipt?.messageTimestamp)
                ? receipt.messageTimestamp.toNumber()
                : receipt?.messageTimestamp,
            },
          });
        }
      : undefined;

    let messageSent: any;
    if (payload.nativeForward) {
      const stored = await this.resolveStoredForwardMessage(
        instance,
        payload.nativeForward.sourceChatwootMessageId,
        payload.nativeForward.sourceWhatsappMessageId
          ? `WAID:${payload.nativeForward.sourceWhatsappMessageId}`
          : undefined,
      );
      const key = stored?.key as WAMessageKey | undefined;
      const message = stored?.message as WAMessageContent | undefined;
      if (!key?.id || !message || !waInstance.nativeForwardMessage) {
        const error = new Error('Native WhatsApp forward source is unavailable');
        error.name = 'NativeForwardSourceMissing';
        throw error;
      }
      messageSent = await waInstance.nativeForwardMessage(
        payload.chatId,
        { key, message },
        {
          messageId: operation.plannedWhatsappMessageId,
          beforeTransport: onTransportStart,
          signal,
        },
      );
    } else if (payload.album) {
      if (typeof waInstance.albumContainerMessage !== 'function') {
        throw Object.assign(new Error('WhatsApp albums are not supported by this channel'), {
          name: 'AlbumUnsupported',
        });
      }
      // Count with the sender's own media-type decision (served content type,
      // gif/svg/... as documents), so the header matches what really follows.
      const counts = await this.outboundAlbumCounts(operation, signal);
      if (counts.expectedImageCount + counts.expectedVideoCount < MIN_CHATWOOT_OUTBOUND_ALBUM_ITEMS) {
        throw Object.assign(new Error('Fewer than two album photos/videos to send'), {
          name: CHATWOOT_OUTBOUND_ALBUM_NOT_NEEDED,
        });
      }
      sendTelemetry('/message/sendAlbum');
      messageSent = await waInstance.albumContainerMessage(
        {
          number: payload.chatId,
          expectedImageCount: counts.expectedImageCount,
          expectedVideoCount: counts.expectedVideoCount,
          messageId: operation.plannedWhatsappMessageId,
          beforeTransport: onTransportStart,
          afterTransport,
          signal,
        },
        true,
        provenance,
      );
    } else if (payload.attachmentUrl) {
      messageSent = await this.sendAttachment(
        waInstance,
        payload.chatId,
        payload.attachmentUrl,
        payload.text,
        {
          quoted,
          mentioned: payload.mentioned,
          messageId: operation.plannedWhatsappMessageId,
          beforeTransport: onTransportStart,
          afterTransport,
          signal,
          // Join the album only when its header was really sent; otherwise this
          // goes out as a plain single photo instead of an orphaned album item.
          ...((await this.outboundAlbumHeaderSent(operation))
            ? { albumParentKey: { fromMe: true, id: payload.albumParentWhatsappMessageId } }
            : {}),
        },
        provenance,
      );
    } else if (payload.sharedContact && typeof waInstance.contactCardMessage === 'function') {
      sendTelemetry('/message/sendContact');
      messageSent = await waInstance.contactCardMessage(
        {
          number: payload.chatId,
          name: payload.sharedContact.name,
          phones: payload.sharedContact.phones,
          quoted,
          messageId: operation.plannedWhatsappMessageId,
          beforeTransport: onTransportStart,
          afterTransport,
          signal,
        },
        true,
        provenance,
      );
    } else {
      sendTelemetry('/message/sendText');
      messageSent = await waInstance.textMessage(
        {
          number: payload.chatId,
          text: payload.text,
          quoted,
          messageId: operation.plannedWhatsappMessageId,
          beforeTransport: onTransportStart,
          afterTransport,
          signal,
          mentioned: payload.mentioned,
          linkPreview: payload.linkPreview,
        },
        true,
        provenance,
      );
    }

    const whatsappMessageId = messageSent?.key?.id;
    if (typeof whatsappMessageId !== 'string' || whatsappMessageId.length === 0) {
      throw new Error('MissingWhatsappMessageId');
    }
    if (whatsappMessageId !== operation.plannedWhatsappMessageId) {
      throw new Error('UnexpectedWhatsappMessageId');
    }
    return {
      whatsappMessageId,
      result: {
        key: messageSent.key,
        messageTimestamp: Long.isLong(messageSent?.messageTimestamp)
          ? messageSent.messageTimestamp.toNumber()
          : messageSent?.messageTimestamp,
        ...(payload.nativeForward ? { nativeForwardMessage: waInstance.prepareMessage(messageSent) } : {}),
      },
    };
  }

  private async confirmQueuedOutbound(
    operation: StoredChatwootOutboundOperation,
    callbackParts: ChatwootProviderDeliveryPart[],
    signal: AbortSignal,
  ) {
    const { origin } = operation.payload;
    const instance = await this.outboundInstance(operation);
    const provider = await this.prismaRepository.chatwoot.findUnique({ where: { instanceId: operation.instanceId } });
    if (!instance || !this.providerMatchesFrozenOutboundOrigin(provider, origin)) {
      throw this.outboundBindingMismatch();
    }
    if (operation.payload.nativeForward) {
      const messageRaw = (operation.result as any)?.nativeForwardMessage;
      if (!messageRaw?.key?.id) throw new Error('NativeForwardPersistencePayloadMissing');
      await persistNativeForwardMessage({
        repository: this.prismaRepository,
        instanceId: operation.instanceId,
        messageRaw,
      });
    }
    const expectedRoute = this.buildEvoRouteBinding(instance, provider, origin.inboxId);
    if (!chatwootEvoRouteBindingsEqual(expectedRoute, origin.routeBinding)) throw this.outboundBindingMismatch();
    let providerContext = operation.callbackContext as ChatwootProviderContext | undefined;
    if (!this.validCallbackProviderContext(providerContext, origin.routeBinding)) {
      const legacyContext = await this.currentOutboundContext(operation, signal, false, true);
      if (!legacyContext) throw this.outboundBindingMismatch();
      if (legacyContext.authoritativelyDeleted) throw this.outboundMessageDeleted();
      providerContext = legacyContext.providerContext as ChatwootProviderContext;
    }
    for (const callbackPart of callbackParts) {
      const update = buildChatwootDeliverySuccessUpdate(
        origin.accountId,
        origin.conversationId,
        origin.messageId,
        callbackPart.sourceId,
        callbackPart,
        providerContext,
      );
      let response: any;
      try {
        response = await this.updateQueuedOutboundMessage(provider, update, signal);
      } catch (error) {
        this.throwConditionalCallbackOutcome(error);
      }
      if (!isChatwootProviderDeliveryAcknowledged(response, origin.messageId, callbackPart, callbackParts)) {
        const error = new Error('Chatwoot provider-delivery callback was not acknowledged');
        error.name = 'ChatwootProviderDeliveryCallbackNotAcknowledged';
        throw error;
      }
    }
    // Canonical local mapping requires the complete acknowledged multipart set.
    // Finish the idempotent callback sequence before taking any mapping lock;
    // a retry may start with a non-primary legacy source and a partial receipt.
    // The callback now starts right after the relay, so the transport worker
    // may still be writing the local history row: wait for it briefly instead
    // of failing into a five-second callback retry.
    for (const callbackPart of callbackParts) {
      let persisted = 0;
      for (const waitMs of LOCAL_BINDING_ROW_WAITS_MS) {
        if (waitMs > 0) await this.sleepCancelable(waitMs, signal);
        persisted = await this.persistLocalChatwootMessageBinding(
          callbackPart.sourceId,
          {
            messageId: origin.messageId,
            inboxId: origin.inboxId,
            conversationId: origin.conversationId,
            contactInboxSourceId: origin.contactInboxSourceId,
          },
          instance,
          callbackParts,
        );
        if (persisted === 1) break;
      }
      if (persisted !== 1) throw new Error('LocalWhatsappMessageNotAcknowledged');
    }
    // Task 28: warn in Chatwoot if WhatsApp never acknowledges this send.
    for (const callbackPart of callbackParts) {
      this.watchProviderAck(instance, callbackPart.sourceId, {
        conversationId: origin.conversationId,
        messageId: origin.messageId,
      });
    }
  }

  private sleepCancelable(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted)
        return reject(Object.assign(new Error('Outbound operation aborted'), { name: 'OutboundOperationAborted' }));
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('Outbound operation aborted'), { name: 'OutboundOperationAborted' }));
        },
        { once: true },
      );
    });
  }

  private providerMatchesFrozenOutboundOrigin(provider: any, origin: ChatwootOutboundOrigin): boolean {
    const accountId = Number(provider?.accountId);
    return Boolean(
      provider?.enabled === true &&
        provider?.id === origin.providerId &&
        typeof provider?.url === 'string' &&
        typeof provider?.token === 'string' &&
        provider.token.length > 0 &&
        Number.isSafeInteger(accountId) &&
        accountId === origin.accountId &&
        this.normalizeChatwootBaseUrl(provider.url) === this.normalizeChatwootBaseUrl(origin.baseUrl) &&
        provider?.nameInbox === origin.inboxName,
    );
  }

  // Chatwoot API calls on the outbound hot path (status PATCH, pre-send
  // read) with CHATWOOT_BUS_API_RPC: Chatwoot runs the same route in-process
  // behind its NATS service (no Puma, proxy or TLS). A missing responder keeps
  // the HTTP request; an error reply is thrown with the HTTP status and body.
  private async chatwootApiViaBus(
    provider: any,
    method: 'GET' | 'PATCH',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ handled: boolean; data?: unknown }> {
    if (!process.env.CHATWOOT_BUS_URL || process.env.CHATWOOT_BUS_API_RPC !== 'true') return { handled: false };
    const reply = await ChatwootService.busClient(this.busObserve).request(
      'rpc.cw.api',
      {
        method,
        path,
        headers: {
          api_access_token: provider.token,
          'X-Chatwoot-Native-Bridge-Token': this.configService.get<Chatwoot>('CHATWOOT').NATIVE_BRIDGE_TOKEN,
        },
        ...(body ? { body } : {}),
      },
      20_000,
    );
    if (!reply) return { handled: false };
    if (reply.status >= 400)
      throw Object.assign(new Error(`Chatwoot ${method} ${reply.status}`), { status: reply.status, body: reply.data });
    return { handled: true, data: reply.data };
  }

  // Marks a Chatwoot message failed when its outbound event can never be sent.
  // The conversation id comes from the event or, when the event lacks it, from
  // the Chatwoot database (read-only). Resolves whether Chatwoot acknowledged it.
  private async failInvalidBusOutbound(
    instance: { id: string; name: string },
    provider: any,
    payload: any,
  ): Promise<boolean> {
    const messageId = Number(payload?.id);
    const accountId = Number(payload?.account?.id ?? provider?.accountId);
    if (!Number.isSafeInteger(messageId) || messageId <= 0 || !Number.isSafeInteger(accountId) || accountId <= 0)
      return false;
    let conversationId = Number(payload?.conversation?.id);
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      if (!this.pgClient || !this.isImportHistoryAvailable()) return false;
      const { rows } = await this.pgClient.query(
        `SELECT c.display_id FROM messages m JOIN conversations c ON c.id = m.conversation_id AND c.account_id = m.account_id
         WHERE m.id = $1 AND m.account_id = $2 LIMIT 1`,
        [messageId, accountId],
      );
      conversationId = Number(rows[0]?.display_id);
      if (!Number.isSafeInteger(conversationId) || conversationId <= 0) return false;
    }
    const failure = buildChatwootDeliveryFailureUpdate(accountId, conversationId, messageId, BUS_OUTBOUND_INVALID);
    const viaBus: any = await this.patchChatwootMessageViaBus(provider, failure);
    const response: any = viaBus?.handled
      ? viaBus.data
      : await updateChatwootMessageJson(
          this.getClientCwConfig(provider),
          failure.accountId,
          failure.conversationId,
          failure.messageId,
          failure.data,
        );
    return isChatwootDeliveryFailureAcknowledged(response, messageId);
  }

  private patchChatwootMessageViaBus(
    provider: any,
    update: { accountId: number; conversationId: number; messageId: number; data: Record<string, unknown> },
  ) {
    return this.chatwootApiViaBus(
      provider,
      'PATCH',
      `/api/v1/accounts/${update.accountId}/conversations/${update.conversationId}/messages/${update.messageId}`,
      update.data,
    );
  }

  private async updateQueuedOutboundMessage(
    provider: any,
    update: ReturnType<typeof buildChatwootDeliverySuccessUpdate>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const viaBus = await this.awaitCancelable(
      (this.patchChatwootMessageViaBus?.(provider, update) ?? Promise.resolve(undefined)) as any,
      signal,
    );
    if ((viaBus as any)?.handled) return (viaBus as any).data;
    return this.awaitCancelable(
      updateChatwootMessageJson(
        this.getClientCwConfig(provider),
        update.accountId,
        update.conversationId,
        update.messageId,
        update.data,
      ) as any,
      signal,
    );
  }

  private validCallbackProviderContext(
    context: ChatwootProviderContext | undefined,
    binding: ChatwootEvoRouteBinding,
  ): context is ChatwootProviderContext {
    return Boolean(
      context?.snapshot_version === 1 &&
        /^[a-f0-9]{64}$/.test(context.snapshot_fingerprint) &&
        chatwootEvoRouteBindingsEqual(context.binding as ChatwootEvoRouteBinding, binding),
    );
  }

  private throwConditionalCallbackOutcome(error: unknown): never {
    const candidate = error as any;
    const status = Number(candidate?.status ?? candidate?.statusCode ?? candidate?.response?.status);
    const code = candidate?.body?.error ?? candidate?.response?.data?.error;
    if (status === 409 && code === 'provider_message_deleted') throw this.outboundMessageDeleted();
    if (status === 409 && (code === 'provider_binding_changed' || code === 'outbound_snapshot_mismatch')) {
      throw this.outboundBindingMismatch();
    }
    throw error;
  }

  private async failQueuedOutbound(operation: StoredChatwootOutboundOperation, signal: AbortSignal) {
    const context = await this.currentOutboundContext(operation, signal, false, true);
    if (!context) throw this.outboundBindingMismatch();
    if (context.authoritativelyDeleted) throw this.outboundMessageDeleted();
    const { origin } = operation.payload;
    const failure = buildChatwootDeliveryFailureUpdate(
      origin.accountId,
      origin.conversationId,
      origin.messageId,
      outboundFailureClass(operation),
    );
    const viaBus: any = await this.awaitCancelable(
      (this.patchChatwootMessageViaBus?.(context.provider, failure) ?? Promise.resolve(undefined)) as any,
      signal,
    );
    const response: any = viaBus?.handled
      ? viaBus.data
      : await this.awaitCancelable(context.client.messages.update(failure as any) as any, signal);
    if (!isChatwootDeliveryFailureAcknowledged(response, origin.messageId)) {
      throw new Error('ChatwootFailureCallbackNotAcknowledged');
    }
  }

  private outboundRemoteJidMatches(chatId: string, remoteJid: string): boolean {
    return remoteJid === chatId || remoteJid.split('@')[0] === chatId.split('@')[0];
  }

  private async deleteQueuedOutbound(
    operation: StoredChatwootOutboundOperation,
    signal: AbortSignal,
  ): Promise<'deleted' | 'waiting'> {
    const context = await this.currentDeletionContext(operation, signal);
    if (!context) throw this.outboundBindingMismatch();
    const sourceId = operation.whatsappMessageId || (await this.outboundStore.findSentMessageId(operation));
    if (!sourceId) return operation.sendAttempts === 0 ? 'deleted' : 'waiting';

    const message = await this.prismaRepository.message.findFirst({
      where: {
        instanceId: operation.instanceId,
        key: { path: ['id'], equals: sourceId },
      },
    });
    const key = message?.key as WAMessageKey | undefined;
    if (
      !message ||
      !key?.id ||
      !key.remoteJid ||
      !this.outboundRemoteJidMatches(operation.payload.chatId, key.remoteJid)
    ) {
      return 'waiting';
    }
    if (!validatesLocalChatwootDeletionBinding(message, operation)) throw this.outboundBindingMismatch();
    if (signal.aborted) {
      const error = new Error('Outbound operation aborted before deletion transport');
      error.name = 'OutboundOperationAborted';
      throw error;
    }
    await context.waInstance.client.sendMessage(key.remoteJid, { delete: key });
    return 'deleted';
  }

  // Only a loaded non-Baileys channel opts out, so the frozen part set of a
  // Baileys instance never depends on whether it was loaded at admission.
  private outboundAlbumsSupported(instance: InstanceDto): boolean {
    // Off by default: with the flag off the plan (and every planned id) is exactly the pre-album one.
    if (!this.configService.get<Chatwoot>('CHATWOOT').OUTBOUND_ALBUMS_ENABLED) return false;
    const waInstance = this.waMonitor?.waInstances?.[instance.instanceName];
    return !waInstance || typeof waInstance.albumContainerMessage === 'function';
  }

  private async enqueueChatwootOutbound(
    instance: InstanceDto,
    provider: ChatwootModel,
    routeBinding: ChatwootEvoRouteBinding,
    body: any,
    chatId: string,
    formattedText: string | null,
    admission: ChatwootOutboundWebhookHeaders,
    nativeForward?: {
      sourceChatwootMessageId: number;
      sourceWhatsappMessageId?: string;
    },
  ) {
    const contactIdentity = chatwootOutboundContactIdentity(body);
    const origin: ChatwootOutboundOrigin = {
      providerId: provider.id,
      baseUrl: this.normalizeChatwootBaseUrl(provider.url),
      accountId: Number(provider.accountId),
      inboxId: Number(body.inbox.id),
      conversationId: Number(body.conversation.id),
      messageId: Number(body.id),
      ...contactIdentity,
      inboxName: provider.nameInbox,
      snapshotFingerprint: String(body.outbound_snapshot?.fingerprint || ''),
      routeBinding,
    };
    const mentioned = extractWhatsappMentionJids(body);
    const parts = buildChatwootOutboundParts({
      instanceId: instance.instanceId,
      body,
      chatId,
      formattedText,
      origin,
      mentioned: mentioned.length ? mentioned : undefined,
      nativeForward,
      albums: this.outboundAlbumsSupported(instance),
    });
    const messageCreatedAt = chatwootWebhookMessageCreatedAt(body?.created_at, admission.receivedAt);
    const receivedAt = admission.receivedAt;
    const enqueueResult = await this.outboundStore.enqueue(
      instance.instanceId,
      Number(body.id),
      Number(body.inbox.id),
      Number(body.conversation.id),
      parts,
      {
        deliveryId: admission.deliveryId,
        receivedAt,
        messageCreatedAt,
        sendWithinMs: chatwootSendWithinMs(body?.send_within_seconds),
        maxBacklog: this.configService.get<Chatwoot>('CHATWOOT').OUTBOUND_MAX_BACKLOG,
        maxOldestAgeMs: this.configService.get<Chatwoot>('CHATWOOT').OUTBOUND_MAX_OLDEST_AGE_MS,
      },
    );
    this.logger.verbose(
      JSON.stringify({
        event: 'chatwoot_outbound_admitted',
        recovered: enqueueResult.recovered,
        operationCount: parts.length,
        admissionMs: Date.now() - receivedAt.getTime(),
        backlogDepth: enqueueResult.backlog?.depth ?? null,
        oldestAgeMs: enqueueResult.backlog?.oldestAt
          ? Math.max(0, Date.now() - enqueueResult.backlog.oldestAt.getTime())
          : null,
      }),
    );
    this.outboundQueue.wake();
    // Start attachment downloads now; they overlap the claim and validation.
    for (const part of parts) {
      const url = (part.payload as any)?.attachmentUrl;
      if (prefetchableChatwootUrl(url, provider.url)) outboundMediaPrefetch.start(url);
    }
    return { accepted: true, operationCount: parts.length, recovered: enqueueResult.recovered };
  }

  public async onSendMessageError(instance: InstanceDto, conversation: number, messageId?: number, error?: any) {
    this.logger.verbose(JSON.stringify({ event: 'chatwoot_send_error_handler', errorClass: error?.name || 'Error' }));

    const context = await this.clientCw(instance);

    if (!context) {
      return;
    }
    const { client, provider } = context;

    if (messageId) {
      try {
        await client.messages.update(
          buildChatwootDeliveryFailureUpdate(Number(provider.accountId), conversation, messageId) as any,
        );
      } catch (statusError) {
        this.logger.error(
          JSON.stringify({
            event: 'chatwoot_delivery_failure_callback_error',
            errorClass: statusError?.name || 'Error',
          }),
        );
      }
    }

    if (error && error?.status === 400 && error?.message[0]?.exists === false) {
      await client.messages.create({
        accountId: Number(provider.accountId),
        conversationId: conversation,
        data: {
          content: `${i18next.t('cw.message.numbernotinwhatsapp')}`,
          message_type: 'outgoing',
          private: true,
        },
      });

      return;
    }

    await client.messages.create({
      accountId: Number(provider.accountId),
      conversationId: conversation,
      data: {
        content: i18next.t('cw.message.notsent', {
          error: error ? `_${error.toString()}_` : '',
        }),
        message_type: 'outgoing',
        private: true,
      },
    });
  }

  public async receiveWebhook(
    instance: InstanceDto,
    body: any,
    authenticatedAdmission?: ChatwootOutboundWebhookHeaders,
  ) {
    // Answered before any outbound work: in-memory enqueue only.
    if (body?.event === 'contact_avatar_request')
      return this.receiveAvatarRequest(instance, body, authenticatedAdmission);
    // Synchronous provider actions for "Create group" (gated by CHATWOOT_GROUP_CREATE_INSTANCES).
    if (body?.event === 'group_create_request') return this.receiveGroupCreate(instance, body, authenticatedAdmission);
    if (body?.event === 'group_create_status') return this.receiveGroupStatus(instance, body, authenticatedAdmission);
    if (body?.event === CONTACT_REACHABILITY_EVENT)
      return this.receiveContactReachability(instance, body, authenticatedAdmission);
    let outboundEnqueueAttempted = false;
    try {
      const outboundConfig = this.configService.get<Chatwoot>('CHATWOOT');
      const candidateChatId = chatwootOutboundDestination(body?.conversation);
      const deliverableOutgoing = isDeliverableChatwootOutgoing(body, candidateChatId);
      // Fast-ack Chatwoot echoes that must not be re-sent to WhatsApp. Doing heavy
      // work here races Chatwoot's webhook read timeout and can falsely fail inbound.
      if (body?.event === 'message_created' && !deliverableOutgoing) {
        const isTemplate = body?.message_type === 'template' || body?.message_type === 3 || body?.message_type === '3';
        const alreadyBridged = typeof body?.source_id === 'string' && body.source_id.startsWith('WAID:');
        if ((!isChatwootOutgoingMessageType(body?.message_type) && !isTemplate) || alreadyBridged) {
          return { message: 'ignored' };
        }
      }
      const asyncDeliverable = outboundConfig.OUTBOUND_ASYNC_ENABLED && deliverableOutgoing;
      outboundEnqueueAttempted = asyncDeliverable;
      if (asyncDeliverable && !authenticatedAdmission) {
        throw Object.assign(new Error('Authenticated Chatwoot webhook admission is required'), {
          name: 'ChatwootWebhookAuthenticationError',
          status: 401,
        });
      }
      const authenticatedContext = asyncDeliverable
        ? await this.authenticatedClientCw(instance, authenticatedAdmission)
        : null;
      if (authenticatedContext) Object.assign(instance, authenticatedContext.instance);
      const context = authenticatedContext ?? (asyncDeliverable ? null : await this.clientCw(instance));

      if (!context) {
        if (asyncDeliverable) {
          outboundEnqueueAttempted = true;
          throw Object.assign(new Error('Chatwoot outbound local provider binding is unavailable'), {
            name: 'ChatwootOutboundLocalBindingUnavailable',
            status: 503,
          });
        }
        this.logger.warn('client not found');
        return null;
      }
      const { provider } = context;

      if (
        provider.reopenConversation === false &&
        body.event === 'conversation_status_changed' &&
        body.status === 'resolved' &&
        body.meta?.sender?.identifier
      ) {
        const keyToDelete = `${instance.instanceName}:createConversation-${body.meta.sender.identifier}`;
        this.cache.delete(keyToDelete);
      }

      if (isChatwootNativeMuteProbe(body)) {
        const waInstance = this.waMonitor.waInstances[instance.instanceName];
        if (!waInstance) {
          throw new BadRequestException('WhatsApp instance unavailable for native mute');
        }
        const chatId = resolveNativeChatProbeId(body, candidateChatId);
        if (!chatId || chatId === '123456') {
          throw new BadRequestException('Chat id missing for native mute');
        }
        await this.trySendNativeMute(waInstance, chatId, body);
        return { message: body.muted ? 'muted' : 'unmuted' };
      }

      if (isChatwootNativePinProbe(body)) {
        const waInstance = this.waMonitor.waInstances[instance.instanceName];
        if (!waInstance) {
          throw new BadRequestException('WhatsApp instance unavailable for native pin');
        }
        const chatId = resolveNativeChatProbeId(body, candidateChatId);
        if (!chatId || chatId === '123456') {
          throw new BadRequestException('Chat id missing for native pin');
        }
        await this.trySendNativePin(waInstance, chatId, body);
        return { message: body.pinned ? 'pinned' : 'unpinned' };
      }

      if (isChatwootNativeArchiveProbe(body)) {
        const waInstance = this.waMonitor.waInstances[instance.instanceName];
        if (!waInstance) {
          throw new BadRequestException('WhatsApp instance unavailable for native archive');
        }
        const chatId = resolveNativeChatProbeId(body, candidateChatId);
        if (!chatId || chatId === '123456') {
          throw new BadRequestException('Chat id missing for native archive');
        }
        await this.trySendNativeArchive(waInstance, chatId, body, instance);
        return { message: body.archived ? 'archived' : 'unarchived' };
      }

      if (
        !body?.conversation ||
        body.private ||
        (body.event === 'message_updated' &&
          !isChatwootMessageDeletion(body) &&
          !isChatwootMessageEdit(body) &&
          !isAgentReactionWebhook(body))
      ) {
        return { message: 'bot' };
      }

      const waInstance = this.waMonitor.waInstances[instance.instanceName];

      const exactAsyncStoredBinding =
        !asyncDeliverable ||
        (Boolean(authenticatedAdmission?.routeInstanceId) &&
          authenticatedAdmission?.routeInstanceId === provider.instanceId &&
          authenticatedAdmission?.routeProviderId === provider.id);
      if ((!waInstance && !asyncDeliverable) || !exactAsyncStoredBinding) {
        if (asyncDeliverable) {
          outboundEnqueueAttempted = true;
          throw Object.assign(new Error('Chatwoot outbound local socket binding is unavailable'), {
            name: 'ChatwootOutboundLocalBindingUnavailable',
            status: 503,
          });
        }
        if (
          !outboundConfig.OUTBOUND_ASYNC_ENABLED &&
          isDeliverableChatwootOutgoing(body, candidateChatId) &&
          body.conversation?.id
        ) {
          await this.onSendMessageError(instance, body.conversation.id, body.id, 'Instance not found');
        }
        return { message: 'bot' };
      }

      instance.instanceId = asyncDeliverable ? authenticatedAdmission.routeInstanceId : waInstance.instanceId;

      if (isAgentReactionWebhook(body)) {
        if (!waInstance) {
          throw new BadRequestException('WhatsApp instance unavailable for native reaction');
        }
        return this.sendWhatsappReactionFromChatwoot(instance, waInstance, body);
      }

      if (isChatwootMessageDeletion(body)) {
        const retained = await this.outboundStore.retainedOperations(instance.instanceId, Number(body.id));
        if (retained.length > 0) {
          const candidateDeletionChatId = chatwootOutboundDestination(body.conversation);
          const exactOrigin = retained.every(
            (operation) =>
              Number(body.account?.id) === operation.payload.origin.accountId &&
              Number(body.inbox?.id) === operation.payload.origin.inboxId &&
              Number(body.conversation?.id) === operation.payload.origin.conversationId &&
              Number(body.id) === operation.payload.origin.messageId &&
              candidateDeletionChatId === operation.payload.chatId,
          );
          if (!exactOrigin) throw this.outboundBindingMismatch();
          const deletionController = new AbortController();
          const deletionTimer = setTimeout(() => deletionController.abort(), 20_000);
          let deletionContext;
          try {
            deletionContext = await this.currentDeletionContext(retained[0], deletionController.signal);
          } finally {
            clearTimeout(deletionTimer);
          }
          if (!deletionContext) throw this.outboundBindingMismatch();
          // Queued deletion is the fallback if the native delete below fails.
          // Do not wake the worker: racing this probe it would revoke twice or
          // wait for the native rows the probe removes.
          await this.outboundStore.requestDeletion(retained[0]);

          return this.deleteRetainedNatively(waInstance, instance, body, retained, candidateDeletionChatId);
        }
        const liveProvider = await this.prismaRepository.chatwoot.findUnique({
          where: { instanceId: instance.instanceId },
        });
        const deletionRoute = liveProvider
          ? this.buildEvoRouteBinding(instance, liveProvider, Number(body.inbox?.id))
          : null;
        if (!liveProvider?.enabled || !deletionRoute) throw this.outboundBindingMismatch();
        const deletionOrigin: ChatwootOutboundOrigin = {
          providerId: liveProvider.id,
          baseUrl: this.normalizeChatwootBaseUrl(liveProvider.url),
          accountId: Number(body.account?.id),
          inboxId: Number(body.inbox?.id),
          conversationId: Number(body.conversation?.id),
          messageId: Number(body.id),
          ...chatwootOutboundContactIdentity(body),
          inboxName: liveProvider.nameInbox,
          snapshotFingerprint: String(body.outbound_snapshot?.fingerprint || ''),
          routeBinding: deletionRoute,
        };
        const syntheticDeletion: StoredChatwootOutboundOperation = {
          id: 'deletion-validation',
          operationKey: 'deletion-validation',
          messageSetHash: 'deletion-validation',
          instanceId: instance.instanceId,
          chatwootMessageId: deletionOrigin.messageId,
          chatwootInboxId: deletionOrigin.inboxId,
          chatwootConversationId: deletionOrigin.conversationId,
          partIdentity: 'deletion-validation',
          partIndex: 0,
          partCount: 1,
          plannedWhatsappMessageId: 'deletion-validation',
          laneKey: 'deletion-validation',
          laneSequence: 0n,
          state: 'delete_pending',
          payload: { chatId: chatwootOutboundDestination(body.conversation), text: null, origin: deletionOrigin },
          preparationAttempts: 0,
          sendAttempts: 0,
          transportOutcomeUnresolved: false,
          callbackAttempts: 0,
          claimGeneration: 0,
        };
        const deletionController = new AbortController();
        const deletionTimer = setTimeout(() => deletionController.abort(), 20_000);
        let deletionContext;
        try {
          deletionContext = await this.currentDeletionContext(syntheticDeletion, deletionController.signal);
        } finally {
          clearTimeout(deletionTimer);
        }
        if (!deletionContext) throw this.outboundBindingMismatch();
        if (!waInstance?.client?.sendMessage) {
          throw new BadRequestException('WhatsApp instance unavailable for native delete');
        }

        const message = await this.prismaRepository.message.findFirst({
          where: {
            chatwootMessageId: body.id,
            instanceId: instance.instanceId,
          },
        });

        if (!message) {
          throw new BadRequestException('WhatsApp message mapping missing for native delete');
        }

        const key = message.key as WAMessageKey;
        if (
          message.chatwootInboxId !== deletionOrigin.inboxId ||
          message.chatwootConversationId !== deletionOrigin.conversationId ||
          !key?.remoteJid ||
          !this.outboundRemoteJidMatches(syntheticDeletion.payload.chatId, key.remoteJid)
        )
          throw this.outboundBindingMismatch();

        await waInstance.client.sendMessage(key.remoteJid, { delete: key });

        await this.prismaRepository.message.deleteMany({
          where: {
            instanceId: instance.instanceId,
            chatwootMessageId: body.id,
          },
        });

        return { message: 'deleted' };
      }

      if (isChatwootMessageEdit(body)) {
        if (!waInstance) {
          throw new BadRequestException('WhatsApp instance unavailable for native edit');
        }
        const chatIdForEdit = candidateChatId;
        const edited = await this.trySendNativeEdit(waInstance, chatIdForEdit, body, instance);
        if (edited?.edit_restriction === 'whatsapp') return { message: 'edit_rejected', ...edited };
        if (!edited) {
          throw new BadRequestException('Native WhatsApp edit failed');
        }
        return { message: 'edited', key: edited.key };
      }

      const chatId = candidateChatId;
      // Chatwoot to Whatsapp
      const mentionedJids = extractWhatsappMentionJids(body);
      const messageReceived = chatwootMarkdownToWhatsapp(body.content);

      const senderName = body?.sender?.available_name || body?.sender?.name;
      const expectedRoute = this.buildEvoRouteBinding(instance, provider, body.inbox?.id);
      const autoReplyBinding = validateChatwootAutoReplyBinding(body, expectedRoute);

      if (autoReplyBinding.valid === false) {
        this.logger.error(
          JSON.stringify({
            event: 'chatwoot_auto_reply_route_rejected',
            reason: autoReplyBinding.reason,
            instanceName: instance.instanceName,
            inboxId: body.inbox?.id,
            messageId: body.id,
            conversationId: body.conversation?.id,
          }),
        );
        if (asyncDeliverable) {
          const error = this.outboundBindingMismatch();
          (error as any).status = 409;
          throw error;
        }
        if (deliverableOutgoing && body.conversation?.id) {
          await this.onSendMessageError(instance, body.conversation.id, body.id, autoReplyBinding.reason);
        }
        return { message: 'bot' };
      }

      const formatOutboundText = () => {
        if (senderName === null || senderName === undefined) return messageReceived;
        const formattedDelimiter = provider.signDelimiter ? provider.signDelimiter.replace(/\\n/g, '\n') : '\n';
        const textToConcat = provider.signMsg ? [`*${senderName}:*`] : [];
        if (messageReceived) textToConcat.push(messageReceived);
        return textToConcat.length > 0 ? textToConcat.join(formattedDelimiter) : null;
      };

      let retainedMessage = false;
      if (deliverableOutgoing) {
        outboundEnqueueAttempted = true;
        retainedMessage = await this.outboundStore.hasRetainedMessage(instance.instanceId, Number(body.id));
        if (!retainedMessage && !outboundConfig.OUTBOUND_ASYNC_ENABLED) outboundEnqueueAttempted = false;
      }
      if (
        deliverableOutgoing &&
        body?.content_attributes?.forwarded &&
        shouldAttemptNativeForward(body.content_attributes.forwarded_from || {})
      ) {
        outboundEnqueueAttempted = true;
        if (!outboundConfig.OUTBOUND_ASYNC_ENABLED) {
          const error = new Error('Native forwarding requires durable asynchronous delivery');
          error.name = 'NativeForwardRequiresAsyncDelivery';
          (error as any).status = 503;
          throw error;
        }
        if (outboundConfig.OUTBOUND_ASYNC_DRAIN_ONLY) {
          const error = new Error('Chatwoot outbound async ingress is paused for drain');
          error.name = 'ChatwootOutboundDrainOnly';
          (error as any).status = 503;
          throw error;
        }
        const nativeForward = await this.resolveNativeForwardSource(waInstance, body, instance);
        if (nativeForward) {
          if (!expectedRoute || Number(provider.accountId) !== Number(body.account?.id)) {
            throw this.outboundBindingMismatch();
          }
          return await this.enqueueChatwootOutbound(
            instance,
            provider,
            expectedRoute,
            body,
            chatId,
            formatOutboundText(),
            authenticatedAdmission,
            nativeForward,
          );
        }
      }
      if (deliverableOutgoing && retainedMessage) {
        if (!expectedRoute || Number(provider.accountId) !== Number(body.account?.id)) {
          throw this.outboundBindingMismatch();
        }
        const retainedResult = await this.enqueueChatwootOutbound(
          instance,
          provider,
          expectedRoute,
          body,
          chatId,
          formatOutboundText(),
          authenticatedAdmission ?? {
            deliveryId: `retained:${instance.instanceId}:${Number(body.id)}`,
            timestampSeconds: Math.floor(Date.now() / 1_000),
            receivedAt: new Date(),
            routeInstanceId: instance.instanceId,
          },
        );
        return { ...retainedResult, retained: true };
      }

      if (deliverableOutgoing && outboundConfig.OUTBOUND_ASYNC_ENABLED) {
        outboundEnqueueAttempted = true;
        if (outboundConfig.OUTBOUND_ASYNC_DRAIN_ONLY) {
          const error = new Error('Chatwoot outbound async ingress is paused for drain');
          error.name = 'ChatwootOutboundDrainOnly';
          (error as any).status = 503;
          throw error;
        }
        if (!expectedRoute || Number(provider.accountId) !== Number(body.account?.id)) {
          const error = new Error('Chatwoot outbound origin or route binding is unavailable');
          error.name = 'OutboundBindingMismatch';
          throw error;
        }
        return await this.enqueueChatwootOutbound(
          instance,
          provider,
          expectedRoute,
          body,
          chatId,
          formatOutboundText(),
          authenticatedAdmission,
        );
      }

      const cwBotContact = this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT;

      if (chatId === '123456' && body.message_type === 'outgoing') {
        const command = messageReceived.replace('/', '');

        if (cwBotContact && (command.includes('init') || command.includes('iniciar'))) {
          const state = waInstance?.connectionStatus?.state;

          if (state !== 'open') {
            const number = command.split(':')[1];
            await waInstance.connectToWhatsapp(number);
          } else {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.alreadyConnected', {
                inboxName: body.inbox.name,
              }),
              'incoming',
            );
          }
        }

        if (command === 'clearcache') {
          await waInstance.clearCacheChatwoot();
          await this.createBotMessage(
            instance,
            i18next.t('cw.inbox.clearCache', {
              inboxName: body.inbox.name,
            }),
            'incoming',
          );
        }

        if (command === 'status') {
          const state = waInstance?.connectionStatus?.state;

          if (!state) {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.notFound', {
                inboxName: body.inbox.name,
              }),
              'incoming',
            );
          }

          if (state) {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.status', {
                inboxName: body.inbox.name,
                state: state,
              }),
              'incoming',
            );
          }
        }

        if (cwBotContact && (command === 'disconnect' || command === 'desconectar')) {
          const msgLogout = i18next.t('cw.inbox.disconnect', {
            inboxName: body.inbox.name,
          });

          await this.createBotMessage(instance, msgLogout, 'incoming');

          await waInstance?.client?.logout('Log out instance: ' + instance.instanceName);
          await waInstance?.client?.ws?.close();
        }
      }

      if (deliverableOutgoing) {
        let formatText: string;
        if (senderName === null || senderName === undefined) {
          formatText = messageReceived;
        } else {
          const formattedDelimiter = provider.signDelimiter ? provider.signDelimiter.replace(/\\n/g, '\n') : '\n';
          const textToConcat = provider.signMsg ? [`*${senderName}:*`] : [];
          textToConcat.push(messageReceived);

          formatText = textToConcat.join(formattedDelimiter);
        }

        for (const message of body.conversation.messages) {
          if (message.attachments && message.attachments.length > 0) {
            for (const [attachmentIndex, attachment] of message.attachments.entries()) {
              // Caption only on the first attachment; the rest go without text.
              if (!messageReceived || attachmentIndex > 0) {
                formatText = null;
              }

              const options: Options = {
                quoted: await this.getQuotedMessage(body, instance),
                mentioned: mentionedJids.length ? mentionedJids : undefined,
              };

              let messageSent: any;
              try {
                messageSent = await this.sendAttachment(waInstance, chatId, attachment.data_url, formatText, options);
                if (!messageSent) {
                  throw new Error('Attachment not sent');
                }
              } catch (error) {
                if (body.conversation?.id) {
                  await this.onSendMessageError(instance, body.conversation.id, body.id, error);
                }
                throw error;
              }

              await this.updateChatwootMessageId(
                {
                  ...messageSent,
                },
                {
                  messageId: body.id,
                  inboxId: body.inbox?.id,
                  conversationId: body.conversation?.id,
                  contactInboxSourceId: body.conversation?.contact_inbox?.source_id,
                },
                instance,
              );
            }
          } else {
            const data: SendTextDto = {
              number: chatId,
              text: formatText,
              delay: Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
              quoted: await this.getQuotedMessage(body, instance),
              mentioned: mentionedJids.length ? mentionedJids : undefined,
              ...(chatwootNoLinkPreview(body?.content_attributes) ? { linkPreview: false } : {}),
            };

            const sharedContact = chatwootSharedContact(body?.content_attributes);
            const sendsCard = sharedContact && typeof waInstance?.contactCardMessage === 'function';
            sendTelemetry(sendsCard ? '/message/sendContact' : '/message/sendText');

            let messageSent: any;
            try {
              messageSent = sendsCard
                ? await waInstance.contactCardMessage(
                    {
                      number: chatId,
                      name: sharedContact.name,
                      phones: sharedContact.phones,
                      quoted: data.quoted,
                      delay: data.delay,
                    },
                    true,
                    buildChatwootOutboundProvenance(body),
                  )
                : await waInstance?.textMessage(data, true, buildChatwootOutboundProvenance(body));
              if (!messageSent) {
                throw new Error('Message not sent');
              }

              if (Long.isLong(messageSent?.messageTimestamp)) {
                messageSent.messageTimestamp = messageSent.messageTimestamp?.toNumber();
              }

              await this.updateChatwootMessageId(
                {
                  ...messageSent,
                },
                {
                  messageId: body.id,
                  inboxId: body.inbox?.id,
                  conversationId: body.conversation?.id,
                  contactInboxSourceId: body.conversation?.contact_inbox?.source_id,
                },
                instance,
              );
            } catch (error) {
              if (!messageSent && body.conversation?.id) {
                await this.onSendMessageError(instance, body.conversation.id, body.id, error);
              }
              throw error;
            }
          }
        }

        const chatwootRead = this.configService.get<Chatwoot>('CHATWOOT').MESSAGE_READ;
        if (chatwootRead) {
          const lastMessage = await this.prismaRepository.message.findFirst({
            where: {
              key: {
                path: ['fromMe'],
                equals: false,
              },
              instanceId: instance.instanceId,
            },
          });
          if (lastMessage && !lastMessage.chatwootIsRead) {
            const key = lastMessage.key as WAMessageKey;

            waInstance?.markMessageAsRead({
              readMessages: [
                {
                  id: key.id,
                  fromMe: key.fromMe,
                  remoteJid: key.remoteJid,
                },
              ],
            });
            const updateMessage = {
              chatwootMessageId: lastMessage.chatwootMessageId,
              chatwootConversationId: lastMessage.chatwootConversationId,
              chatwootInboxId: lastMessage.chatwootInboxId,
              chatwootContactInboxSourceId: lastMessage.chatwootContactInboxSourceId,
              chatwootIsRead: true,
            };

            await this.prismaRepository.message.updateMany({
              where: {
                instanceId: instance.instanceId,
                key: {
                  path: ['id'],
                  equals: key.id,
                },
              },
              data: updateMessage,
            });
          }
        }
      }

      if (body.message_type === 'template' && body.event === 'message_created') {
        const data: SendTextDto = {
          number: chatId,
          text: body.content.replace(/\\\r\n|\\\n|\n/g, '\n'),
          delay: Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
        };

        sendTelemetry('/message/sendText');

        await waInstance?.textMessage(data);
      }

      return { message: 'bot' };
    } catch (error) {
      this.logger.error(
        JSON.stringify({
          event: 'chatwoot_webhook_error',
          errorClass: error?.name || 'Error',
          failClosed: outboundEnqueueAttempted,
        }),
      );

      if (outboundEnqueueAttempted) throw error;
      // Native-first edit probe: Chatwoot only applies text after a successful response.
      if (
        isChatwootMessageEdit(body) ||
        isChatwootMessageDeletion(body) ||
        isChatwootNativeMuteProbe(body) ||
        isChatwootNativePinProbe(body) ||
        isChatwootNativeArchiveProbe(body) ||
        isAgentReactionWebhook(body)
      )
        throw error;

      return { message: 'bot' };
    }
  }

  /**
   * Map inbound WA messages onto Chatwoot IDs so later native forward / reply /
   * delete can resolve the original Baileys payload (contacts, media, etc.).
   */
  private async bindInboundChatwootMessageId(
    sourceId: string | undefined,
    chatwootMessage: { id?: number } | null | undefined,
    instance: InstanceDto,
    conversationId: number,
  ): Promise<void> {
    const whatsappMessageId = whatsappIdFromSourceId(sourceId);
    const chatwootMessageId = Number(chatwootMessage?.id);
    if (!whatsappMessageId || !Number.isSafeInteger(chatwootMessageId) || chatwootMessageId <= 0) {
      return;
    }

    try {
      await this.persistLocalChatwootMessageBinding(
        whatsappMessageId,
        {
          messageId: chatwootMessageId,
          conversationId,
        },
        instance,
      );
    } catch (error) {
      this.logger.warn(
        JSON.stringify({
          event: 'chatwoot_inbound_message_bind_failed',
          chatwootMessageId,
          whatsappMessageId,
          errorClass: error?.name || 'Error',
          errorMessage: String(error?.message || error).slice(0, 200),
        }),
      );
    }
  }

  private async resolveStoredForwardMessage(
    instance: InstanceDto,
    sourceMessageId: number,
    sourceId: unknown,
  ): Promise<MessageModel | null> {
    const byChatwootId = await this.prismaRepository.message.findFirst({
      where: {
        chatwootMessageId: sourceMessageId,
        instanceId: instance.instanceId,
      },
    });
    if (byChatwootId?.key && byChatwootId?.message) {
      return byChatwootId;
    }

    const whatsappMessageId = whatsappIdFromSourceId(sourceId);
    if (!whatsappMessageId) return byChatwootId || null;

    const byKey = await this.getMessageByKeyId(instance, whatsappMessageId);
    if (byKey?.key && byKey?.message) {
      // Heal the mapping for subsequent native ops (edit/delete/forward).
      try {
        await this.persistLocalChatwootMessageBinding(whatsappMessageId, { messageId: sourceMessageId }, instance);
      } catch {
        // Best-effort heal — forward can still proceed with the key lookup.
      }
      return byKey;
    }

    return byChatwootId || null;
  }

  private async updateChatwootMessageId(
    message: MessageModel,
    chatwootMessageIds: ChatwootMessage,
    instance: InstanceDto,
  ) {
    const key = message.key as WAMessageKey;

    if (!chatwootMessageIds.messageId || !key?.id) {
      return;
    }

    const result = await this.persistLocalChatwootMessageBinding(key.id, chatwootMessageIds, instance);

    this.logger.verbose(`Update result: ${result} rows affected`);

    if (this.isImportHistoryAvailable()) {
      try {
        await chatwootImport.updateMessageSourceID(chatwootMessageIds.messageId, key.id);
      } catch (error) {
        this.logger.error(
          JSON.stringify({ event: 'chatwoot_source_id_update_error', errorClass: error?.name || 'Error' }),
        );
      }
    }
  }

  private async persistLocalChatwootMessageBinding(
    whatsappMessageId: string,
    chatwootMessageIds: ChatwootMessage,
    instance: InstanceDto,
    acknowledgedParts?: ChatwootProviderDeliveryPart[],
  ): Promise<number> {
    const persist = async (binding: ChatwootMessage): Promise<number> =>
      this.prismaRepository.$transaction(
        (transaction) => transaction.$executeRaw`
        UPDATE "Message"
        SET "chatwootMessageId" = ${chatwootMessageIds.messageId},
            "chatwootConversationId" = ${binding.conversationId},
            "chatwootInboxId" = ${binding.inboxId},
            "chatwootContactInboxSourceId" = ${binding.contactInboxSourceId},
            "chatwootIsRead" = ${chatwootMessageIds.isRead || false}
        WHERE "instanceId" = ${instance.instanceId} AND "key"->>'id' = ${whatsappMessageId}
      `,
        { maxWait: 2000, timeout: 5000 },
      );
    if (!this.configService.get<Chatwoot>('CHATWOOT').PROVIDER_CONVERSATION_BINDINGS)
      return persist(chatwootMessageIds);
    // The routing migration is permanent once applied: probe it until both
    // objects exist, then skip the probe on every later callback.
    if (!ChatwootService.canonicalRoutingInstalled) {
      const capability = await postgresClient
        .getChatwootConnection()
        .query(
          "SELECT to_regclass('public.provider_conversation_routes') AS routes, to_regprocedure('public.provider_message_conversation_route(integer,integer,integer)') AS resolver",
        );
      // Deploy this EFO lock-order correction before the atomic CW migration.
      // No route/deletion can exist while both migration objects are absent.
      if (!capability.rows[0]?.routes && !capability.rows[0]?.resolver) return persist(chatwootMessageIds);
      if (!capability.rows[0]?.routes || !capability.rows[0]?.resolver)
        throw new Error('Incomplete canonical routing migration');
      ChatwootService.canonicalRoutingInstalled = true;
    }
    const context = await this.clientCw(instance);
    const inbox = await this.getInbox(instance);
    if (!context || !inbox) throw new Error('Canonical mapping provider context unavailable');
    return withCanonicalChatwootMessageBinding(
      postgresClient.getChatwootConnection(),
      {
        accountId: Number(context.provider.accountId),
        inboxId: Number(inbox.id),
        messageId: Number(chatwootMessageIds.messageId),
        whatsappMessageId,
        claimedConversationId: chatwootMessageIds.conversationId,
        acknowledgedParts,
      },
      persist,
    );
  }

  private async getMessageByKeyId(
    instance: InstanceDto,
    keyId: string,
    scope?: NativeMessageKeyScope,
  ): Promise<MessageModel | null> {
    return findNativeMessageByKey(this.prismaRepository, instance.instanceId, keyId, scope);
  }

  private async getNativeEventTarget(
    instance: InstanceDto,
    keyId: string,
    scope?: NativeMessageKeyScope,
  ): Promise<MessageModel | null> {
    const source = await this.getMessageByKeyId(instance, keyId, scope);
    if (!source || !this.configService.get<Chatwoot>('CHATWOOT').PROVIDER_CONVERSATION_BINDINGS) return source;
    if (!this.isImportHistoryAvailable()) throw new Error('Native event mapping database is not configured');
    const provider = await this.getProvider(instance);
    const inbox = provider?.enabled && (await this.getStoredHistoryRecoveryInbox(provider));
    if (!inbox) throw new Error('Native event mapping provider inbox is not qualified');
    return reconcileNativeEventBinding(
      postgresClient.getChatwootConnection(),
      this.prismaRepository,
      source,
      Number(provider.accountId),
      inbox.id,
    );
  }

  private async getReplyToIds(
    msg: any,
    instance: InstanceDto,
  ): Promise<Record<string, string | number | WhatsappQuoteParticipant>> {
    let inReplyTo = null;
    let inReplyToExternalId = null;
    let quoteText = null;
    let quoteParticipant: WhatsappQuoteParticipant | null = null;

    if (msg) {
      const stanzaId = extractWhatsappReplyStanzaId(msg);
      // Chatwoot Evolution messages use source_id `WAID:<stanzaId>`.
      inReplyToExternalId = toChatwootWhatsappSourceId(stanzaId);
      if (stanzaId) {
        const message = await this.getMessageByKeyId(instance, stanzaId, { remoteJid: msg?.key?.remoteJid });
        if (message?.chatwootMessageId) {
          inReplyTo = message.chatwootMessageId;
        } else if (message?.messageType === 'albumMessage' && msg?.key?.fromMe === false) {
          // A missing preview must never block ingestion of a reply.
          inReplyTo = await albumQuoteAnchor(
            this.prismaRepository.message,
            message,
            msg.key.remoteJid,
            instance.instanceId,
          ).catch(() => null);
        }
        quoteText = whatsappReplyQuoteSnapshotText(msg, message?.message);
        quoteParticipant = this.quoteParticipant(instance, msg, message);
      }
    }

    return compactReplyToIds({
      in_reply_to: inReplyTo,
      in_reply_to_external_id: inReplyToExternalId,
      quote_text: quoteText,
      quote_participant: quoteParticipant,
    });
  }

  // we:Digital (owner, 2026-11-16): who wrote the quoted message, for Chatwoot's reply header. The stored quoted
  // message knows whether it was ours; otherwise our own number or LID is compared with contextInfo.participant.
  private quoteParticipant(
    instance: InstanceDto,
    msg: any,
    quoted: MessageModel | null,
  ): WhatsappQuoteParticipant | null {
    const jid = extractWhatsappReplyParticipant(msg);
    const storedFromMe = (quoted?.key as { fromMe?: unknown } | undefined)?.fromMe;
    let fromMe = typeof storedFromMe === 'boolean' ? storedFromMe : false;
    if (typeof storedFromMe !== 'boolean' && jid) {
      const user = (this.waMonitor.waInstances[instance.instanceName] as any)?.client?.user;
      fromMe = [user?.id, user?.lid, instance.ownerJid].some((own) => sameWhatsappUser(jid, own));
    }
    if (!jid && !fromMe) return null;
    return { ...(jid ? { jid } : {}), from_me: fromMe };
  }

  /**
   * Resolve a Chatwoot reply to a WhatsApp quote. An unresolvable quote never
   * fails the message: it is sent without the quote and the reason is logged.
   * Database errors still propagate so the caller retries.
   */
  private async getQuotedMessage(
    msg: any,
    instance: InstanceDto,
    context?: { operationId?: string; chatwootMessageId?: number; partIndex?: number },
  ): Promise<Quoted> {
    const references = chatwootReplyReferences(msg?.content_attributes);
    if (references.chatwootMessageId) {
      const message = await this.prismaRepository.message.findFirst({
        where: {
          chatwootMessageId: references.chatwootMessageId,
          instanceId: instance.instanceId,
        },
      });

      const quoted = this.quotedMessage(message, references.quoteText);
      if (quoted) return quoted;
    }

    if (references.whatsappMessageId) {
      // The stored key carries remoteJid, fromMe and the group participant,
      // which is exactly what WhatsApp needs to render the quote.
      const message = await findQuotableNativeMessageByKey(
        this.prismaRepository,
        instance.instanceId,
        references.whatsappMessageId,
      );
      const quoted = this.quotedMessage(message, references.quoteText);
      if (quoted) return quoted;
    }

    if (references.chatwootMessageId || references.whatsappMessageId) {
      this.logger.warn(
        JSON.stringify({
          event: 'chatwoot_outbound_quote_unresolved',
          reason: 'QuotedMessageNotFound',
          action: 'sent_without_quote',
          instanceId: instance.instanceId,
          operationId: context?.operationId ?? null,
          chatwootMessageId: context?.chatwootMessageId ?? msg?.id ?? null,
          partIndex: context?.partIndex ?? null,
          quotedChatwootMessageId: references.chatwootMessageId ?? null,
          quotedWhatsappMessageId: references.whatsappMessageId?.slice(0, 64) ?? null,
        }),
      );
    }

    return null;
  }

  private quotedMessage(message: MessageModel | null, quoteText?: string): Quoted {
    const key = message?.key as WAMessageKey;
    const messageContent = message?.message as WAMessageContent;

    if (!messageContent || !key?.id) return null;

    return { key, message: whatsappQuotedMessageContent(messageContent, quoteText) as WAMessageContent };
  }

  /**
   * Native WhatsApp forward (Baileys `{ forward }`) when Chatwoot marks the
   * outgoing message as forwarded and the source WA message is in this instance.
   * Returns null to fall back to content re-send.
   */
  private async resolveNativeForwardSource(
    waInstance: any,
    body: any,
    instance: InstanceDto,
  ): Promise<{ sourceChatwootMessageId: number; sourceWhatsappMessageId: string } | null> {
    const attrs = body?.content_attributes;
    if (!attrs?.forwarded) return null;

    const from = attrs.forwarded_from || {};
    const sourceMessageId = Number(from.message_id);
    if (!Number.isSafeInteger(sourceMessageId) || sourceMessageId <= 0) return null;

    if (!shouldAttemptNativeForward(from)) return null;

    const stored = await this.resolveStoredForwardMessage(instance, sourceMessageId, from.source_id);

    const key = stored?.key as WAMessageKey | undefined;
    const messageContent = stored?.message as WAMessageContent | undefined;
    if (!key?.id || !messageContent || !waInstance?.nativeForwardMessage) {
      this.logger.warn(
        JSON.stringify({
          event: 'chatwoot_native_forward_source_missing',
          sourceMessageId,
          sourceId: typeof from.source_id === 'string' ? from.source_id.slice(0, 80) : null,
        }),
      );
      return null;
    }

    return { sourceChatwootMessageId: sourceMessageId, sourceWhatsappMessageId: key.id };
  }

  /**
   * Native WhatsApp mute/unmute (Baileys chatModify) for Chatwoot mute probe.
   * Works for 1:1 and @g.us groups.
   */
  private async trySendNativeMute(waInstance: any, chatId: string, body: any): Promise<void> {
    const muted = body?.muted === true;
    const muteUntilMs =
      typeof body?.mute_until_ms === 'number' && body.mute_until_ms > 0
        ? body.mute_until_ms
        : muted
          ? Date.now() + 100 * 365 * 24 * 60 * 60 * 1000
          : null;

    if (typeof waInstance?.muteChat === 'function') {
      await waInstance.muteChat({ number: chatId, mute: muted ? muteUntilMs : null });
    } else {
      throw new BadRequestException('WhatsApp mute API unavailable');
    }

    this.logger.verbose(
      JSON.stringify({
        event: 'chatwoot_native_mute_sent',
        chatwootConversationId: body?.id,
        targetChatId: chatId,
        muted,
      }),
    );
  }

  /**
   * Native WhatsApp pin/unpin (Baileys chatModify { pin }) for Chatwoot pin probe.
   */
  private async trySendNativePin(waInstance: any, chatId: string, body: any): Promise<void> {
    const pinned = body?.pinned === true;
    if (typeof waInstance?.pinChat === 'function') {
      await waInstance.pinChat({ number: chatId, pin: pinned });
    } else {
      throw new BadRequestException('WhatsApp pin API unavailable');
    }

    this.logger.verbose(
      JSON.stringify({
        event: 'chatwoot_native_pin_sent',
        chatwootConversationId: body?.id,
        targetChatId: chatId,
        pinned,
      }),
    );
  }

  /**
   * Native WhatsApp archive/unarchive (Baileys chatModify { archive }) for Chatwoot archive probe.
   * Prefers a real last message keyed to this Chatwoot conversation (display_id in body.id)
   * so PN/@lid mismatches and empty JID lookups do not fail closed incorrectly.
   */
  private async trySendNativeArchive(waInstance: any, chatId: string, body: any, instance: InstanceDto): Promise<void> {
    const archived = body?.archived === true;
    if (typeof waInstance?.archiveChat !== 'function') {
      throw new BadRequestException('WhatsApp archive API unavailable');
    }

    const conversationId = Number(body?.id);
    let lastMessage: any = null;
    if (Number.isFinite(conversationId) && conversationId > 0) {
      lastMessage = await this.prismaRepository.message.findFirst({
        where: {
          instanceId: instance.instanceId,
          chatwootConversationId: conversationId,
        },
        orderBy: { messageTimestamp: 'desc' },
      });
    }

    const archivePayload: { chat: string; archive: boolean; lastMessage?: any } = {
      chat: chatId,
      archive: archived,
    };
    if (lastMessage?.key) {
      archivePayload.lastMessage = {
        key: lastMessage.key,
        messageTimestamp: Number(lastMessage.messageTimestamp) || Math.floor(Date.now() / 1000),
      };
    }

    await waInstance.archiveChat(archivePayload);

    this.logger.verbose(
      JSON.stringify({
        event: 'chatwoot_native_archive_sent',
        chatwootConversationId: body?.id,
        targetChatId: chatId,
        archived,
        lastMessageRemoteJid: archivePayload.lastMessage?.key?.remoteJid || null,
      }),
    );
  }

  /**
   * The WhatsApp key a staff edit targets. The Chatwoot id is linked to the
   * native row only after the delivery callback succeeds, and a failed first
   * callback is retried after a backoff of several seconds while Chatwoot
   * already shows the source id. Like deletion, fall back to the ids the
   * outbound queue recorded when it sent the parts; prefer the part that
   * carries the text (multi-part sends put the caption on one part).
   */
  private async resolveNativeEditKey(chatId: string, body: any, instance: InstanceDto): Promise<WAMessageKey | null> {
    const messageId = Number(body?.id);
    const stored = await this.prismaRepository.message.findFirst({
      where: { chatwootMessageId: messageId, instanceId: instance.instanceId },
    });
    const storedKey = stored?.key as WAMessageKey | undefined;
    if (storedKey?.id) return storedKey;

    const deadline = Date.now() + (this.nativeEditTransportWaitMs ?? 3000);
    for (;;) {
      const operations = (await this.outboundStore.retainedOperations(instance.instanceId, messageId)).filter(
        (operation) =>
          Number(body.account?.id) === operation.payload.origin.accountId &&
          Number(body.inbox?.id) === operation.payload.origin.inboxId &&
          Number(body.conversation?.id) === operation.payload.origin.conversationId &&
          messageId === operation.payload.origin.messageId &&
          this.outboundRemoteJidMatches(chatId, operation.payload.chatId) &&
          !['delete_pending', 'deleted', 'failed', 'quarantined'].includes(operation.state),
      );
      if (!operations.length) return null;
      const ordered = [
        ...operations.filter((operation) => operation.payload.text),
        ...operations.filter((operation) => !operation.payload.text),
      ];
      for (const operation of ordered) {
        const sentId = operation.whatsappMessageId || (await this.outboundStore.findSentMessageId(operation));
        if (!sentId) continue;
        const row = await this.prismaRepository.message.findFirst({
          where: { instanceId: instance.instanceId, key: { path: ['id'], equals: sentId } },
        });
        const key = row?.key as WAMessageKey | undefined;
        if (key?.id === sentId && key.fromMe && key.remoteJid && this.outboundRemoteJidMatches(chatId, key.remoteJid)) {
          return key;
        }
      }
      // Edited while the part is still in transport: give the send a moment.
      const inTransport = operations.some((operation) =>
        ['pending', 'preparing', 'sending', 'ambiguous'].includes(operation.state),
      );
      if (!inTransport || Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  /**
   * Staff delete of a message the outbound queue still retains: revoke the
   * sent parts natively, then close the queued deletions this made redundant.
   */
  private async deleteRetainedNatively(
    waInstance: any,
    instance: InstanceDto,
    body: any,
    retained: StoredChatwootOutboundOperation[],
    candidateDeletionChatId: string,
  ): Promise<{ message: string }> {
    const neverSent = retained.every((operation) => Number(operation.sendAttempts || 0) === 0);
    const mapped = await this.prismaRepository.message.findFirst({
      where: {
        chatwootMessageId: body.id,
        instanceId: instance.instanceId,
      },
    });

    // Never reached WA — queue cancel is enough for native-first success.
    if (neverSent && !mapped) {
      this.outboundQueue.wake();
      return { message: 'deleted' };
    }

    if (!waInstance?.client?.sendMessage) {
      throw new BadRequestException('WhatsApp instance unavailable for native delete');
    }
    if (!mapped) {
      // Deleted right after the send: the echo that links the native row
      // to Chatwoot may not have arrived yet. The operations already know
      // the exact WhatsApp ids they sent (planned before transport).
      const sentKeys: WAMessageKey[] = [];
      for (const operation of retained) {
        const sentId = operation.whatsappMessageId || (await this.outboundStore.findSentMessageId(operation));
        if (sentId) sentKeys.push({ remoteJid: operation.payload.chatId, fromMe: true, id: sentId });
      }
      if (!sentKeys.length) throw new BadRequestException('WhatsApp message mapping missing for native delete');
      for (const key of sentKeys) await waInstance.client.sendMessage(key.remoteJid, { delete: key });
      if (await this.outboundStore.completeNativeDeletion(retained, new Date())) {
        await this.prismaRepository.message.deleteMany({
          where: {
            instanceId: instance.instanceId,
            OR: sentKeys.map((key) => ({ key: { path: ['id'], equals: key.id } })),
          },
        });
      }
      return { message: 'deleted' };
    }

    const retainedKey = mapped.key as WAMessageKey;
    if (
      mapped.chatwootInboxId !== Number(body.inbox?.id) ||
      mapped.chatwootConversationId !== Number(body.conversation?.id) ||
      !retainedKey?.remoteJid ||
      !this.outboundRemoteJidMatches(candidateDeletionChatId, retainedKey.remoteJid)
    ) {
      throw this.outboundBindingMismatch();
    }

    // Revoke every part the queue sent (multi-part sends), then close the
    // queued deletions this probe made redundant.
    const keys = new Map<string, WAMessageKey>([[retainedKey.id, retainedKey]]);
    for (const operation of retained) {
      const sentId = operation.whatsappMessageId || (await this.outboundStore.findSentMessageId(operation));
      if (sentId && !keys.has(sentId)) {
        keys.set(sentId, { remoteJid: retainedKey.remoteJid, fromMe: true, id: sentId });
      }
    }
    for (const key of keys.values()) await waInstance.client.sendMessage(key.remoteJid, { delete: key });
    const closed = await this.outboundStore.completeNativeDeletion(retained, new Date());
    // A worker still holding a part removes its rows when it finishes.
    if (closed) {
      await this.prismaRepository.message.deleteMany({
        where: {
          instanceId: instance.instanceId,
          chatwootMessageId: body.id,
        },
      });
    }
    return { message: 'deleted' };
  }

  /** Test seam: how long an edit waits for a part that is still being sent. */
  private nativeEditTransportWaitMs?: number;

  /**
   * Native WhatsApp edit (Baileys `{ edit: key }`) for Chatwoot native_edit_probe.
   * Chatwoot applies local text only after this succeeds.
   */
  private async trySendNativeEdit(
    waInstance: any,
    chatId: string,
    body: any,
    instance: InstanceDto,
  ): Promise<any | null> {
    const text = chatwootMarkdownToWhatsapp(typeof body?.content === 'string' ? body.content : '');
    if (!text.trim() || !waInstance?.updateMessage) return null;

    const key = await this.resolveNativeEditKey(chatId, body, instance);
    if (!key?.id) {
      this.logger.warn(
        JSON.stringify({ event: 'chatwoot_native_edit_unmapped', chatwootMessageId: body.id, targetChatId: chatId }),
      );
      return null;
    }

    try {
      const messageSent = await waInstance.updateMessage(
        {
          number: chatId,
          key,
          text,
        },
        extractWhatsappMentionJids(body),
      );
      this.logger.verbose(
        JSON.stringify({
          event: 'chatwoot_native_edit_sent',
          chatwootMessageId: body.id,
          targetChatId: chatId,
        }),
      );
      return messageSent;
    } catch (error) {
      if (Array.isArray(error?.message) && error.message.includes('whatsapp_edit_time_expired')) {
        return { edit_restriction: 'whatsapp', edit_restriction_reason: 'time_expired' };
      }
      if (Array.isArray(error?.message) && error.message.includes('whatsapp_edit_restricted')) {
        return { edit_restriction: 'whatsapp' };
      }
      this.logger.warn(
        JSON.stringify({
          event: 'chatwoot_native_edit_failed',
          chatwootMessageId: body.id,
          errorClass: error?.name || 'Error',
          errorMessage: String(error?.message || error).slice(0, 200),
        }),
      );
      return null;
    }
  }

  private isMediaMessage(message: any) {
    const media = [
      'imageMessage',
      'documentMessage',
      'documentWithCaptionMessage',
      'audioMessage',
      'videoMessage',
      'stickerMessage',
      'ptvMessage', // a round video
      'viewOnceMessageV2',
    ];

    const messageKeys = Object.keys(message);

    const result = messageKeys.some((key) => media.includes(key));

    return result;
  }

  private isInteractiveButtonMessage(messageType: string, message: any) {
    return messageType === 'interactiveMessage' && message.interactiveMessage?.nativeFlowMessage?.buttons?.length > 0;
  }

  private getAdsMessage(msg: any) {
    interface AdsMessage {
      title: string;
      body: string;
      thumbnailUrl: string;
      sourceUrl: string;
    }

    const adsMessage: AdsMessage | undefined = {
      title: msg.extendedTextMessage?.contextInfo?.externalAdReply?.title || msg.contextInfo?.externalAdReply?.title,
      body: msg.extendedTextMessage?.contextInfo?.externalAdReply?.body || msg.contextInfo?.externalAdReply?.body,
      thumbnailUrl:
        msg.extendedTextMessage?.contextInfo?.externalAdReply?.thumbnailUrl ||
        msg.contextInfo?.externalAdReply?.thumbnailUrl,
      sourceUrl:
        msg.extendedTextMessage?.contextInfo?.externalAdReply?.sourceUrl || msg.contextInfo?.externalAdReply?.sourceUrl,
    };

    return adsMessage;
  }

  private getReactionMessage(msg: any) {
    interface ReactionMessage {
      key: {
        id: string;
        fromMe: boolean;
        remoteJid: string;
        participant?: string;
      };
      text: string;
    }
    const reactionMessage: ReactionMessage | undefined = msg?.reactionMessage;

    return reactionMessage;
  }

  private async applyNativeChatwootMuteFromWhatsapp(
    instance: InstanceDto,
    provider: any,
    body: { id?: string; muteEndTime?: number | null; pinned?: number | null; archived?: boolean },
  ): Promise<void> {
    const remoteJid = body?.id;
    if (!remoteJid) return;

    const muteEndRaw = body?.muteEndTime as any;
    const muteEnd =
      muteEndRaw == null
        ? null
        : typeof muteEndRaw === 'object' && muteEndRaw !== null && typeof muteEndRaw.toNumber === 'function'
          ? Number(muteEndRaw.toNumber())
          : Number(muteEndRaw);
    const hasMuteUpdate = muteEndRaw !== undefined;
    // Baileys emits muteEndTime in unix seconds; some builds use ms. Normalize to ms.
    const muteEndMs = muteEnd == null || !Number.isFinite(muteEnd) ? null : muteEnd < 1e11 ? muteEnd * 1000 : muteEnd;
    const muted = muteEndMs != null && muteEndMs > Date.now();

    const hasPinUpdate = body?.pinned !== undefined;
    const pinned = body?.pinned != null && Number(body.pinned) > 0;

    const hasArchiveUpdate = body?.archived !== undefined;
    const archived = body?.archived === true;

    if (!hasMuteUpdate && !hasPinUpdate && !hasArchiveUpdate) return;

    // key->>'remoteJid' hits Msg_instance_remotejid_id_idx. The Prisma JSON path
    // filter (key #> '{remoteJid}') has no index and walked every message of the
    // instance for each pin/mute/archive update, which reconnects emit in bulk.
    const latest = (await this.prismaRepository.$queryRaw`
      SELECT "chatwootConversationId" FROM "Message"
      WHERE "instanceId" = ${instance.instanceId}
        AND "key"->>'remoteJid' = ${remoteJid}
        AND "chatwootConversationId" IS NOT NULL
      ORDER BY "messageTimestamp" DESC
      LIMIT 1
    `) as { chatwootConversationId: number | null }[];
    const conversationId = latest[0]?.chatwootConversationId;
    if (!conversationId) {
      this.logger.verbose(JSON.stringify({ event: 'chatwoot_chat_update_target_missing', remoteJid }));
      return;
    }

    const accountId = provider.accountId;
    let current: { muted?: boolean; pinned?: boolean; archived?: boolean } | null = null;
    try {
      const raw = await this.privilegedChatwootRead(
        provider,
        `/api/v1/accounts/${accountId}/conversations/${conversationId}`,
      );
      // Show endpoint is flat; list-style wrappers use payload — accept both.
      const rawAny = raw as { payload?: unknown; muted?: boolean; pinned?: boolean; archived?: boolean } | null;
      current = (rawAny?.payload && typeof rawAny.payload === 'object' ? rawAny.payload : rawAny) as typeof current;
    } catch {
      current = null;
    }

    const applyEndpoint = async (action: string) => {
      await this.privilegedChatwootRequest(provider, {
        method: 'POST',
        path: `/api/v1/accounts/${accountId}/conversations/${conversationId}/${action}`,
        data: { skip_native: true },
      });
    };

    try {
      if (hasMuteUpdate && (current == null || Boolean(current?.muted) !== muted)) {
        await applyEndpoint(muted ? 'mute' : 'unmute');
        this.logger.verbose(
          JSON.stringify({
            event: 'chatwoot_native_mute_applied',
            conversationId,
            remoteJid,
            muted,
          }),
        );
      }
      if (hasPinUpdate && (current == null || Boolean(current?.pinned) !== pinned)) {
        await applyEndpoint(pinned ? 'pin' : 'unpin');
        this.logger.verbose(
          JSON.stringify({
            event: 'chatwoot_native_pin_applied',
            conversationId,
            remoteJid,
            pinned,
          }),
        );
      }
      if (hasArchiveUpdate && (current == null || Boolean(current?.archived) !== archived)) {
        await applyEndpoint(archived ? 'archive' : 'unarchive');
        this.logger.verbose(
          JSON.stringify({
            event: 'chatwoot_native_archive_applied',
            conversationId,
            remoteJid,
            archived,
          }),
        );
      }
    } catch (error) {
      this.logger.warn(
        JSON.stringify({
          event: 'chatwoot_chat_update_apply_failed',
          conversationId,
          remoteJid,
          errorClass: (error as any)?.name || 'Error',
          message: (error as any)?.message,
        }),
      );
    }
  }

  private async applyNativeChatwootReaction(
    instance: InstanceDto,
    conversationId: number,
    body: any,
    reactionMessage: { key: WAMessageKey; text?: string },
  ): Promise<boolean> {
    const target = await this.getNativeEventTarget(instance, reactionMessage.key.id, {
      remoteJid: reactionMessage.key.remoteJid ?? body?.key?.remoteJid,
      fromMe: reactionMessage.key.fromMe,
    });
    if (!target?.chatwootMessageId || !target.chatwootConversationId) {
      this.logger.warn(
        JSON.stringify({
          event: 'chatwoot_reaction_target_missing',
          waMessageId: reactionMessage.key.id,
          conversationId,
        }),
      );
      return false;
    }

    const context = await this.clientCw(instance);
    if (!context) return false;
    const { provider } = context;
    const actor = buildWhatsappReactionActor(body);
    const emoji = reactionMessage.text || '';

    try {
      await this.privilegedChatwootRequest(
        provider,
        chatwootProviderReactionRequest(
          provider.accountId,
          { conversationId: target.chatwootConversationId, messageId: target.chatwootMessageId },
          emoji,
          actor,
        ),
      );
      return true;
    } catch (error) {
      this.logger.warn(
        JSON.stringify({
          event: 'chatwoot_reaction_apply_failed',
          conversationId,
          messageId: target.chatwootMessageId,
          errorClass: (error as any)?.name || 'Error',
          message: (error as any)?.message,
        }),
      );
      return false;
    }
  }

  private async sendWhatsappReactionFromChatwoot(
    instance: InstanceDto,
    waInstance: any,
    body: any,
  ): Promise<{ message: string } | { accepted: true }> {
    const reaction = body?.reaction;
    if (!reaction) return { message: 'bot' };

    let localMessage = await this.prismaRepository.message.findFirst({
      where: {
        chatwootMessageId: Number(body.id),
        instanceId: instance.instanceId,
      },
    });

    if (!localMessage) {
      const waId = String(body.source_id || '')
        .replace(/^WAID:/i, '')
        .trim();
      if (waId) {
        localMessage = await this.getMessageByKeyId(instance, waId);
      }
    }

    const key = resolveWhatsappReactionKey({
      storedKey: localMessage?.key as {
        id?: string;
        remoteJid?: string;
        fromMe?: boolean;
        participant?: string;
      } | null,
      sourceId: body.source_id,
      messageType: body.message_type,
      body,
    });

    if (!key?.id || !key?.remoteJid) {
      this.logger.warn(
        JSON.stringify({
          event: 'chatwoot_reaction_outbound_key_missing',
          chatwootMessageId: body.id,
          sourceId: body.source_id,
        }),
      );
      throw new BadRequestException('WhatsApp reaction key unavailable');
    }

    const emoji = reaction.action === 'remove' ? '' : String(reaction.emoji || '');
    await waInstance.reactionMessage({
      key: {
        id: key.id,
        remoteJid: key.remoteJid,
        fromMe: Boolean(key.fromMe),
        participant: key.participant,
      },
      reaction: emoji,
    });
    return { message: 'reacted' };
  }

  private getTypeMessage(msg: any) {
    const types = {
      conversation: msg.conversation,
      imageMessage: msg.imageMessage?.caption,
      videoMessage: msg.videoMessage?.caption,
      extendedTextMessage: msg.extendedTextMessage?.text,
      messageContextInfo: msg.messageContextInfo?.stanzaId,
      stickerMessage: undefined,
      documentMessage: msg.documentMessage?.caption,
      documentWithCaptionMessage: msg.documentWithCaptionMessage?.message?.documentMessage?.caption,
      audioMessage: msg.audioMessage ? (msg.audioMessage.caption ?? '') : undefined,
      contactMessage: msg.contactMessage?.vcard,
      contactsArrayMessage: msg.contactsArrayMessage,
      locationMessage: msg.locationMessage,
      liveLocationMessage: msg.liveLocationMessage,
      listMessage: msg.listMessage,
      listResponseMessage: msg.listResponseMessage,
      viewOnceMessageV2:
        msg?.message?.viewOnceMessageV2?.message?.imageMessage?.url ||
        msg?.message?.viewOnceMessageV2?.message?.videoMessage?.url ||
        msg?.message?.viewOnceMessageV2?.message?.audioMessage?.url,
    };

    return types;
  }

  private getMessageContent(types: any) {
    const typeKey = Object.keys(types).find((key) => types[key] !== undefined);

    let result = typeKey ? types[typeKey] : undefined;

    // Remove externalAdReplyBody| in Chatwoot (Already Have)
    if (result && typeof result === 'string' && result.includes('externalAdReplyBody|')) {
      result = result.split('externalAdReplyBody|').filter(Boolean).join('');
    }

    if (typeKey === 'locationMessage' || typeKey === 'liveLocationMessage') {
      const latitude = result.degreesLatitude;
      const longitude = result.degreesLongitude;

      const locationName = result?.name;
      const locationAddress = result?.address;

      const formattedLocation =
        `*${i18next.t('cw.locationMessage.location')}:*\n\n` +
        `_${i18next.t('cw.locationMessage.latitude')}:_ ${latitude} \n` +
        `_${i18next.t('cw.locationMessage.longitude')}:_ ${longitude} \n` +
        (locationName ? `_${i18next.t('cw.locationMessage.locationName')}:_ ${locationName}\n` : '') +
        (locationAddress ? `_${i18next.t('cw.locationMessage.locationAddress')}:_ ${locationAddress} \n` : '') +
        `_${i18next.t('cw.locationMessage.locationUrl')}:_ ` +
        `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`;

      return formattedLocation;
    }

    if (typeKey === 'contactMessage') {
      const vCardData = result.split('\n');
      const contactInfo = {};

      vCardData.forEach((line) => {
        const [key, value] = line.split(':');
        if (key && value) {
          contactInfo[key] = value;
        }
      });

      let formattedContact =
        `*${i18next.t('cw.contactMessage.contact')}:*\n\n` +
        `_${i18next.t('cw.contactMessage.name')}:_ ${contactInfo['FN']}`;

      let numberCount = 1;
      Object.keys(contactInfo).forEach((key) => {
        if (key.startsWith('item') && key.includes('TEL')) {
          const phoneNumber = contactInfo[key];
          formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
          numberCount++;
        } else if (key.includes('TEL')) {
          const phoneNumber = contactInfo[key];
          formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
          numberCount++;
        }
      });

      return formattedContact;
    }

    if (typeKey === 'contactsArrayMessage') {
      const formattedContacts = result.contacts.map((contact) => {
        const vCardData = contact.vcard.split('\n');
        const contactInfo = {};

        vCardData.forEach((line) => {
          const [key, value] = line.split(':');
          if (key && value) {
            contactInfo[key] = value;
          }
        });

        let formattedContact = `*${i18next.t('cw.contactMessage.contact')}:*\n\n_${i18next.t(
          'cw.contactMessage.name',
        )}:_ ${contact.displayName}`;

        let numberCount = 1;
        Object.keys(contactInfo).forEach((key) => {
          if (key.startsWith('item') && key.includes('TEL')) {
            const phoneNumber = contactInfo[key];
            formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
            numberCount++;
          } else if (key.includes('TEL')) {
            const phoneNumber = contactInfo[key];
            formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
            numberCount++;
          }
        });

        return formattedContact;
      });

      const formattedContactsArray = formattedContacts.join('\n\n');

      return formattedContactsArray;
    }

    if (typeKey === 'listMessage') {
      const listTitle = result?.title || 'Unknown';
      const listDescription = result?.description || 'Unknown';
      const listFooter = result?.footerText || 'Unknown';

      let formattedList =
        '*List Menu:*\n\n' +
        '_Title_: ' +
        listTitle +
        '\n' +
        '_Description_: ' +
        listDescription +
        '\n' +
        '_Footer_: ' +
        listFooter +
        (result.buttonText ? '\n_Button_: ' + result.buttonText : '');

      if (result.sections && result.sections.length > 0) {
        result.sections.forEach((section, sectionIndex) => {
          formattedList += '\n\n*Section ' + (sectionIndex + 1) + ':* ' + (section.title || 'Unknown');

          if (section.rows && section.rows.length > 0) {
            section.rows.forEach((row, rowIndex) => {
              formattedList += '\n*Line ' + (rowIndex + 1) + ':*\n';
              formattedList += '_▪️ Title:_ ' + (row.title || 'Unknown') + '\n';
              formattedList += '_▪️ Description:_ ' + (row.description || 'Unknown') + '\n';
              formattedList += '_▪️ ID:_ ' + (row.rowId || 'Unknown') + '\n';
            });
          } else {
            formattedList += '\nNo lines found in this section.\n';
          }
        });
      } else {
        formattedList += '\nNo sections found.\n';
      }

      return formattedList;
    }

    if (typeKey === 'listResponseMessage') {
      const responseTitle = result?.title || 'Unknown';
      const responseDescription = result?.description || 'Unknown';
      const responseRowId = result?.singleSelectReply?.selectedRowId || 'Unknown';

      const formattedResponseList =
        '*List Response:*\n\n' +
        '_Title_: ' +
        responseTitle +
        '\n' +
        '_Description_: ' +
        responseDescription +
        '\n' +
        '_ID_: ' +
        responseRowId;
      return formattedResponseList;
    }

    return result;
  }

  public getConversationMessage(msg: any) {
    const types = this.getTypeMessage(msg);

    const messageContent = this.getMessageContent(types);

    return messageContent;
  }

  /**
   * Same routing as eventWhatsapp, split in two: the awaited part only commits a
   * durable message to the inbound ledger (a few ms), and `delivery` carries the
   * Chatwoot write. The WhatsApp ingest loop awaits the admission and hands the
   * delivery to its per-chat runner, so one slow chat no longer holds every other
   * message of the batch.
   */
  public async admitWhatsappEvent(
    event: string,
    instance: InstanceDto,
    body: any,
  ): Promise<{ delivery: Promise<any> }> {
    const deliveryKey = chatwootIngressDeliveryKey({
      event,
      instanceId: instance.instanceId,
      whatsappMessageId: body?.key?.id,
      remoteJid: body?.key?.remoteJid,
      fromMe: body?.key?.fromMe,
    });
    if (!deliveryKey || !this.isDurableLiveBody(body) || isInboundTransportOnly(body))
      return { delivery: this.eventWhatsapp(event, instance, body) };
    const provider = await this.getProvider(instance);
    if (!provider?.enabled) return { delivery: Promise.resolve(null) };
    // Ignored chats never enter the ledger: delivering them would still create
    // the Chatwoot contact/conversation (and fetch group metadata) before
    // processWhatsappEvent drops the message.
    if (chatwootIgnoresJid(provider.ignoreJids, body?.key?.remoteJid)) return { delivery: Promise.resolve(null) };
    if (
      await isChatwootOutboundEcho(body, (id) =>
        isRetainedChatwootOutboundMessageId(this.prismaRepository, instance.instanceId, id),
      )
    )
      return { delivery: Promise.resolve(null) };
    if (isPhoneOnly(body)) {
      // Our own goes in silently (entryWithRow); an old one that is sent again brings nothing.
      if (body.key.fromMe || !kindArrivedSoon(body.messageTimestamp, Date.now()))
        return { delivery: Promise.resolve(null) };
    }
    this.enqueueInboundAvatars(instance, body);
    const stored = await this.inboundQueue.admit(this.inboundRecord(instance, provider, body, 'pending'));
    if (isPhoneOnly(stored.payload) && !isPhoneOnly(body))
      return {
        delivery: this.inboundQueue.deliverAdmitted(stored).then(async (line) => {
          await this.replacePhoneOnly(instance, body);
          return line;
        }),
      };
    if (stored.state === 'pending') this.prefetchInboundMedia(instance, body);
    return { delivery: this.inboundQueue.deliverAdmitted(stored) };
  }

  public async eventWhatsapp(event: string, instance: InstanceDto, body: any) {
    // WhatsApp revokes: bounded per instance, retried, outside the inbound fence (owner 2026-11-25).
    if (event === Events.MESSAGES_DELETE)
      return this.providerDeletes.run(instance.instanceId, () => this.applyWhatsappProviderDelete(instance, body));
    const deliveryKey = chatwootIngressDeliveryKey({
      event,
      instanceId: instance.instanceId,
      whatsappMessageId: body?.key?.id,
      remoteJid: body?.key?.remoteJid,
      fromMe: body?.key?.fromMe,
    });
    if (!deliveryKey) return this.processWhatsappEvent(event, instance, body);

    if (!this.isDurableLiveBody(body))
      return this.inboundDeliveryFence.run(deliveryKey, () => this.processWhatsappEvent(event, instance, body));
    // Sender-key-only transport copies are not messages; nothing to deliver.
    if (isInboundTransportOnly(body)) return null;
    const provider = await this.getProvider(instance);
    if (!provider?.enabled) return null;
    if (
      await isChatwootOutboundEcho(body, (id) =>
        isRetainedChatwootOutboundMessageId(this.prismaRepository, instance.instanceId, id),
      )
    )
      return null;
    this.enqueueInboundAvatars(instance, body);
    return this.inboundQueue.submit(this.inboundRecord(instance, provider, body, 'pending'));
  }

  /**
   * Live avatar trigger for durable inbound messages (their conversation comes
   * from the native bridge, not createConversation). In-memory and synchronous;
   * the queue checks markers and Chatwoot later, at its own pace.
   */
  private enqueueInboundAvatars(instance: InstanceDto, body: any) {
    try {
      const key = body?.key ?? {};
      const pick = (jid: unknown, alt: unknown) => (isLidJid(jid as string) && isPhoneJid(alt as string) ? alt : jid);
      const chat = pick(key.remoteJid, key.remoteJidAlt);
      if (typeof chat === 'string') {
        this.enqueueAvatarSync(instance, { jid: toCanonicalHistoryJid(chat), lane: 'live', reason: 'inbound' });
      }
      if (isGroupJid(key.remoteJid)) {
        const participant = pick(key.participant, key.participantAlt);
        if (typeof participant === 'string')
          this.enqueueAvatarSync(instance, {
            jid: toCanonicalHistoryJid(participant),
            lane: 'live',
            reason: 'inbound-participant',
          });
      }
    } catch {
      // Avatars must never break message delivery.
    }
  }

  public async persistReceivedHistory(instance: InstanceDto, messages: any[]) {
    if (!instance.instanceId || messages.some((message) => message.instanceId !== instance.instanceId))
      throw new Error('InboundHistoryInstanceMismatch');
    const provider = await this.getProvider(instance);
    const enabled = this.configService.get<Chatwoot>('CHATWOOT').ENABLED && provider?.enabled;
    // Without an answer the message is stored all the same; the nightly comparison names it if it got no entry.
    const link = enabled ? await this.numberLinks.get(instance.instanceId).catch((): null => null) : null;
    const now = Date.now() / 1000;
    let edge = 0;
    const settings = await this.prismaRepository.setting.findUnique({ where: { instanceId: instance.instanceId } });
    const normalized = enabled
      ? await normalizeStoredHistoryMessages(
          messages.map((body) => ({ ...body, historyIngressIdentity: inboundDeliveryId(instance.instanceId, body) })),
          messages,
          (lid) => this.resolvePhoneJidForLid(instance, lid),
          { retainProviderAliases: true, includeGroups: !settings?.groupsIgnore, includeUnresolvedLids: true },
        )
      : { messages: [] };
    const allowed = new Set(
      normalized.messages
        .filter((body) => !ignoresHistoryPeer(provider, body, settings?.groupsIgnore))
        .map((body: any) => body.historyIngressIdentity),
    );
    const inTime = (body: any, firstTime: boolean) => {
      const verdict = lateVerdict(provider, link, body.messageTimestamp, now, firstTime);
      if (verdict === 'edge') edge++;
      return verdict === 'import' || verdict === 'late';
    };
    const saved = await persistHistoryIngress(
      this.prismaRepository,
      instance.instanceId,
      messages,
      (body, firstTime) =>
        enabled &&
        (messageKindText(body.message) === undefined
          ? this.isDurableInboundBody(body)
          : this.isDurableLiveBody(body) && kindArrivedSoon(body.messageTimestamp, Date.now())) &&
        !isInboundTransportOnly(body) &&
        allowed.has(inboundDeliveryId(instance.instanceId, body)) &&
        !ignoresHistoryPeer(provider, body, settings?.groupsIgnore) &&
        inTime(body, firstTime)
          ? this.inboundRecord(instance, provider, body, 'history_pending')
          : null,
    );
    if (edge)
      this.logger.warn(
        JSON.stringify({ event: 'chatwoot_late_message_left_out', instanceId: instance.instanceId, count: edge }),
      );
    return saved;
  }

  /** From when on EVO must keep the messages of a history package, in seconds. */
  public async lateMessagesSince(instance: InstanceDto): Promise<number> {
    return lateSince(await tryAgain(() => this.numberLinks.get(instance.instanceId)).catch((): null => null));
  }

  /** The message itself came after the line "only visible on the phone": it takes the place of the line. */
  public async replacePhoneOnly(instance: InstanceDto, body: any, pausesMs?: number[]): Promise<void> {
    const content = isPhoneOnly(body) ? undefined : phoneOnlyReplacement(body.message);
    if (content)
      await tryAgain(() => this.eventWhatsapp('messages.edit', instance, { key: body.key, text: content }), pausesMs);
    this.logger.info(
      JSON.stringify({ event: 'whatsapp_phone_only_came_later', instanceId: instance.instanceId, shown: !!content }),
    );
  }

  /**
   * The entry that is stored together with a live message: of one whose first try failed, and of our own message that
   * only the phone shows. That one goes the silent way: nobody has to read or answer it.
   */
  public async entryWithRow(instance: InstanceDto, body: any, failed: boolean): Promise<InboundDelivery | null> {
    const silent = isPhoneOnly(body) && body.key?.fromMe === true;
    if (!failed && !silent) return null;
    if (isPhoneOnly(body) && !kindArrivedSoon(body.messageTimestamp, Date.now())) return null;
    if (!this.isDurableLiveBody(body) || isInboundTransportOnly(body)) return null;
    const provider = await this.getProvider(instance);
    if (!provider?.enabled || chatwootIgnoresJid(provider.ignoreJids, body?.key?.remoteJid)) return null;
    if (
      await isChatwootOutboundEcho(body, (id) =>
        isRetainedChatwootOutboundMessageId(this.prismaRepository, instance.instanceId, id),
      )
    )
      return null;
    return this.inboundRecord(instance, provider, body, silent ? 'history_pending' : 'pending');
  }

  private inboundRecord(instance: InstanceDto, provider: ChatwootModel, body: any, state: string): InboundDelivery {
    const accountId = Number(provider.accountId);
    if (!Number.isSafeInteger(accountId) || accountId <= 0 || !instance.instanceId)
      throw new Error('InboundRouteUnavailable');
    // The ledger keeps the persisted (base64) byte encoding, like the native Message
    // row and native-gap rows. JSON of a raw Uint8Array is a {"0":..,"1":..} object,
    // ~15x larger: a document thumbnail took 560 KB instead of 36 KB, and the table
    // grew 1.1-1.4 GB a week. Delivery matches native rows by encoding-insensitive
    // identity, so both encodings stay valid; one serialisation serves size, payload
    // and hash.
    const payload = canonicalInboundBody(body);
    const raw = JSON.stringify(payload);
    if (Buffer.byteLength(raw) > 2 * 1024 * 1024) throw new Error('InboundPayloadTooLarge');
    const now = new Date();
    return {
      id: inboundDeliveryId(instance.instanceId, body),
      instanceId: instance.instanceId,
      instanceName: instance.instanceName,
      providerId: provider.id,
      providerFingerprint: this.inboundProviderFingerprint(provider),
      accountId,
      inboxId: null,
      peer: body.key.remoteJid,
      sourceId: 'WAID:' + body.key.id,
      fromMe: body.key.fromMe,
      payload,
      payloadHash: inboundLedgerHash(payload),
      state,
      attempts: 0,
      nextAttemptAt: now,
      leaseOwner: null,
      leaseExpiresAt: null,
      result: null,
    };
  }

  // A live message: the ordinary ones, and the kinds shown as text.
  private isDurableLiveBody(body: any): boolean {
    return (
      this.isDurableInboundBody(body) ||
      (typeof body?.key?.fromMe === 'boolean' &&
        typeof body.key.remoteJid === 'string' &&
        !body.key.remoteJid.endsWith('@broadcast') &&
        body.status !== 'EDITED' &&
        messageKindText(body.message) !== undefined)
    );
  }

  private isDurableInboundBody(body: any): boolean {
    try {
      // Wrapped media is validated in its persisted (base64) byte encoding; the live
      // upsert carries Uint8Arrays, which made every album child photo non-durable
      // and the non-durable path dropped it ("no body message found").
      const record = durableWrappedMediaTypes.includes(body?.messageType) ? canonicalInboundBody(body) : body;
      return (
        typeof body?.key?.fromMe === 'boolean' &&
        typeof body.key.remoteJid === 'string' &&
        !body.key.remoteJid.endsWith('@broadcast') &&
        classifyCachedHistoryRecord(record, body.status === 'EDITED') === 'ordinary'
      );
    } catch {
      return false;
    }
  }

  private inboundProviderFingerprint(provider: ChatwootModel): string {
    return createHash('sha256')
      .update(
        JSON.stringify([
          provider.id,
          provider.instanceId,
          provider.accountId,
          provider.url,
          provider.nameInbox,
          provider.number,
          provider.ignoreJids,
        ]),
      )
      .digest('hex');
  }

  private async verifyQueuedHistoryDestination(
    message: MessageModel,
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxId: number,
    binding: { messageId: number; conversationId: number },
    // The importer found this source already in the inbox and wrote nothing. Such a
    // row was created by live delivery: created_at is its arrival time (seconds to
    // hours after the WhatsApp timestamp) and its content uses the live format, so
    // only the identity (source, inbox, conversation, peer, direction) is compared.
    preexisting = false,
  ) {
    const sourceId = toChatwootSourceId((message.key as any).id);
    const read = async () =>
      (
        await this.pgClient.query(
          `SELECT m.id,m.account_id,m.inbox_id,m.source_id,m.message_type,m.private,m.content,m.content_attributes,
        extract(epoch from m.created_at)::double precision AS created_at_epoch,c.display_id,pc.peer,
        a.id AS attachment_id,b.id::text AS blob_id,b.byte_size::text,b.content_type
       FROM messages m JOIN conversations c ON c.id=m.conversation_id AND c.account_id=m.account_id AND c.inbox_id=m.inbox_id
       JOIN provider_conversation_bindings pc ON pc.conversation_id=c.id AND pc.account_id=c.account_id AND pc.inbox_id=c.inbox_id AND pc.provider='whatsapp'
       LEFT JOIN attachments a ON a.message_id=m.id AND a.account_id=m.account_id
       LEFT JOIN active_storage_attachments sa ON sa.record_type='Attachment' AND sa.record_id=a.id AND sa.name='file'
       LEFT JOIN active_storage_blobs b ON b.id=sa.blob_id
       WHERE m.account_id=$1 AND m.inbox_id=$2 AND m.source_id=ANY($3::text[]) ORDER BY m.id,a.id LIMIT 3`,
          [Number(provider.accountId), inboxId, [sourceId, sourceId.slice(5)]],
        )
      ).rows;
    const rows = await read(),
      row = rows[0];
    const mediaType = ['image', 'audio', 'video', 'document'].includes(cachedHistoryMediaType(message));
    const plain = this.getConversationMessage(message.message) || '';
    const contents = mediaType
      ? [plain]
      : [
          plain,
          chatwootImport.getHistoryContentMessage(this, message as any, true) || '',
          plain
            .replaceAll(/\*((?!\s)([^\n*]+?)(?<!\s))\*/g, '**$1**')
            .replaceAll(/_((?!\s)([^\n_]+?)(?<!\s))_/g, '*$1*')
            .replaceAll(/~((?!\s)([^\n~]+?)(?<!\s))~/g, '~~$1~~'),
        ];
    if (
      rows.length !== 1 ||
      Number(row.id) !== binding.messageId ||
      Number(row.display_id) !== binding.conversationId ||
      row.private !== false ||
      Number(row.message_type) !== ((message.key as any).fromMe ? 1 : 0) ||
      row.peer !== (message.key as any).remoteJid ||
      (!preexisting && Math.floor(Number(row.created_at_epoch)) !== message.messageTimestamp) ||
      (!preexisting && !contents.includes(row.content || '')) ||
      row.content_attributes?.deleted ||
      row.content_attributes?.message_deleted
    )
      throw new Error('InboundHistoryDestinationUnconfirmed');
    if (mediaType) {
      if (
        !row.attachment_id ||
        !row.blob_id ||
        !Number.isSafeInteger(Number(row.byte_size)) ||
        Number(row.byte_size) < 1 ||
        Number(row.byte_size) > CACHED_MEDIA_FILE_LIMIT
      )
        throw new Error('InboundReceiverMediaUnconfirmed');
      const trusted = this.configService.get<Chatwoot>('CHATWOOT');
      const response = await axios.request({
        method: 'GET',
        maxRedirects: 0,
        timeout: 15000,
        maxContentLength: 1024 * 1024,
        url: requireTrustedChatwootUrl(
          provider.url,
          trusted.TRUSTED_BASE_URL,
          `/api/v1/accounts/${provider.accountId}/conversations/${row.display_id}/messages`,
        ),
        params: { source_ids: [row.source_id] },
        headers: { 'api-access-token': provider.token, 'X-Chatwoot-Native-Bridge-Token': trusted.NATIVE_BRIDGE_TOKEN },
      });
      const url = retainedVideoProxyUrl(row, response.data?.payload, new URL(trusted.TRUSTED_BASE_URL).origin, {
        fileType: cachedHistoryMediaType(message) === 'document' ? 'file' : undefined,
      });
      const stored = await readRetainedChatwootMedia(url, (target, hop) =>
        axios.request({
          method: 'GET',
          url: target,
          responseType: 'arraybuffer',
          maxRedirects: 0,
          timeout: 15000,
          maxContentLength: CACHED_MEDIA_FILE_LIMIT,
          validateStatus: (status) => status >= 200 && status < (hop ? 400 : 300),
        }),
      );
      const bytes = Buffer.from(stored.data),
        native = nativeCachedMediaPayload(message);
      if (bytes.length !== Number(row.byte_size) || !createHash('sha256').update(bytes).digest().equals(native.digest))
        throw new Error('InboundReceiverMediaUnconfirmed');
    }
    if (!isDeepStrictEqual(await read(), rows)) throw new Error('InboundReceiverChangedDuringConfirmation');
  }

  // When each number was connected, for the late messages (chatwoot-late-message.ts).
  private numberLinksValue: NumberLinks | null = null;
  public get numberLinks(): NumberLinks {
    if (!this.numberLinksValue) {
      const cache = new CacheService(new CacheEngine(this.configService, 'numberLinks').getEngine());
      this.numberLinksValue = new NumberLinks({
        get: (id) => cache.hGet('chatwoot', id),
        set: (id, link) => cache.hSet('chatwoot', id, link),
        seed: async (id) => {
          const row = await this.prismaRepository.instance.findUnique({
            where: { id },
            select: { ownerJid: true, createdAt: true, updatedAt: true, Chatwoot: { select: { createdAt: true } } },
          });
          const since = [row?.createdAt, row?.Chatwoot?.createdAt].map((date) => date?.getTime());
          if (!row?.ownerJid || !row.updatedAt || since.some((time) => !time)) return null;
          const firstAt = Math.floor(Math.max(...since) / 1000);
          return { firstAt, lastAt: Math.max(firstAt, Math.floor(row.updatedAt.getTime() / 1000)) };
        },
      });
    }
    return this.numberLinksValue;
  }

  private numberLinksTimer: NodeJS.Timeout | null = null;
  private startNumberLinks() {
    if (this.numberLinksTimer) return;
    this.numberLinksTimer = setInterval(() => {
      for (const instance of Object.values(this.waMonitor.waInstances) as any[])
        if (instance?.connectionStatus?.state === 'open' && instance.instanceId && instance.localChatwoot?.enabled)
          void this.numberLinks.beat(instance.instanceId).catch(() => undefined);
    }, 60_000);
    this.numberLinksTimer.unref?.();
  }

  private async deliverQueuedHistory(item: InboundDelivery) {
    const instance: InstanceDto = { instanceId: item.instanceId, instanceName: item.instanceName };
    const native = await this.prismaRepository.instance.findUnique({
      where: { id: item.instanceId },
      select: { name: true },
    });
    const provider = await this.prismaRepository.chatwoot.findUnique({ where: { instanceId: item.instanceId } });
    if (
      !native ||
      native.name !== item.instanceName ||
      !provider?.enabled ||
      !mayGoHistoryWay(
        provider,
        provider.importMessages ? null : await this.numberLinks.get(item.instanceId),
        Number((item.payload as any).messageTimestamp),
      ) ||
      provider.id !== item.providerId ||
      this.inboundProviderFingerprint(provider) !== item.providerFingerprint
    )
      throw new Error('InboundRouteNotReady');
    if (
      inboundDeliveryId(item.instanceId, item.payload) !== item.id ||
      !inboundLedgerPayloadIntact(item.payload, item.payloadHash)
    )
      throw new Error('InboundStoredSourceChanged');
    if (isInboundTransportOnly(item.payload)) throw new Error('InboundTransportOnly');
    const sources = inboundSourceCandidates(
      await this.prismaRepository.message.findMany({
        where: {
          instanceId: item.instanceId,
          AND: [
            { key: { path: ['id'], equals: item.sourceId.slice(5) } },
            { key: { path: ['remoteJid'], equals: item.peer } },
            { key: { path: ['fromMe'], equals: item.fromMe } },
          ],
        },
        take: NATIVE_COPY_QUERY_LIMIT,
      }),
      item.payload,
    );
    if (!sources.length) {
      // Same rule as the live lane: a blank copy whose key holds only a reaction
      // has nothing to import and must not retry for ever.
      const underKey = (await this.prismaRepository.message.findMany({
        where: { instanceId: item.instanceId, key: { path: ['id'], equals: item.sourceId.slice(5) } },
        select: { messageType: true, message: true },
        take: NATIVE_COPY_QUERY_LIMIT,
      })) as unknown as Record<string, any>[];
      if (isBlankReactionTwin(item.payload, underKey)) throw new Error('InboundTransportOnly');
      throw new Error('InboundNativeSourceUnavailable');
    }
    const resolved = resolveInboundNativeBody(sources, item.payload);
    // The resolved body is in the persisted (base64) byte encoding, while the
    // frozen payload is not: match the native row by encoding-insensitive identity.
    const identity = inboundSourceIdentityHash(resolved);
    const source = sources.find((row) => inboundSourceIdentityHash(row) === identity);
    if (!source) throw new Error('InboundNativeSourceAmbiguous');
    // An empty text copy (with or without a sender-key sidecar) carries no content.
    if (isInboundTransportOnly(source) || (isBlankNativeCopy(source) && isBlankNativeCopy(item.payload)))
      throw new Error('InboundTransportOnly');
    const settings = await this.prismaRepository.setting.findUnique({ where: { instanceId: item.instanceId } });
    const normalized = await normalizeStoredHistoryMessages(
      [source],
      [source],
      (lid) => this.resolvePhoneJidForLid(instance, lid),
      { retainProviderAliases: true, includeGroups: !settings?.groupsIgnore, includeUnresolvedLids: true },
    );
    if (
      normalized.messages.length !== 1 ||
      ignoresHistoryPeer(provider, source, settings?.groupsIgnore) ||
      ignoresHistoryPeer(provider, normalized.messages[0], settings?.groupsIgnore)
    )
      throw new Error('InboundHistoryRouteIgnored');
    const inbox = await this.getStoredHistoryRecoveryInbox(provider);
    if (
      !inbox ||
      (item.inboxId !== null && item.inboxId !== Number(inbox.id)) ||
      !(await this.inboundStore.bindInbox(item.id, item.leaseOwner, Number(inbox.id)))
    )
      throw new Error('InboundDestinationChanged');
    // Our own message that only the phone shows opens no new chat.
    if (item.fromMe && isPhoneOnly(source)) {
      const chat = await this.pgClient.query(
        `SELECT 1 FROM provider_conversation_bindings
         WHERE account_id=$1 AND inbox_id=$2 AND provider='whatsapp' AND peer=ANY($3::text[]) LIMIT 1`,
        [Number(provider.accountId), Number(inbox.id), [item.peer, (normalized.messages[0].key as any).remoteJid]],
      );
      if (!chat.rows.length) throw new Error('InboundHistoryRouteIgnored');
    }
    const destination = historyRecoveryDestination(provider.accountId, inbox.id);
    // The existing v2 importer proves identity/content and physical media, and
    // uses silent historical writes. Never route this through live callbacks.
    const result = await this.syncStoredHistoryRecoveryBatch(
      instance,
      {
        contractVersion: '2026-08-28',
        dryRun: false,
        scope: item.peer.endsWith('@g.us') ? 'groups' : 'direct',
        unresolvedLidMode: 'provisional',
        refreshLidMappings: false,
        recoveryMode: 'standard',
        expectedDestinationKey: destination.destinationKey,
        expectedInboxId: inbox.id,
        messages: [
          {
            sourceId: item.sourceId,
            message: source as unknown as Record<string, unknown>,
            expectedDirection: item.fromMe ? 'outgoing' : 'incoming',
          },
        ],
      },
      true,
    );
    const binding = result.nativeBindings[0];
    if (
      result.skippedMessages ||
      result.placeholderMessages ||
      result.outcomes.length !== 1 ||
      !['existing', 'imported'].includes(result.outcomes[0].status) ||
      result.outcomes[0].sourceId !== item.sourceId ||
      result.nativeBindings.length !== 1 ||
      binding.sourceId !== item.sourceId ||
      !['bound', 'existing'].includes(binding.status)
    )
      throw new Error('InboundHistoryOutcomeUnconfirmed');
    await this.verifyQueuedHistoryDestination(
      messageKindAsText(normalized.messages[0]),
      instance,
      provider,
      inbox.id,
      binding,
      result.outcomes[0].status === 'existing',
    );
    const fresh = await this.prismaRepository.message.findUnique({ where: { id: source.id } });
    if (
      !fresh ||
      inboundPayloadHash(fresh) !== inboundPayloadHash(source) ||
      fresh.chatwootMessageId !== binding.messageId ||
      fresh.chatwootInboxId !== inbox.id ||
      fresh.chatwootConversationId !== binding.conversationId
    )
      throw new Error('InboundNativePointerContradiction');
    return { id: binding.messageId, inbox_id: inbox.id, conversation_id: binding.conversationId };
  }

  private async deliverQueuedInbound(item: InboundDelivery) {
    if (item.state === 'history_pending') return this.deliverQueuedHistory(item);
    const instance: InstanceDto = { instanceId: item.instanceId, instanceName: item.instanceName };
    const nativeInstance = await this.prismaRepository.instance.findUnique({
      where: { id: item.instanceId },
      select: { name: true },
    });
    const provider = await this.prismaRepository.chatwoot.findUnique({ where: { instanceId: item.instanceId } });
    const wa = this.waMonitor.waInstances[item.instanceName];
    if (
      !nativeInstance ||
      nativeInstance.name !== item.instanceName ||
      !provider?.enabled ||
      provider.id !== item.providerId ||
      this.inboundProviderFingerprint(provider) !== item.providerFingerprint ||
      wa?.connectionStatus?.state !== 'open'
    )
      throw new Error('InboundRouteNotReady');
    if (
      inboundDeliveryId(item.instanceId, item.payload) !== item.id ||
      !inboundLedgerPayloadIntact(item.payload, item.payloadHash)
    )
      throw new Error('InboundStoredSourceChanged');
    if (isInboundTransportOnly(item.payload)) throw new Error('InboundTransportOnly');
    const sources = inboundSourceCandidates(
      await this.prismaRepository.message.findMany({
        where: {
          instanceId: item.instanceId,
          AND: [
            { key: { path: ['id'], equals: item.sourceId.slice(5) } },
            { key: { path: ['remoteJid'], equals: item.peer } },
            { key: { path: ['fromMe'], equals: item.fromMe } },
          ],
        },
        take: NATIVE_COPY_QUERY_LIMIT,
      }),
      item.payload,
    );
    // A native row that was never written (the upsert handler failed after the
    // ledger commit) leaves the frozen payload as the only source. A row that
    // exists under another peer/direction, or was removed, still refuses.
    if (sources.length === 0) {
      const underKey = (await this.prismaRepository.message.findMany({
        where: { instanceId: item.instanceId, key: { path: ['id'], equals: item.sourceId.slice(5) } },
        select: { messageType: true, message: true },
        take: NATIVE_COPY_QUERY_LIMIT,
      })) as unknown as Record<string, any>[];
      if (isBlankReactionTwin(item.payload, underKey)) throw new Error('InboundTransportOnly');
      if (item.attempts > 0 && underKey.length !== 0) throw new Error('InboundNativeSourceUnavailable');
    }
    const nativeSnapshot = inboundNativeSnapshot(sources);
    const body = JSON.parse(JSON.stringify(resolveInboundNativeBody(sources, item.payload)));
    if (isInboundTransportOnly(body)) throw new Error('InboundTransportOnly');
    if (!this.isDurableLiveBody(body)) throw new Error('InboundNativePayloadUnavailable');
    const nativeHash = inboundPayloadHash(body);
    if (body.message?.ephemeralMessage?.message) body.message = body.message.ephemeralMessage.message;
    // An album child photo/video is delivered as its own media message, as the
    // stored-history importer already does (retainedHistoryDisplayBody).
    if (body.messageType === 'associatedChildMessage') {
      const display = retainedHistoryDisplayBody(body);
      body.messageType = retainedHistoryMedia(body).type;
      body.message = display;
    }
    const inbox = await this.getInbox(instance);
    const expected = inbox ? this.buildEvoRouteBinding(instance, provider, Number(inbox.id)) : null;
    if (
      !inbox ||
      !expected ||
      !chatwootEvoRouteBindingsEqual(this.inboxRouteBinding(inbox), expected) ||
      (item.inboxId !== null && item.inboxId !== Number(inbox.id)) ||
      !(await this.inboundStore.bindInbox(item.id, item.leaseOwner, Number(inbox.id)))
    )
      throw new Error('InboundDestinationChanged');
    if (busInstanceEnabled(instance.instanceName))
      return (await this.publishInboundToBus(item, body, provider, Number(inbox.id), expected, nativeHash)) as any;
    const conversationId = Number(await this.createConversation(instance, body));
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) throw new Error('InboundCanonicalUnavailable');
    const peer = toCanonicalHistoryJid(
      body.key.remoteJidAlt && isLidJid(body.key.remoteJid) ? body.key.remoteJidAlt : body.key.remoteJid,
    );
    const sourceHash = inboundPayloadHash(body);
    // An earlier attempt may have stamped the receiver row from the frozen
    // payload encoding (attempt 0 has no native row yet) or from the native row.
    const acceptedHashes = inboundAcceptedSourceHashes(
      body,
      item.payload,
      ...(item.payload.message?.ephemeralMessage?.message
        ? [{ ...item.payload, message: item.payload.message.ephemeralMessage.message }]
        : []),
      ...sources,
    );
    const sourceAliases = [item.sourceId, item.sourceId.slice(5)];
    const owners = async () =>
      (
        await this.pgClient.query(
          `SELECT m.id,m.inbox_id,m.message_type,m.private,m.content,m.content_attributes,m.source_id,
              extract(epoch from m.created_at)::double precision AS created_at_epoch,
              c.display_id AS conversation_id,c.account_id,ci.inbox_id AS ci_inbox_id,ci.contact_id AS ci_contact_id,
              c.contact_id,ct.account_id AS contact_account_id,ct.identifier,pb.provider,pb.peer,ci.source_id AS contact_inbox_source_id,
              (SELECT count(*)::integer FROM attachments a WHERE a.message_id=m.id) AS attachments
       FROM messages m LEFT JOIN conversations c ON c.id=m.conversation_id LEFT JOIN contacts ct ON ct.id=c.contact_id
       LEFT JOIN contact_inboxes ci ON ci.id=c.contact_inbox_id
       LEFT JOIN provider_conversation_bindings pb ON pb.conversation_id=c.id
       WHERE m.account_id=$1 AND m.inbox_id=$2 AND m.source_id=ANY($3::text[]) ORDER BY m.id LIMIT 3`,
          [item.accountId, Number(inbox.id), sourceAliases],
        )
      ).rows;
    let rendered = messageKindText(body.message) ?? (await this.getConversationMessage(body.message));
    if (rendered)
      rendered = rendered
        .replaceAll(/\*((?!\s)([^\n*]+?)(?<!\s))\*/g, '**$1**')
        .replaceAll(/_((?!\s)([^\n_]+?)(?<!\s))_/g, '*$1*')
        .replaceAll(/~((?!\s)([^\n~]+?)(?<!\s))~/g, '~~$1~~');
    if (peer.endsWith('@g.us')) {
      const mentions = extractChatwootIngressMentionJids(body);
      if (mentions.length && rendered) {
        const participants = await this.syncWhatsappGroupParticipants(instance, provider, conversationId, peer);
        rendered = formatIncomingWhatsappMentions(rendered, mentions, participants);
      }
    }
    // Set once the receiver row is proven to be this source in this route
    // (account, inbox, conversation, direction, peer). Content proof may still fail.
    type ReceiverLink = { id: number; inbox_id: number; conversation_id: number; contact_inbox_source_id: any };
    let identified = null as ReceiverLink | null;
    const confirm = async (rows: any[]) => {
      identified = null;
      if (rows.length !== 1) throw new Error('InboundReceiverSourceAmbiguous');
      const row = rows[0];
      let attributes = row.content_attributes;
      if (typeof attributes === 'string') {
        try {
          attributes = JSON.parse(attributes);
        } catch {
          throw new Error('InboundReceiverMetadataInvalid');
        }
      }
      if (
        Number(row.account_id) !== item.accountId ||
        Number(row.inbox_id) !== Number(inbox.id) ||
        Number(row.conversation_id) !== conversationId ||
        row.private !== false ||
        Number(row.message_type) !== (item.fromMe ? 1 : 0) ||
        Number(row.ci_inbox_id) !== Number(inbox.id) ||
        Number(row.ci_contact_id) !== Number(row.contact_id) ||
        row.provider !== 'whatsapp' ||
        row.peer !== peer ||
        Number(row.contact_account_id) !== item.accountId ||
        (peer.endsWith('@g.us') && row.identifier !== peer)
      )
        throw new Error('InboundReceiverIdentityMismatch');
      identified = {
        id: Number(row.id),
        inbox_id: Number(row.inbox_id),
        conversation_id: Number(row.conversation_id),
        contact_inbox_source_id: row.contact_inbox_source_id,
      };
      const isMedia = this.isMediaMessage(body.message);
      if (attributes?.deleted === true || attributes?.message_deleted === true)
        throw new Error('InboundReceiverDeleted');
      // A media message delivered without its file: no attachment, exact placeholder text.
      const placeholder = isMedia ? mediaUnavailableContent(rendered, body.message) : null;
      const mediaUnavailable =
        placeholder !== null && Number(row.attachments) === 0 && (row.content || '') === placeholder;
      if (isMedia && Number(row.attachments) < 1 && !mediaUnavailable)
        throw new Error('InboundReceiverMediaUnconfirmed');
      const sameContent = mediaUnavailable || (row.content || '') === (rendered || '');
      const sameLegacyContent =
        !sameContent &&
        peer.endsWith('@g.us') &&
        !item.fromMe &&
        (row.content || '') === legacyWhatsappGroupContent(body, rendered, i18next.t('cw.contactMessage.contact'));
      if (!sameContent && !sameLegacyContent) throw new Error('InboundReceiverContentChanged');
      if (
        !acceptedHashes.has(attributes?.we_digital_ingress?.source_payload_sha256) &&
        (attributes?.we_digital_ingress?.source_payload_sha256 != null || isMedia || typeof rendered !== 'string')
      ) {
        if (!isMedia || mediaUnavailable) throw new Error('InboundReceiverPayloadUnconfirmed');
        const projected = await inboundHistoryDocumentProjection(body, item.payload);
        const history = attributes?.provider_history_native;
        const replies = await this.getReplyToIds(body, instance);
        if (
          inboundPayloadHash(projected) !== attributes?.we_digital_ingress?.source_payload_sha256 ||
          !chatwootEvoRouteBindingsEqual(attributes?.we_digital_ingress?.route, expected) ||
          attributes?.we_digital_ingress?.provider !== 'evo_whatsapp' ||
          attributes?.we_digital_ingress?.scope !== (peer.endsWith('@g.us') ? 'group' : 'direct') ||
          attributes?.we_digital_ingress?.from_me !== item.fromMe ||
          attributes?.we_digital_ingress?.direction !== (item.fromMe ? 'outbound' : 'inbound') ||
          history?.message_id !== body.id ||
          history?.from_me !== item.fromMe ||
          history?.remote_jid !== peer ||
          history?.participant !== (projected.key.participant ?? projected.participant ?? null) ||
          history?.participant_alt !== (projected.key.participantAlt ?? null) ||
          history?.push_name !== (projected.pushName ?? null) ||
          Number(row.created_at_epoch) !== body.messageTimestamp ||
          attributes?.external_created_at !== body.messageTimestamp ||
          ['in_reply_to', 'in_reply_to_external_id', 'quote_text'].some(
            (field) => (attributes?.[field] ?? null) !== (replies[field] ?? null),
          )
        )
          throw new Error('InboundReceiverPayloadUnconfirmed');
        // Performs the existing authenticated full-storage SHA/length verification;
        // attachment count or native-reported fileLength alone cannot satisfy it.
        const verified = await this.assertTaggedHistoryMediaStored(
          [projected as MessageModel],
          instance,
          provider,
          Number(inbox.id),
          new Set([item.sourceId]),
        );
        if (!verified.has(item.sourceId)) throw new Error('InboundReceiverMediaUnconfirmed');
        const currentOwners = await owners();
        if (currentOwners.length !== 1 || !isDeepStrictEqual(currentOwners[0], row))
          throw new Error('InboundReceiverChangedDuringConfirmation');
      }
      return {
        id: Number(row.id),
        inbox_id: Number(row.inbox_id),
        conversation_id: Number(row.conversation_id),
        contact_inbox_source_id: row.contact_inbox_source_id,
        ...(mediaUnavailable ? { media_unavailable: true } : {}),
      };
    };
    // Writes the Chatwoot pointers onto the native rows of this exact source (CAS per row).
    const link = async (ack: ReceiverLink) => {
      const after = inboundSourceCandidates(
        await this.prismaRepository.message.findMany({
          where: {
            instanceId: item.instanceId,
            AND: [
              { key: { path: ['id'], equals: item.sourceId.slice(5) } },
              { key: { path: ['remoteJid'], equals: item.peer } },
              { key: { path: ['fromMe'], equals: item.fromMe } },
            ],
          },
          take: NATIVE_COPY_QUERY_LIMIT,
        }),
        item.payload,
      );
      if (after.length > MAX_NATIVE_COPIES || inboundNativeSnapshot(after) !== nativeSnapshot)
        throw new Error('InboundNativeSourceChangedDuringDelivery');
      for (const source of after) {
        if (
          (source.chatwootMessageId !== null && source.chatwootMessageId !== ack.id) ||
          (source.chatwootInboxId !== null && source.chatwootInboxId !== ack.inbox_id) ||
          (source.chatwootConversationId !== null && source.chatwootConversationId !== ack.conversation_id)
        )
          throw new Error('InboundNativePointerContradiction');
        const updated = await this.prismaRepository.message.updateMany({
          where: {
            id: source.id,
            instanceId: item.instanceId,
            key: { equals: source.key },
            message: { equals: source.message },
            contextInfo: { equals: source.contextInfo ?? Prisma.AnyNull },
            messageType: source.messageType,
            messageTimestamp: source.messageTimestamp,
            pushName: source.pushName,
            participant: source.participant,
            chatwootMessageId: source.chatwootMessageId,
            chatwootInboxId: source.chatwootInboxId,
            chatwootConversationId: source.chatwootConversationId,
            chatwootContactInboxSourceId: source.chatwootContactInboxSourceId,
          },
          data: {
            chatwootMessageId: ack.id,
            chatwootInboxId: ack.inbox_id,
            chatwootConversationId: ack.conversation_id,
            chatwootContactInboxSourceId: ack.contact_inbox_source_id,
          },
        });
        if (updated.count !== 1) throw new Error('InboundNativeVersionChanged');
      }
    };
    // Fast path: the receiver itself returns the existing message for a replayed
    // (inbox_id, source_id), so the pre-POST owner read is skipped. Any earlier
    // receiver-side refusal or unconfirmed outcome goes back to the verified path.
    // Only a first attempt takes it: every retry reads receiver owners first,
    // so an existing message is confirmed instead of being POSTed again.
    const idempotent =
      item.attempts === 0 && !item.lastErrorClass && (await this.receiverIdempotent(provider, Number(inbox.id)));
    return (async () => {
      const before = idempotent ? [] : await owners();
      let ack;
      if (before.length) {
        try {
          ack = await confirm(before);
        } catch (error) {
          // The same inbox already owns exactly this source with the right identity
          // (account, inbox, routed conversation, direction, peer), but its content
          // or payload stamp cannot be proven. Never POST again; close it visibly.
          if (error instanceof Error && inboundPresentUnverifiedClasses.has(error.message)) {
            // Still never POSTed again, but the found message is linked: quotes,
            // edits, deletes and reactions resolve it by its Chatwoot id.
            const found = identified as ReceiverLink | null;
            if (found) await link(found).catch(() => undefined);
            throw new Error('InboundReceiverPresentUnverified');
          }
          throw error;
        }
      } else {
        this.durableInboundBodies.add(body);
        if (!item.fromMe)
          this.inboundCanonicalContexts.set(body, {
            instanceId: item.instanceId,
            instanceName: item.instanceName,
            providerFingerprint: item.providerFingerprint,
            accountId: item.accountId,
            inboxId: Number(inbox.id),
            peer,
            sourceId: item.sourceId,
            sourceHash,
            conversationId,
            routeBinding: expected,
          });
        let sent;
        this.inboundMediaFallbacks.set(body, { attempts: item.attempts, used: false });
        try {
          sent = await this.processWhatsappEvent('messages.upsert', instance, body);
        } catch (error) {
          throw inboundReceiverHttpError(error) ?? error;
        } finally {
          this.inboundCanonicalContexts.delete(body);
          this.durableInboundBodies.delete(body);
          this.inboundMediaFallbacks.delete(body);
        }
        if (!sent?.id) throw new Error('InboundReceiverOutcomeUnconfirmed');
        ack = await confirm(await owners());
        if (Number(sent.id) !== ack.id) throw new Error('InboundReceiverAckMismatch');
      }
      await link(ack);
      return { ...ack, native_source_hash: nativeHash, receiver_path: idempotent ? 'idempotent' : 'verified' };
    })();
  }

  private static busClient(observe: (event: string, fields: Record<string, unknown>) => void): ChatwootBus {
    ChatwootService.bus ??= new ChatwootBus(process.env.CHATWOOT_BUS_URL, observe);
    return ChatwootService.bus;
  }

  private busObserve = (event: string, fields: Record<string, unknown>) =>
    this.logger.info(JSON.stringify({ event, ...fields }));

  // One outcome consumer per process (every channel builds its own service).
  private startBusOutcomes() {
    if (ChatwootService.busOutcomesStarted) return;
    ChatwootService.busOutcomesStarted = true;
    const bus = ChatwootService.busClient(this.busObserve);
    const forever = (name: string, run: () => Promise<void>) =>
      void (async () => {
        for (;;) {
          try {
            await run();
            return;
          } catch (error) {
            this.busObserve('chatwoot_bus_consumer_restart', { name, errorClass: (error as Error)?.name || 'Error' });
            await new Promise((resolve) => setTimeout(resolve, 1_000));
          }
        }
      })();
    forever('outcomes', () => bus.consumeOutcomes((status, outcome) => this.applyBusOutcome(status, outcome)));
    void bus
      .serve(
        { name: 'evo-provider', version: '1.0.0', description: 'EVO WhatsApp provider calls', queue: 'evo-provider' },
        'webhook',
        'rpc.evo.*.webhook',
        (subject, body, headers) => this.receiveBusRpc(subject, body, headers),
      )
      .then(() => this.busObserve('chatwoot_bus_rpc_serving', { subject: 'rpc.evo.*.webhook' }))
      .catch((error) => this.busObserve('chatwoot_bus_rpc_failed', { errorClass: (error as Error)?.name || 'Error' }));
    if (this.configService.get<Chatwoot>('CHATWOOT').OUTBOUND_ASYNC_ENABLED)
      forever('outbound', () =>
        bus.consume('CW_OUT', BUS_OUTBOUND_CONSUMER, ['cw.out.evo.>'], (subject, body) =>
          this.receiveBusOutbound(subject, body),
        ),
      );
  }

  // Chatwoot -> EVO synchronous call (edit/delete/reaction/mute/pin/archive
  // probe, avatar request): the same body the signed HTTP webhook carries,
  // answered with the same response object.
  private async receiveBusRpc(subject: string, body: any, headers: { get(key: string): string } | undefined) {
    const instanceId = subject.split('.')[2];
    const instance = await this.prismaRepository.instance.findUnique({
      where: { id: instanceId },
      select: { id: true, name: true },
    });
    const provider = instance
      ? await this.prismaRepository.chatwoot.findUnique({ where: { instanceId: instance.id } })
      : null;
    if (!instance || !provider?.enabled)
      throw Object.assign(new Error('Chatwoot route is unavailable'), {
        status: 404,
        body: { error: 'route_unavailable' },
      });
    // The same peer allowlist as outbound sends (canary / lab guard): a probe
    // acts on the chat of its conversation. Avatar requests carry no chat.
    if (body?.conversation && !busOutboundPeerAllowed(chatwootOutboundDestination(body.conversation)))
      throw Object.assign(new Error('Chat is outside the bus allowlist'), {
        status: 403,
        body: { error: 'peer_not_allowed' },
      });
    const started = Date.now();
    const result = await this.receiveWebhook(
      { instanceName: instance.name, instanceId: instance.id } as InstanceDto,
      body,
      {
        deliveryId: headers?.get('Chatwoot-Delivery') || randomUUID(),
        timestampSeconds: Math.floor(Date.now() / 1000),
        receivedAt: new Date(),
        routeInstanceId: instance.id,
        routeProviderId: provider.id,
      },
    );
    this.busObserve('chatwoot_bus_rpc_answered', { instanceId, webhookEvent: body?.event, ms: Date.now() - started });
    return result;
  }

  // Chatwoot -> WhatsApp over the bus: the frozen outbox payload enters the
  // same receiveWebhook path as the signed HTTP webhook. NATS credentials and
  // subject permissions replace the HMAC; the route comes from the subject.
  private async receiveBusOutbound(subject: string, body: any) {
    const instanceId = subject.split('.')[3];
    const deliveryId = typeof body?.delivery_id === 'string' ? body.delivery_id : '';
    if (!instanceId || !deliveryId || !body?.payload) throw new Error('ChatwootBusOutboundInvalid');
    const instance = await this.prismaRepository.instance.findUnique({
      where: { id: instanceId },
      select: { id: true, name: true },
    });
    const provider = instance
      ? await this.prismaRepository.chatwoot.findUnique({ where: { instanceId: instance.id } })
      : null;
    if (!instance || !provider?.enabled) {
      this.busObserve('chatwoot_bus_outbound_unroutable', { instanceId, deliveryId });
      return;
    }
    const missing = busOutboundMissingId(body.payload);
    if (missing) {
      // Retrying the same body can never send it: mark the Chatwoot message
      // failed (when its conversation can still be found) and drop the event.
      const marked = await this.failInvalidBusOutbound(instance, provider, body.payload).catch(() => false);
      this.logger.warn(
        JSON.stringify({
          event: 'chatwoot_bus_outbound_invalid',
          instanceId,
          deliveryId,
          missing,
          messageId: Number(body.payload?.id) || null,
          markedFailed: marked,
        }),
      );
      throw busTerminalError(`Chatwoot outbound event without ${missing} id`);
    }
    const peer = chatwootOutboundDestination(body.payload?.conversation);
    if (!busOutboundPeerAllowed(peer)) {
      this.busObserve('chatwoot_bus_outbound_peer_blocked', { instanceId, deliveryId });
      return;
    }
    const started = Date.now();
    if (busFreshSendEnabled()) this.rememberBusFreshDelivery(deliveryId);
    const result = await this.receiveWebhook(
      { instanceName: instance.name, instanceId: instance.id } as InstanceDto,
      body.payload,
      {
        deliveryId,
        timestampSeconds: Math.floor(Date.now() / 1000),
        receivedAt: new Date(),
        routeInstanceId: instance.id,
        routeProviderId: provider.id,
      },
    );
    this.busObserve('chatwoot_bus_outbound_admitted', {
      instanceId,
      deliveryId,
      accepted: Boolean((result as any)?.accepted),
      admitMs: Date.now() - started,
      busLatencyMs: body.published_at ? Math.round(Date.now() - body.published_at * 1000) : null,
    });
  }

  // Bus delivery of one ledger row: processWhatsappEvent renders it exactly as
  // the HTTP path would (text, mentions, reply ids, ingress stamp, media and
  // its unavailable fallback); the capture replaces its Chatwoot calls. The
  // envelope then carries everything Chatwoot needs to resolve the contact,
  // conversation and message in one transaction.
  private async publishInboundToBus(
    item: InboundDelivery,
    body: any,
    provider: ChatwootModel,
    inboxId: number,
    binding: ChatwootEvoRouteBinding,
    nativeHash: string,
  ): Promise<typeof INBOUND_BUS_PUBLISHED> {
    const started = Date.now();
    const instance: InstanceDto = { instanceId: item.instanceId, instanceName: item.instanceName };
    const remoteJid: string = body.key.remoteJid;
    const isGroup = isGroupJid(remoteJid);
    const { peer, aliases } = await this.busPeer(instance, body.key);

    const capture: BusCapture = {};
    this.busCaptures.set(body, capture);
    this.durableInboundBodies.add(body);
    this.inboundMediaFallbacks.set(body, { attempts: item.attempts, used: false });
    try {
      await this.processWhatsappEvent('messages.upsert', instance, body);
    } finally {
      this.busCaptures.delete(body);
      this.durableInboundBodies.delete(body);
      this.inboundMediaFallbacks.delete(body);
    }
    if (!capture.message) throw new Error('InboundReceiverOutcomeUnconfirmed');
    const rendered = Date.now();

    let attachments: BusMediaRef[] = [];
    let mediaUnavailableText: string | null = null;
    if (capture.file) {
      const contentType =
        mediaContentType(capture.file.contentType) ||
        mimeTypes.lookup(capture.file.fileName) ||
        'application/octet-stream';
      attachments = [
        await ChatwootService.busClient(this.busObserve).putMedia(
          `${item.instanceId}/${body.key.id}`,
          capture.file.bytes,
          capture.file.fileName,
          contentType,
        ),
      ];
      mediaUnavailableText = mediaUnavailableContent(capture.message.content, body.message);
    }

    let peerName = incomingWhatsappName(body) ?? null;
    if (!isGroup && !peerName) {
      const stored = await this.prismaRepository.contact.findFirst({
        where: { instanceId: provider.instanceId, remoteJid: peer },
        select: { pushName: true },
      });
      peerName = whatsappContactName(stored?.pushName) ?? null;
    }
    const participantJid: string | undefined = body.key.participant;
    const participant =
      isGroup && !body.key.fromMe && participantJid
        ? {
            jid:
              isLidJid(participantJid) && isPhoneJid(body.key.participantAlt)
                ? body.key.participantAlt
                : participantJid,
            name: whatsappContactName(body.pushName) ?? null,
          }
        : null;
    let groupParticipants: unknown[] | null = null;
    if (isGroup) {
      const rosterKey = `${item.instanceId}|${peer}`;
      const sentAt = ChatwootService.busRosterSentAt.get(rosterKey) ?? 0;
      if (Date.now() - sentAt > BUS_ROSTER_RESEND_MS) {
        groupParticipants = await this.localGroupParticipants(instance, peer);
        if (groupParticipants.length) ChatwootService.busRosterSentAt.set(rosterKey, Date.now());
        else groupParticipants = null;
      }
    }

    const envelope: BusEnvelope = {
      v: BUS_ENVELOPE_VERSION,
      event_id: item.id,
      provider: 'evo_whatsapp',
      kind: 'message',
      occurred_at: Number(body.messageTimestamp) || Date.now() / 1000,
      route: {
        account_id: Number(provider.accountId),
        inbox_id: inboxId,
        instance_id: item.instanceId,
        instance_name: item.instanceName,
        binding,
      },
      payload: {
        source_id: item.sourceId,
        from_me: item.fromMe,
        peer,
        aliases,
        peer_name: peerName,
        group_subject: isGroup ? await this.busGroupSubject(instance, peer) : null,
        participant,
        conversation_pending: Boolean(provider.conversationPending),
        label: provider.nameInbox || null,
        content: capture.message.content,
        content_attributes: capture.message.content_attributes,
        attachments,
        media_unavailable_content: mediaUnavailableText,
        group_participants: groupParticipants,
        native_source_hash: nativeHash,
      },
    };
    const published = await ChatwootService.busClient(this.busObserve).publish(
      busSubject(item.instanceId, peer),
      envelope,
    );
    this.busObserve('chatwoot_inbound_published', {
      instanceId: item.instanceId,
      seq: published.seq,
      duplicate: published.duplicate,
      attempts: item.attempts + 1,
      renderMs: rendered - started,
      publishMs: Date.now() - rendered,
      media: attachments.length > 0,
    });
    return INBOUND_BUS_PUBLISHED;
  }

  // The canonical chat peer, exactly as createConversation resolves it (LID ->
  // phone JID when known; may set key.remoteJidAlt). Every event of one chat
  // uses it, so messages, reactions and edits share one ordered partition.
  private async busPeer(instance: InstanceDto, key: any): Promise<{ peer: string; aliases: string[] }> {
    const remoteJid: string = key.remoteJid;
    const isGroup = isGroupJid(remoteJid);
    const isDirectLid = !isGroup && (key.addressingMode === 'lid' || isLidJid(remoteJid));
    let phoneJid: string | undefined = isDirectLid
      ? typeof key.remoteJidAlt === 'string'
        ? key.remoteJidAlt
        : undefined
      : remoteJid;
    if (isDirectLid && !isPhoneJid(phoneJid)) {
      const lid = isLidJid(remoteJid) ? remoteJid : phoneJid;
      const wa = this.waMonitor.waInstances[instance.instanceName];
      const resolved = lid && wa?.resolvePhoneJidForLid ? await wa.resolvePhoneJidForLid(lid) : null;
      if (isPhoneJid(resolved)) {
        phoneJid = resolved;
        key.remoteJidAlt = resolved;
      } else if (isLidJid(lid)) phoneJid = toCanonicalHistoryJid(lid);
      else throw new Error('InboundCanonicalUnavailable');
    }
    const peer = toCanonicalHistoryJid(phoneJid);
    const remoteLid = isLidJid(remoteJid) ? toCanonicalHistoryJid(remoteJid) : null;
    return { peer, aliases: remoteLid && remoteLid !== peer && isPhoneJid(peer) ? [remoteLid] : [] };
  }

  // Reactions and edits on the bus (no ledger row): a failed publish returns
  // false and the caller keeps the HTTP path, so nothing is lost when NATS is down.
  private async publishProviderEventToBus(
    instance: InstanceDto,
    provider: ChatwootModel,
    key: any,
    kind: 'reaction' | 'edit',
    eventId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      const inbox = await this.getInbox(instance);
      if (!inbox) return false;
      const { peer } = await this.busPeer(instance, key);
      const envelope: BusEnvelope = {
        v: BUS_ENVELOPE_VERSION,
        event_id: eventId,
        provider: 'evo_whatsapp',
        kind,
        occurred_at: Date.now() / 1000,
        route: {
          account_id: Number(provider.accountId),
          inbox_id: Number(inbox.id),
          instance_id: instance.instanceId,
          instance_name: instance.instanceName,
          binding: this.buildEvoRouteBinding(instance, provider, Number(inbox.id)),
        },
        payload: { peer, ...payload },
      };
      const published = await ChatwootService.busClient(this.busObserve).publish(
        busSubject(instance.instanceId, peer),
        envelope,
      );
      this.busObserve('chatwoot_bus_event_published', { kind, instanceId: instance.instanceId, seq: published.seq });
      return true;
    } catch (error) {
      this.busObserve('chatwoot_bus_publish_failed', { kind, errorClass: (error as Error)?.name || 'Error' });
      return false;
    }
  }

  // Participant snapshot from the local WhatsApp store, never written to Chatwoot here.
  private async localGroupParticipants(instance: InstanceDto, groupJid: string) {
    try {
      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      if (!waInstance?.findParticipants) return [];
      const groupParticipants = await waInstance.findParticipants({ groupJid });
      return buildWhatsappGroupParticipantSnapshots(groupParticipants?.participants || []);
    } catch {
      return [];
    }
  }

  private static readonly busGroupSubjects = new Map<string, { at: number; subject: string | null }>();
  private async busGroupSubject(instance: InstanceDto, groupJid: string): Promise<string | null> {
    const key = `${instance.instanceName}|${groupJid}`;
    const cached = ChatwootService.busGroupSubjects.get(key);
    if (cached && Date.now() - cached.at < 6 * 3_600_000) return cached.subject;
    let subject: string | null = null;
    try {
      subject =
        (await this.waMonitor.waInstances[instance.instanceName]?.client?.groupMetadata(groupJid))?.subject ?? null;
    } catch {
      subject = null;
    }
    if (ChatwootService.busGroupSubjects.size > 5_000) ChatwootService.busGroupSubjects.clear();
    ChatwootService.busGroupSubjects.set(key, { at: Date.now(), subject });
    return subject;
  }

  // Chatwoot's outcome for a published ledger row: link the native rows to the
  // Chatwoot message (quotes, edits, deletes and reactions resolve through it)
  // and close the row.
  private async applyBusOutcome(status: 'ingested' | 'failed', outcome: BusOutcome) {
    if (outcome.kind !== 'message') {
      if (status === 'failed')
        this.logger.warn(
          JSON.stringify({ event: 'chatwoot_bus_event_failed', kind: outcome.kind, errorCode: outcome.error_code }),
        );
      return;
    }
    const row = (await (this.prismaRepository as any).chatwootInboundDelivery.findUnique({
      where: { id: outcome.event_id },
    })) as InboundDelivery | null;
    if (!row) return;
    if (status === 'failed') {
      await this.inboundStore.failPublished(row.id, 'failed', `Bus:${outcome.error_code ?? 'unknown'}`);
      this.logger.error(
        JSON.stringify({
          event: 'chatwoot_inbound_failed',
          instanceId: row.instanceId,
          errorClass: outcome.error_code,
          lane: 'bus',
        }),
      );
      return;
    }
    const ack = {
      id: Number(outcome.message_id),
      inbox_id: Number(outcome.inbox_id),
      conversation_id: Number(outcome.conversation_id),
      contact_inbox_source_id: outcome.contact_inbox_source_id ?? null,
    };
    if (![ack.id, ack.inbox_id, ack.conversation_id].every((v) => Number.isSafeInteger(v) && v > 0)) {
      // Never loop on it: the ledger row stays pending and its republish
      // returns a complete already_present outcome.
      this.logger.warn(
        JSON.stringify({ event: 'chatwoot_bus_outcome_incomplete', eventId: row.id, outcome: outcome.outcome }),
      );
      return;
    }
    const found = await linkBusNativeRows(this.prismaRepository, row, ack);
    const confirmed = await this.inboundStore.confirmPublished(row.id, {
      ...ack,
      receiver_path: 'bus',
      outcome: outcome.outcome,
    } as any);
    // The native row can be stored between the look above and the confirmation; one
    // stored after it links itself (linkStoredRowToConfirmedDelivery).
    if (!found) await linkBusNativeRows(this.prismaRepository, row, ack);
    if (!confirmed) return;
    const done = Date.now();
    const provider = Number((row.payload as any)?.messageTimestamp) * 1000;
    this.logger.info(
      JSON.stringify({
        event: 'chatwoot_inbound_confirmed',
        instanceId: row.instanceId,
        inboxId: ack.inbox_id,
        destinationId: ack.id,
        lane: 'bus',
        outcome: outcome.outcome,
        providerLatencyMs: provider ? Math.max(0, done - provider) : null,
        queueLatencyMs: row.createdAt ? Math.max(0, done - new Date(row.createdAt).getTime()) : null,
      }),
    );
  }

  private requestInboundConversation(instance: InstanceDto, provider: ChatwootModel, body: any): number | null {
    if (this.busCaptures?.has(body)) return BUS_CAPTURE_CONVERSATION;
    const context = this.inboundCanonicalContexts?.get(body);
    if (!context) return null;
    const peer = toCanonicalHistoryJid(
      body.key.remoteJidAlt && isLidJid(body.key.remoteJid) ? body.key.remoteJidAlt : body.key.remoteJid,
    );
    const binding = this.buildEvoRouteBinding(instance, provider, context.inboxId);
    if (
      !this.durableInboundBodies.has(body) ||
      body.key.fromMe !== false ||
      instance.instanceId !== context.instanceId ||
      instance.instanceName !== context.instanceName ||
      !provider.enabled ||
      Number(provider.accountId) !== context.accountId ||
      this.inboundProviderFingerprint(provider) !== context.providerFingerprint ||
      this.waMonitor.waInstances[instance.instanceName]?.connectionStatus?.state !== 'open' ||
      peer !== context.peer ||
      'WAID:' + body.key.id !== context.sourceId ||
      inboundPayloadHash(body) !== context.sourceHash ||
      !chatwootEvoRouteBindingsEqual(binding, context.routeBinding)
    )
      throw new Error('InboundRequestCanonicalChanged');
    return context.conversationId;
  }

  /**
   * Owner, 2026-11-25: a message deleted in WhatsApp (by the customer, or by
   * staff on the phone) stays in Chatwoot, marked deleted. Chatwoot only
   * soft-marks provider deletes, so this no longer depends on the upstream
   * CHATWOOT_MESSAGE_DELETE switch (off in prod, which dropped every revoke).
   * Throws only for retryable failures (the limiter retries them).
   */
  private async applyWhatsappProviderDelete(instance: InstanceDto, body: any) {
    if (!body?.key?.id) {
      this.logger.warn('message id not found');
      return;
    }

    // Cheap check on the plain row first: unmapped rows and rows already marked
    // (our own staff delete echoed back, a repeated revoke) end here.
    const row = await this.getMessageByKeyId(instance, body.key.id, body.key);
    const decision = providerDeleteFastPath(row);
    if (decision !== 'proceed') {
      if (decision === 'unmapped')
        this.logger.warn(
          JSON.stringify({ event: 'whatsapp_provider_delete_unmapped', instanceId: instance.instanceId }),
        );
      return;
    }

    const context = await this.clientCw(instance);
    if (!context) return;
    const { provider } = context;

    let message: MessageModel | null;
    try {
      message = await this.getNativeEventTarget(instance, body.key.id, body.key);
    } catch (error) {
      // The Chatwoot side of the binding is gone or ambiguous: nothing to mark,
      // and a retry would not change that.
      if (!/destination source is missing or ambiguous/.test(String((error as Error)?.message))) throw error;
      message = null;
    }
    if (!message?.chatwootMessageId || !message?.chatwootConversationId) {
      this.logger.warn(JSON.stringify({ event: 'whatsapp_provider_delete_unmapped', instanceId: instance.instanceId }));
      return;
    }

    await confirmProviderDeletionBeforeMarkingLocal({
      softDelete: () =>
        this.privilegedChatwootRequest(provider, {
          method: 'DELETE',
          path: `/api/v1/accounts/${provider.accountId}/conversations/${message.chatwootConversationId}/messages/${message.chatwootMessageId}`,
          data: { skip_native: true, provider_source: 'whatsapp' },
        }),
      // EVO keeps its row (content, quotes, the Chatwoot mapping) and only
      // marks it deleted, like DELETE_DATA.LOGICAL_MESSAGE_DELETE does.
      // updateMany: a row removed meanwhile is not an error (no P2025).
      markLocal: () =>
        this.prismaRepository.message.updateMany({
          where: { id: message.id },
          data: { key: markWhatsappKeyDeleted(message.key) as Prisma.InputJsonObject, status: 'DELETED' },
        }),
    });
    this.logger.info(
      JSON.stringify({
        event: 'whatsapp_provider_delete_marked',
        instanceId: instance.instanceId,
        fromMe: (message.key as WAMessageKey)?.fromMe === true,
      }),
    );
    return { message: 'deleted' };
  }

  private async processWhatsappEvent(event: string, instance: InstanceDto, body: any) {
    try {
      const waInstance = this.waMonitor.waInstances[instance.instanceName];

      if (!waInstance) {
        this.logger.warn('wa instance not found');
        return null;
      }

      if (
        (event === 'messages.upsert' || event === 'send.message') &&
        (await isChatwootOutboundEcho(body, (whatsappMessageId) =>
          isRetainedChatwootOutboundMessageId(this.prismaRepository, instance.instanceId, whatsappMessageId),
        ))
      ) {
        this.logger.info(
          JSON.stringify({ event: 'chatwoot_outbound_echo_suppressed', instanceId: instance.instanceId }),
        );
        return null;
      }

      const context = await this.clientCw(instance);

      if (!context) {
        this.logger.warn('client not found');
        return null;
      }
      const { provider } = context;

      if (event === 'chats.update') {
        await this.applyNativeChatwootMuteFromWhatsapp(instance, provider, body);
        return { message: 'ok' };
      }

      const ignoreJids = Array.isArray(provider.ignoreJids)
        ? provider.ignoreJids.filter((jid): jid is string => typeof jid === 'string')
        : [];
      if (ignoreJids.length > 0) {
        let ignoreGroups = false;
        let ignoreContacts = false;

        if (ignoreJids.includes('@g.us')) {
          ignoreGroups = true;
        }

        if (ignoreJids.includes('@s.whatsapp.net')) {
          ignoreContacts = true;
        }

        if (ignoreGroups && body?.key?.remoteJid.endsWith('@g.us')) {
          this.logger.warn('Ignoring message from group: ' + body?.key?.remoteJid);
          return;
        }

        if (ignoreContacts && body?.key?.remoteJid.endsWith('@s.whatsapp.net')) {
          this.logger.warn('Ignoring message from contact: ' + body?.key?.remoteJid);
          return;
        }

        if (ignoreJids.includes(body?.key?.remoteJid)) {
          this.logger.warn('Ignoring message from jid: ' + body?.key?.remoteJid);
          return;
        }
      }

      if (event === 'messages.upsert' || event === 'send.message') {
        this.logger.info(
          JSON.stringify({
            event: 'chatwoot_message_received',
            sourceEvent: event,
            instanceId: instance.instanceId,
            messageId: typeof body?.key?.id === 'string' ? body.key.id.slice(0, 100) : null,
            messageType: typeof body?.messageType === 'string' ? body.messageType.slice(0, 64) : null,
            fromMe: body?.key?.fromMe === true,
          }),
        );
        const clientSent = isChatwootLinkedClientSentEvent(event, body);
        if (body.key.remoteJid === 'status@broadcast') {
          return;
        }

        if (body.message?.ephemeralMessage?.message) {
          body.message = {
            ...body.message?.ephemeralMessage?.message,
          };
        }

        const kindText = messageKindText(body.message);
        const originalMessage = kindText ?? (await this.getConversationMessage(body.message));
        const bodyMessage = originalMessage
          ? originalMessage
              .replaceAll(/\*((?!\s)([^\n*]+?)(?<!\s))\*/g, '**$1**')
              .replaceAll(/_((?!\s)([^\n_]+?)(?<!\s))_/g, '*$1*')
              .replaceAll(/~((?!\s)([^\n~]+?)(?<!\s))~/g, '~~$1~~')
          : originalMessage;

        if (bodyMessage && bodyMessage.includes('/survey/responses/') && bodyMessage.includes('http')) {
          return;
        }

        const quotedId = extractWhatsappReplyStanzaId(body);

        let quotedMsg = null;

        if (quotedId)
          quotedMsg = await this.prismaRepository.message.findFirst({
            where: {
              instanceId: instance.instanceId,
              key: {
                path: ['id'],
                equals: quotedId,
              },
              chatwootMessageId: {
                not: null,
              },
            },
          });

        const isMedia = this.isMediaMessage(body.message);

        const adsMessage = this.getAdsMessage(body);

        const reactionMessage = this.getReactionMessage(body.message);
        if (
          reactionMessage?.key?.id &&
          body?.key?.id &&
          busInstanceEnabled(instance.instanceName) &&
          (await this.publishProviderEventToBus(
            instance,
            provider,
            { ...body.key, remoteJid: reactionMessage.key.remoteJid ?? body.key.remoteJid },
            'reaction',
            `WAREACT:${instance.instanceId}:${body.key.id}`,
            {
              target_key_id: reactionMessage.key.id,
              emoji: reactionMessage.text || '',
              ...buildWhatsappReactionActor(body),
            },
          ))
        )
          return { message: 'reaction_published' };
        const isInteractiveButtonMessage = !kindText && this.isInteractiveButtonMessage(body.messageType, body.message);

        if (!bodyMessage && !isMedia && !reactionMessage && !isInteractiveButtonMessage) {
          this.logger.warn(
            JSON.stringify({ event: 'chatwoot_message_kind_not_shown', messageType: body.messageType ?? null }),
          );
          return;
        }

        // A reaction references an existing original; it cannot create a group card.
        const getConversation =
          reactionMessage && isGroupJid(body.key.remoteJid)
            ? (
                await this.getNativeEventTarget(instance, reactionMessage.key.id, {
                  remoteJid: reactionMessage.key.remoteJid ?? body.key.remoteJid,
                  fromMe: reactionMessage.key.fromMe,
                })
              )?.chatwootConversationId
            : (this.requestInboundConversation(instance, provider, body) ??
              (await this.createConversation(instance, body)));

        if (!getConversation) {
          this.logger.warn('conversation not found');
          return;
        }

        const messageType = body.key.fromMe ? 'outgoing' : 'incoming';
        const isGroupMessage = body.key.remoteJid.includes('@g.us');
        let chatwootBodyMessage = bodyMessage;
        if (isGroupMessage && bodyMessage) {
          const mentionedJids = extractChatwootIngressMentionJids(body);
          if (mentionedJids.length > 0) {
            const participants = await this.syncWhatsappGroupParticipants(
              instance,
              provider,
              Number(getConversation),
              body.key.remoteJid,
            );
            chatwootBodyMessage = formatIncomingWhatsappMentions(bodyMessage, mentionedJids, participants);
          }
        }

        if (isMedia) {
          let downloadBase64: any;
          try {
            // The download normalizes media key fields in place; it must never
            // touch the delivered body, whose hash is the receiver stamp.
            downloadBase64 = await this.downloadInboundMedia(instance, body, waInstance);
            if (!downloadBase64?.base64) throw new Error('InboundNativeMediaUnavailable');
            if (this.durableInboundBodies.has(body)) {
              const native = nativeCachedMediaPayload(body);
              const bytes = Buffer.from(downloadBase64.base64, 'base64');
              if (bytes.length !== native.size || !createHash('sha256').update(bytes).digest().equals(native.digest))
                throw new Error('InboundNativeMediaBytesUnconfirmed');
            }
          } catch (error) {
            // Durable deliveries only: bytes that cannot be obtained definitively
            // (expired, undecryptable, refresh impossible) no longer hold the message.
            const fallback = this.inboundMediaFallbacks?.get(body);
            const kind = mediaFailureKind(error);
            const content = mediaUnavailableContent(isGroupMessage ? chatwootBodyMessage : bodyMessage, body.message);
            if (!fallback || !content || !deliverWithoutMedia(kind, fallback.attempts)) throw error;
            this.logger.warn(
              JSON.stringify({
                event: 'chatwoot_inbound_media_unavailable',
                instanceId: instance.instanceId,
                kind,
                attempts: fallback.attempts,
              }),
            );
            fallback.used = true;
            const send = await this.createMessage(
              instance,
              getConversation,
              content,
              messageType,
              false,
              [],
              body,
              'WAID:' + body.key.id,
              quotedMsg,
              clientSent,
            );
            if (!send) {
              this.logger.warn('message not sent');
              return;
            }
            return send;
          }

          let nameFile: string;
          const messageBody = body?.message[body?.messageType];
          const originalFilename =
            messageBody?.fileName || messageBody?.filename || messageBody?.message?.documentMessage?.fileName;
          if (originalFilename) {
            const parsedFile = path.parse(originalFilename);
            if (parsedFile.name && parsedFile.ext) {
              nameFile = `${parsedFile.name}-${Math.floor(Math.random() * (99 - 10 + 1) + 10)}${parsedFile.ext}`;
            }
          }

          if (!nameFile) {
            nameFile = `${Math.random().toString(36).substring(7)}.${mimeTypes.extension(downloadBase64.mimetype) || ''}`;
          }

          // HEIC/HEIF photos become JPEG so Chatwoot can preview them (C74). The
          // durable byte proof above already ran on the native bytes.
          const media = await heicMediaAsJpeg(
            {
              bytes: Buffer.from(downloadBase64.base64, 'base64'),
              fileName: nameFile,
              mimetype: downloadBase64.mimetype || messageBody?.mimetype,
            },
            (event, fields) =>
              this.logger[event.endsWith('failed') ? 'warn' : 'info'](
                JSON.stringify({ event, instanceId: instance.instanceId, ...fields }),
              ),
          );
          const fileData = media.bytes;
          nameFile = media.fileName;

          const fileStream = new Readable();
          fileStream._read = () => {};
          fileStream.push(fileData);
          fileStream.push(null);

          if (body.key.remoteJid.includes('@g.us')) {
            const content = chatwootBodyMessage || '';

            const send = await this.sendData(
              getConversation,
              fileStream,
              nameFile,
              messageType,
              content,
              instance,
              body,
              'WAID:' + body.key.id,
              quotedMsg,
              provider,
              clientSent,
              undefined,
              media.mimetype,
            );

            if (!send) {
              this.logger.warn('message not sent');
              return;
            }

            return send;
          } else {
            const send = await this.sendData(
              getConversation,
              fileStream,
              nameFile,
              messageType,
              bodyMessage,
              instance,
              body,
              'WAID:' + body.key.id,
              quotedMsg,
              provider,
              clientSent,
              undefined,
              media.mimetype,
            );

            if (!send) {
              this.logger.warn('message not sent');
              return;
            }

            return send;
          }
        }

        if (reactionMessage) {
          await this.applyNativeChatwootReaction(instance, Number(getConversation), body, reactionMessage);
          return;
        }

        if (isInteractiveButtonMessage) {
          const buttons = body.message.interactiveMessage.nativeFlowMessage.buttons;
          this.logger.info('is Interactive Button Message: ' + JSON.stringify(buttons));

          for (const button of buttons) {
            const buttonParams = JSON.parse(button.buttonParamsJson);
            const paymentSettings = buttonParams.payment_settings;

            if (button.name === 'payment_info' && paymentSettings[0].type === 'pix_static_code') {
              const pixSettings = paymentSettings[0].pix_static_code;
              const pixKeyType = (() => {
                switch (pixSettings.key_type) {
                  case 'EVP':
                    return 'Chave Aleatória';
                  case 'EMAIL':
                    return 'E-mail';
                  case 'PHONE':
                    return 'Telefone';
                  default:
                    return pixSettings.key_type;
                }
              })();
              const pixKey = pixSettings.key_type === 'PHONE' ? pixSettings.key.replace('+55', '') : pixSettings.key;
              const content = `*${pixSettings.merchant_name}*\nChave PIX: ${pixKey} (${pixKeyType})`;

              const send = await this.createMessage(
                instance,
                getConversation,
                content,
                messageType,
                false,
                [],
                body,
                'WAID:' + body.key.id,
                quotedMsg,
                clientSent,
              );
              if (!send) this.logger.warn('message not sent');
            } else {
              this.logger.warn('Interactive Button Message not mapped');
            }
          }
          return;
        }

        const isAdsMessage = !kindText && (adsMessage.title || adsMessage.body || adsMessage.thumbnailUrl);
        if (isAdsMessage) {
          const imgBuffer = await axios.get(adsMessage.thumbnailUrl, { responseType: 'arraybuffer' });

          const extension = mimeTypes.extension(imgBuffer.headers['content-type']);
          const mimeType = extension && mimeTypes.lookup(extension);

          if (!mimeType) {
            this.logger.warn('mimetype of Ads message not found');
            return;
          }

          const random = Math.random().toString(36).substring(7);
          const nameFile = `${random}.${mimeTypes.extension(mimeType)}`;
          const fileData = Buffer.from(imgBuffer.data, 'binary');

          const img = await Jimp.read(fileData);
          await img.cover({
            w: 320,
            h: 180,
          });
          const processedBuffer = await img.getBuffer(JimpMime.png);

          const fileStream = new Readable();
          fileStream._read = () => {}; // _read is required but you can noop it
          fileStream.push(processedBuffer);
          fileStream.push(null);

          const truncStr = (str: string, len: number) => {
            if (!str) return '';

            return str.length > len ? str.substring(0, len) + '...' : str;
          };

          const title = truncStr(adsMessage.title, 40);
          const description = truncStr(adsMessage?.body, 75);

          const send = await this.sendData(
            getConversation,
            fileStream,
            nameFile,
            messageType,
            `${bodyMessage}\n\n\n**${title}**\n${description}\n${adsMessage.sourceUrl}`,
            instance,
            body,
            'WAID:' + body.key.id,
            null,
            provider,
            clientSent,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        }

        if (body.key.remoteJid.includes('@g.us')) {
          const content = chatwootBodyMessage || '';

          const send = await this.createMessage(
            instance,
            getConversation,
            content,
            messageType,
            false,
            [],
            body,
            'WAID:' + body.key.id,
            quotedMsg,
            clientSent,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        } else {
          const send = await this.createMessage(
            instance,
            getConversation,
            bodyMessage,
            messageType,
            false,
            [],
            body,
            'WAID:' + body.key.id,
            quotedMsg,
            clientSent,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        }
      }

      if (event === Events.MESSAGES_DELETE) return this.applyWhatsappProviderDelete(instance, body);

      if (event === 'messages.edit' || event === 'send.message.update') {
        const editedMessageContentRaw =
          body?.editedMessage?.conversation ??
          body?.editedMessage?.extendedTextMessage?.text ??
          body?.editedMessage?.imageMessage?.caption ??
          body?.editedMessage?.videoMessage?.caption ??
          body?.editedMessage?.documentMessage?.caption ??
          (typeof body?.text === 'string' ? body.text : undefined);

        if (typeof editedMessageContentRaw !== 'string') return;

        if (
          body?.key?.id &&
          busInstanceEnabled(instance.instanceName) &&
          (await this.publishProviderEventToBus(
            instance,
            provider,
            body.key,
            'edit',
            `WAEDIT:${instance.instanceId}:${body.key.id}:${createHash('sha256').update(editedMessageContentRaw).digest('hex').slice(0, 16)}`,
            {
              target_key_id: body.key.id,
              content: editedMessageContentRaw,
              message_type: body.key.fromMe ? 'outgoing' : 'incoming',
            },
          ))
        )
          return { providerEditApplied: true };

        const message = await this.getNativeEventTarget(instance, body?.key?.id, body?.key);
        if (!message?.chatwootConversationId || !message?.chatwootMessageId) {
          throw new Error('Provider edit has no mapped Chatwoot message');
        }

        // Edit the original row; a notice must never reuse its provider identity.
        await this.applyWhatsappProviderEdit(provider, {
          messageId: message.chatwootMessageId,
          conversationId: message.chatwootConversationId,
          content: editedMessageContentRaw,
          sourceId: toChatwootSourceId(body.key.id),
          direction: (message.key as WAMessageKey).fromMe ? 'outgoing' : 'incoming',
        });
        return { providerEditApplied: true };
      }

      if (event === 'messages.read') {
        if (!body?.key?.id) {
          this.logger.warn('message id not found');
          return;
        }

        await this.forwardWhatsappContactRead(instance, body.key, 0);
        return;
      }

      if (event === 'groups.upsert') {
        this.scheduleParticipatingGroups(
          instance,
          (Array.isArray(body) ? body : []).map((group) => group.id),
        );
        return;
      }

      if (event === 'group-participants.update') {
        this.scheduleParticipatingGroups(instance, [body.id]);
        return;
      }

      if (event === 'status.instance') {
        const data = body;
        const inbox = await this.getInbox(instance);

        if (!inbox) {
          this.logger.warn('inbox not found');
          return;
        }

        const msgStatus = i18next.t('cw.inbox.status', {
          inboxName: inbox.name,
          state: data.status,
        });

        await this.createBotMessage(instance, msgStatus, 'incoming');
      }

      if (event === 'connection.update' && body.status === 'open') {
        this.scheduleParticipatingGroups(instance);
        void this.reportProviderSelf(instance);
        const waInstance = this.waMonitor.waInstances[instance.instanceName];
        if (!waInstance) return;

        const now = Date.now();
        const timeSinceLastNotification = now - (waInstance.lastConnectionNotification || 0);

        // Se a conexão foi estabelecida via QR code, notifica imediatamente.
        if (waInstance.qrCode && waInstance.qrCode.count > 0) {
          const msgConnection = i18next.t('cw.inbox.connected');
          await this.createBotMessage(instance, msgConnection, 'incoming');
          waInstance.qrCode.count = 0;
          waInstance.lastConnectionNotification = now;
          chatwootImport.clearAll(instance);
        }
        // Se não foi via QR code, verifica o throttling.
        else if (timeSinceLastNotification >= 30000) {
          const msgConnection = i18next.t('cw.inbox.connected');
          await this.createBotMessage(instance, msgConnection, 'incoming');
          waInstance.lastConnectionNotification = now;
        } else {
          this.logger.warn(
            `Connection notification skipped for ${instance.instanceName} - too frequent (${timeSinceLastNotification}ms since last)`,
          );
        }
      }

      if (event === 'qrcode.updated') {
        if (body.statusCode === 500) {
          const erroQRcode = `🚨 ${i18next.t('qrlimitreached')}`;
          return await this.createBotMessage(instance, erroQRcode, 'incoming');
        } else {
          const fileData = Buffer.from(body?.qrcode.base64.replace('data:image/png;base64,', ''), 'base64');

          const fileStream = new Readable();
          fileStream._read = () => {};
          fileStream.push(fileData);
          fileStream.push(null);

          await this.createBotQr(
            instance,
            i18next.t('qrgeneratedsuccesfully'),
            'incoming',
            fileStream,
            `${instance.instanceName}.png`,
          );

          let msgQrCode = `⚡️${i18next.t('qrgeneratedsuccesfully')}\n\n${i18next.t('scanqr')}`;

          if (body?.qrcode?.pairingCode) {
            msgQrCode =
              msgQrCode +
              `\n\n*Pairing Code:* ${body.qrcode.pairingCode.substring(0, 4)}-${body.qrcode.pairingCode.substring(
                4,
                8,
              )}`;
          }

          await this.createBotMessage(instance, msgQrCode, 'incoming');
        }
      }
    } catch (error) {
      this.logger.error(JSON.stringify({ event: 'chatwoot_ingress_failed', ...chatwootErrorFields(error) }));
      if (event === 'messages.edit' || event === 'send.message.update') throw error;
      if ((event === 'messages.upsert' || event === 'send.message') && this.isDurableLiveBody(body)) throw error;
    }
  }

  public normalizeJidIdentifier(remoteJid: string) {
    if (!remoteJid) {
      return '';
    }
    if (remoteJid.includes('@lid')) {
      return remoteJid;
    }
    return remoteJid.replace(/:\d+/, '').split('@')[0];
  }

  public startImportHistoryMessages(instance: InstanceDto) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    this.createBotMessage(instance, i18next.t('cw.import.startImport'), 'incoming');
  }

  public isImportHistoryAvailable() {
    const uri = this.configService.get<Chatwoot>('CHATWOOT').IMPORT.DATABASE.CONNECTION.URI;

    return uri && uri !== 'postgres://user:password@hostname:port/dbname';
  }

  public addHistoryMessages(instance: InstanceDto, messagesRaw: MessageModel[]) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    chatwootImport.addHistoryMessages(instance, messagesRaw);
  }

  public addHistoryContacts(instance: InstanceDto, contactsRaw: ContactModel[]) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    return chatwootImport.addHistoryContacts(instance, contactsRaw);
  }

  public async importHistoryMessages(instance: InstanceDto) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    const releaseCapacity = await acquireFullHistoryCapacity();
    const releaseWriter = await acquireHistoryWriter(instance.instanceName);
    try {
      this.createBotMessage(instance, i18next.t('cw.import.importingMessages'), 'incoming');

      const provider = await this.getProvider(instance);
      const inbox = await this.getInbox(instance);
      if (!provider || !inbox) {
        this.logger.warn('Chatwoot provider or inbox not found');
        return null;
      }

      const totalMessagesImported = await chatwootImport.importHistoryMessages(instance, this, inbox, provider);
      this.updateContactAvatarInRecentConversations(instance);

      const msg = Number.isInteger(totalMessagesImported)
        ? i18next.t('cw.import.messagesImported', { totalMessagesImported })
        : i18next.t('cw.import.messagesException');

      this.createBotMessage(instance, msg, 'incoming');

      return totalMessagesImported;
    } finally {
      releaseWriter();
      releaseCapacity();
    }
  }

  private static avatarSyncEnabled() {
    return !['0', 'false', 'off'].includes(String(process.env.CHATWOOT_AVATAR_SYNC ?? 'on').toLowerCase());
  }

  private static avatarRefreshMs() {
    const days = Number.parseFloat(process.env.CHATWOOT_AVATAR_REFRESH_DAYS ?? '');
    return Number.isFinite(days) && days > 0 ? days * 86_400_000 : DEFAULT_AVATAR_SYNC_OPTIONS.refreshMs;
  }

  private static avatarMarkerKey(jid: string) {
    return `chatwoot_avatar:${jid}`;
  }

  // Its own cache with a fixed name: the name of this.cache is the class name, which minify changes with every build,
  // so each release asked WhatsApp for every picture again.
  private avatarMarkersValue: CacheService | null = null;
  private get avatarMarkers(): CacheService {
    return (this.avatarMarkersValue ??= new CacheService(
      new CacheEngine(this.configService, 'chatwoot-avatars').getEngine(),
    ));
  }

  private syncableWaInstance(instance: InstanceDto): any | null {
    const waInstance = this.waMonitor.waInstances[instance.instanceName] as any;
    return typeof waInstance?.fetchProfilePictureForSync === 'function' ? waInstance : null;
  }

  /** Cached avatar URL for a new Chatwoot contact; never queries WhatsApp. */
  private async cachedAvatarUrl(instance: InstanceDto, jid: string): Promise<string | null> {
    try {
      const picture = await this.syncableWaInstance(instance)?.peekProfilePictureForSync(jid);
      return picture?.kind === 'picture' ? picture.url : null;
    } catch {
      return null;
    }
  }

  private avatarQueue(instance: InstanceDto): AvatarSyncQueue | null {
    if (!ChatwootService.avatarSyncEnabled() || !instance?.instanceName) return null;
    const existing = ChatwootService.avatarQueues.get(instance.instanceName);
    if (existing) return existing;
    const perMinute = Number.parseInt(process.env.CHATWOOT_AVATAR_SYNC_PER_MINUTE ?? '', 10);
    const queue = new AvatarSyncQueue(
      instance.instanceName,
      {
        readMarker: async (jid) => {
          try {
            const value = await this.avatarMarkers.get(ChatwootService.avatarMarkerKey(jid));
            const marker = typeof value === 'string' ? JSON.parse(value) : value;
            return marker && typeof marker.checkedAt === 'number' ? (marker as AvatarMarker) : null;
          } catch {
            return null;
          }
        },
        writeMarker: async (jid, marker) => {
          const ttlSeconds = Math.ceil((ChatwootService.avatarRefreshMs() * 2) / 1000);
          await this.avatarMarkers.set(ChatwootService.avatarMarkerKey(jid), JSON.stringify(marker), ttlSeconds);
        },
        peekPicture: async (jid) => (await this.syncableWaInstance(instance)?.peekProfilePictureForSync(jid)) ?? null,
        fetchPicture: async (jid) => {
          const waInstance = this.syncableWaInstance(instance);
          if (!waInstance) return { kind: 'error', message: 'instance-unavailable' };
          return waInstance.fetchProfilePictureForSync(jid);
        },
        apply: (job, url, previous) => this.applyAvatar(instance, job, url, previous),
        resolveTarget: async (jid) => {
          const found = await this.findAvatarContact(instance, jid);
          return 'id' in found ? { contactId: found.id, hasAvatar: found.hasAvatar } : found;
        },
        log: (event, fields) =>
          event.endsWith('_error') || event.endsWith('_rate_limited')
            ? this.logger.warn(JSON.stringify({ event, ...fields }))
            : this.logger.info(JSON.stringify({ event, ...fields })),
      },
      {
        refreshMs: ChatwootService.avatarRefreshMs(),
        ...(Number.isFinite(perMinute) && perMinute > 0 && { perMinute }),
      },
    );
    ChatwootService.avatarQueues.set(instance.instanceName, queue);
    return queue;
  }

  /** Non-blocking: queues an avatar check; safe on the message path. */
  public enqueueAvatarSync(instance: InstanceDto, job: AvatarSyncJob): boolean {
    try {
      if (!this.syncableWaInstance(instance)) return false;
      return this.avatarQueue(instance)?.enqueue(job) ?? false;
    } catch (error) {
      // Avatars must never break message delivery.
      this.logger?.warn?.(`Avatar sync enqueue failed: ${error}`);
      return false;
    }
  }

  private async findAvatarContact(
    instance: InstanceDto,
    jid: string,
  ): Promise<{ id: number; hasAvatar: boolean } | { missing: string }> {
    const provider = await this.getProvider(instance);
    const accountId = Number(provider?.accountId);
    if (!accountId) return { missing: 'no-provider' };
    if (!this.isImportHistoryAvailable() || !this.pgClient) return { missing: 'no-database' };
    const phone = jid.endsWith('@s.whatsapp.net') ? `+${jid.split('@')[0]}` : null;
    const lookup = async (column: 'identifier' | 'phone_number', value: string) =>
      (
        await this.pgClient.query(
          `SELECT ct.id, EXISTS (
              SELECT 1 FROM active_storage_attachments a
               WHERE a.record_type = 'Contact' AND a.record_id = ct.id AND a.name = 'avatar'
            ) AS has_avatar
             FROM contacts ct
            WHERE ct.account_id = $1 AND ct.${column} = $2
            ORDER BY ct.id LIMIT 1`,
          [accountId, value],
        )
      )?.rows?.[0];
    let row = (await lookup('identifier', jid)) ?? (phone ? await lookup('phone_number', phone) : undefined);
    // Chatwoot keys most direct contacts by phone JID; inbound often carries only the LID.
    if (!row && isLidJid(jid)) {
      const resolved = await this.resolvePhoneJidForLid(instance, jid).catch((): null => null);
      if (resolved) {
        const pn = toCanonicalHistoryJid(resolved);
        row = (await lookup('identifier', pn)) ?? (await lookup('phone_number', `+${pn.split('@')[0]}`));
      }
    }
    return row
      ? { id: Number(row.id), hasAvatar: !!row.has_avatar }
      : { missing: `not-found:${jid.slice(jid.indexOf('@')) || 'no-domain'}` };
  }

  private async applyAvatar(
    instance: InstanceDto,
    job: AvatarSyncJob,
    url: string | null,
    previous: AvatarMarker | null,
  ): Promise<'applied' | 'cleared' | 'unchanged' | 'no-contact'> {
    let contactId = job.contactId;
    let hasAvatar = job.hasAvatar;
    if (!contactId || hasAvatar === undefined) {
      const found = await this.findAvatarContact(instance, job.jid);
      const known = 'id' in found ? found : null;
      if (!known && !contactId) return 'no-contact';
      contactId ??= known?.id;
      hasAvatar ??= known?.hasAvatar ?? false;
    }
    if (url) {
      if (hasAvatar && previous?.pictureId && previous.pictureId === whatsappPictureId(url)) return 'unchanged';
      // Chatwoot downloads the file into its own storage (Avatar::AvatarFromUrlJob).
      const updated: unknown = await this.updateContact(instance, contactId, { avatar_url: url });
      if (updated === null) throw new Error('chatwoot-contact-update-failed');
      return 'applied';
    }
    // No visible picture: clear only when WhatsApp told us it was removed.
    if (job.force && hasAvatar) {
      const updated: unknown = await this.updateContact(instance, contactId, { avatar: null });
      if (updated === null) throw new Error('chatwoot-contact-update-failed');
      return 'cleared';
    }
    return 'unchanged';
  }

  /**
   * Avatar backfill for one instance's inbox: Chatwoot contacts and groups without
   * an avatar (and, with includeStale, ones not refreshed within the window).
   * Dry run (default) only reads; apply queues them on the throttled backfill
   * lane. Resumable: checked contacts leave markers and are skipped on a rerun.
   */
  public async avatarBackfill(
    instance: InstanceDto,
    data: {
      dryRun?: boolean;
      includeStale?: boolean;
      limit?: number;
      perMinute?: number;
      activeWithinDays?: number;
    } = {},
  ) {
    const dryRun = data.dryRun !== false;
    const activeWithinDays = Number(data.activeWithinDays) > 0 ? Math.floor(Number(data.activeWithinDays)) : null;
    if (!ChatwootService.avatarSyncEnabled()) return { enabled: false };
    const waInstance = this.syncableWaInstance(instance);
    if (!waInstance) throw new Error('Avatar backfill needs a connected Baileys instance');
    const provider = await this.getProvider(instance);
    const inbox = await this.getInbox(instance);
    if (!provider || !inbox || !this.isImportHistoryAvailable() || !this.pgClient)
      throw new Error('Chatwoot inbox or database is unavailable');
    const refreshMs = ChatwootService.avatarRefreshMs();
    const limit = Math.max(1, Math.min(20_000, Number(data.limit) || 20_000));
    const { rows } = await this.pgClient.query(
      // Most recently active conversations first; activeWithinDays keeps only those.
      `SELECT ct.id, ct.identifier, ct.phone_number, (a.id IS NOT NULL) AS has_avatar
         FROM contact_inboxes ci
         JOIN contacts ct ON ct.id = ci.contact_id AND ct.account_id = $1
         LEFT JOIN active_storage_attachments a
           ON a.record_type = 'Contact' AND a.record_id = ct.id AND a.name = 'avatar'
         LEFT JOIN LATERAL (
           SELECT max(cv.last_activity_at) AS last_activity_at
             FROM conversations cv
            WHERE cv.contact_id = ct.id AND cv.inbox_id = $2
         ) act ON true
        WHERE ci.inbox_id = $2
          AND (a.id IS NULL OR ($3::boolean AND COALESCE(
                (ct.additional_attributes->>'last_avatar_sync_at')::timestamptz, a.created_at)
                < now() - ($4::bigint * interval '1 millisecond')))
          AND ($6::int IS NULL OR act.last_activity_at > now() - ($6::int * interval '1 day'))
        GROUP BY ct.id, a.id, act.last_activity_at
        ORDER BY act.last_activity_at DESC NULLS LAST, ct.id
        LIMIT $5`,
      [Number(provider.accountId), inbox.id, !!data.includeStale, refreshMs, limit, activeWithinDays],
    );
    const now = Date.now();
    const candidates = rows
      .map((row: any) => ({
        contactId: Number(row.id),
        hasAvatar: !!row.has_avatar,
        jid: chatwootContactJid(row.identifier, row.phone_number),
      }))
      .filter((row: any) => row.jid);
    const jids = candidates.map((row: any) => row.jid as string);
    const stored = new Map<string, string | null>(
      (
        await this.prismaRepository.contact.findMany({
          where: { instanceId: instance.instanceId ?? waInstance.instanceId, remoteJid: { in: jids } },
          select: { remoteJid: true, profilePicUrl: true },
        })
      ).map((row) => [row.remoteJid, row.profilePicUrl]),
    );
    const summary = {
      instance: instance.instanceName,
      inboxId: inbox.id,
      dryRun,
      activeWithinDays,
      contacts: rows.length,
      notWhatsapp: rows.length - candidates.length,
      people: candidates.filter((row: any) => !row.jid.endsWith('@g.us') && !row.hasAvatar).length,
      groups: candidates.filter((row: any) => row.jid.endsWith('@g.us') && !row.hasAvatar).length,
      stale: candidates.filter((row: any) => row.hasAvatar).length,
      checkedRecently: 0,
      knownNoPicture: 0,
      reusableStoredUrl: 0,
      needWhatsappFetch: 0,
      queued: 0,
      perMinute: 0,
      estimatedMinutes: 0,
    };
    const queue = this.avatarQueue(instance);
    if (!queue) return { ...summary, enabled: false };
    if (data.perMinute && !dryRun) queue.setPerMinute(Number(data.perMinute));
    summary.perMinute = queue.perMinute;
    const pending: AvatarSyncJob[] = [];
    for (const row of candidates) {
      let marker: AvatarMarker | null = null;
      try {
        const value = await this.avatarMarkers.get(ChatwootService.avatarMarkerKey(row.jid));
        marker = typeof value === 'string' ? JSON.parse(value) : value;
      } catch {
        marker = null;
      }
      if (markerIsFresh(marker, now, refreshMs)) {
        summary.checkedRecently++;
        if (!marker.pictureId) summary.knownNoPicture++;
        continue;
      }
      if (reusableWhatsappUrl(stored.get(row.jid), now)) summary.reusableStoredUrl++;
      else summary.needWhatsappFetch++;
      pending.push({
        jid: row.jid,
        lane: 'backfill',
        contactId: row.contactId,
        hasAvatar: row.hasAvatar,
        reason: 'backfill',
      });
    }
    summary.estimatedMinutes = Math.ceil(summary.needWhatsappFetch / summary.perMinute);
    if (!dryRun) {
      for (const job of pending) if (queue.enqueue(job)) summary.queued++;
      this.logger.info(JSON.stringify({ event: 'chatwoot_avatar_backfill_started', ...summary }));
    }
    return { ...summary, progress: queue.report() };
  }

  private requireAdmission(admission?: ChatwootOutboundWebhookHeaders) {
    if (!admission) {
      throw Object.assign(new Error('Authenticated Chatwoot webhook admission is required'), {
        name: 'ChatwootWebhookAuthenticationError',
        status: 401,
      });
    }
  }

  private groupCreateStore(): GroupCreateStore {
    const redis = this.configService.get<CacheConf>('CACHE')?.REDIS;
    if (redis?.ENABLED && redis.URI)
      return new RedisGroupCreateStore(
        () => redisClient.getConnection() as any,
        redis.PREFIX_KEY ? `${redis.PREFIX_KEY}:` : '',
      );
    return ChatwootService.localGroupCreateStore;
  }

  private groupCreates(): GroupCreateCoordinator {
    ChatwootService.groupCreateCoordinator ??= new GroupCreateCoordinator(() => this.groupCreateStore());
    return ChatwootService.groupCreateCoordinator;
  }

  private groupCreateKey(instance: InstanceDto, admission: ChatwootOutboundWebhookHeaders, requestId: string) {
    return groupCreateStoreKey(admission.routeInstanceId || instance.instanceId || instance.instanceName, requestId);
  }

  /** The provider, inbox and socket a create (or its completion) runs against. */
  private async groupCreateContext(
    instance: InstanceDto,
    admission: ChatwootOutboundWebhookHeaders,
    expected?: { accountId: number; inboxId: number },
  ) {
    const context = admission.routeInstanceId
      ? await this.authenticatedClientCw(instance, admission)
      : await this.clientCw(instance);
    if (!context?.provider?.enabled) throw new GroupCreateError('group_create_disabled');
    const { provider } = context;
    const inbox = await this.getInbox(instance);
    if (!inbox) throw new GroupCreateError('group_create_disabled');
    const inboxId = Number(inbox.id);
    if (expected && (inboxId !== expected.inboxId || Number(provider.accountId) !== expected.accountId))
      throw new GroupCreateError('invalid_request');
    if (!(await this.providerConversationsEnabled(provider, inboxId).catch(() => false)))
      throw new GroupCreateError('group_create_disabled');
    const waInstance = this.waMonitor.waInstances[instance.instanceName];
    return { provider, inboxId, waInstance };
  }

  private async ensureCreatedGroupConversation(
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxId: number,
    groupJid: string,
    subject: string,
    syncRoster: boolean,
  ) {
    const resolved = await this.resolveProviderPeerConversation(instance, provider, inboxId, groupJid, {
      group: { subject },
    });
    if (syncRoster) this.syncCreatedGroupRoster(instance, provider, inboxId, groupJid, resolved.id);
    return { id: resolved.id, database_id: resolved.database_id };
  }

  // After the adds: the participants as they are now.
  private syncCreatedGroupRoster(
    instance: InstanceDto,
    provider: ChatwootModel,
    inboxId: number,
    groupJid: string,
    conversationId: number | null,
  ) {
    if (!conversationId) return;
    void this.scheduleProviderGroupRoster(instance, provider, inboxId, groupJid, conversationId, true).catch(
      () => undefined,
    );
  }

  /**
   * Chatwoot staff create a WhatsApp group (contract v1). The reply carries
   * the group, its Chatwoot conversation and one outcome per invitee, or
   * `{status:'in_progress'}` (a duplicate, an uncertain create, or a group
   * whose conversation the next status call completes). A GroupCreateError
   * means nothing was created.
   */
  private async receiveGroupCreate(instance: InstanceDto, body: any, admission?: ChatwootOutboundWebhookHeaders) {
    this.requireAdmission(admission);
    if (!groupCreateInstanceEnabled(instance)) throw new GroupCreateError('group_create_disabled');
    if (groupCreatePeerAllowlistActive()) throw new GroupCreateError('allowlist_deployment');
    const request = parseGroupCreateRequest(body);
    const key = this.groupCreateKey(instance, admission, request.requestId);
    const started = Date.now();
    const reply = await this.groupCreates().create(
      key,
      async () => {
        const { provider, inboxId, waInstance } = await this.groupCreateContext(instance, admission, request);
        if (!waInstance?.client || waInstance.connectionStatus?.state !== 'open')
          throw new GroupCreateError('not_connected');
        if (waInstance.localSettings?.groupsIgnore) throw new GroupCreateError('group_create_disabled');
        const me = waInstance.client.user ?? waInstance.client.authState?.creds?.me;
        return runGroupCreate(request, {
          socket: waInstance.client,
          resolvePhoneJidForLid: (lid) => waInstance.resolvePhoneJidForLid?.(lid) ?? Promise.resolve(null),
          ensureConversation: (groupJid, subject) =>
            this.ensureCreatedGroupConversation(instance, provider, inboxId, groupJid, subject, false),
          afterCreate: (groupJid, conversationId) =>
            this.syncCreatedGroupRoster(instance, provider, inboxId, groupJid, conversationId),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          log: (event, fields) =>
            this.logger.info(JSON.stringify({ event, instance: instance.instanceName, ...fields })),
          selfJids: [me?.id, me?.lid].filter((jid): jid is string => typeof jid === 'string'),
        });
      },
      request.subject,
    );
    this.logger.info(
      JSON.stringify({
        event: 'chatwoot_group_create_answered',
        instance: instance.instanceName,
        requestId: request.requestId,
        status: reply.status,
        ...(reply.status === 'ok'
          ? {
              groupJid: reply.group_peer,
              conversationId: reply.conversation?.id ?? null,
              added: reply.invitees.filter((invitee) => invitee.outcome === 'added').length,
              skipped: reply.invitees.filter((invitee) => invitee.outcome === 'skipped').length,
              picture: reply.picture,
            }
          : {}),
        ms: Date.now() - started,
      }),
    );
    return reply;
  }

  /**
   * The stored outcome of one create. It never creates a group; a created
   * group still missing its Chatwoot conversation is completed here.
   */
  private async receiveGroupStatus(instance: InstanceDto, body: any, admission?: ChatwootOutboundWebhookHeaders) {
    this.requireAdmission(admission);
    const { requestId } = parseGroupStatusRequest(body);
    return this.groupCreates().status(this.groupCreateKey(instance, admission, requestId), async (pending) => {
      const { provider, inboxId } = await this.groupCreateContext(instance, admission);
      return this.ensureCreatedGroupConversation(
        instance,
        provider,
        inboxId,
        pending.reply.group_peer,
        pending.subject,
        true,
      );
    });
  }

  /**
   * The inbox's own WhatsApp number for Chatwoot (colleague invitees), once
   * per connect. Chatwoot without the endpoint answers 404: ignored. Gated per
   * instance by CHATWOOT_PROVIDER_SELF_REPORT (names or ids, "*", empty = off).
   */
  private async reportProviderSelf(instance: InstanceDto) {
    if (!groupCreateInstanceEnabled(instance, process.env.CHATWOOT_PROVIDER_SELF_REPORT || '')) return;
    try {
      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      const jid = bareWhatsappPhoneJid(waInstance?.client?.user?.id ?? waInstance?.client?.authState?.creds?.me?.id);
      if (!jid) return;
      const previous = ChatwootService.providerSelfReports.get(instance.instanceName);
      // A flapping socket reconnects many times a minute; the identity does not change.
      if (previous?.jid === jid && Date.now() - previous.at < 10 * 60_000) return;
      ChatwootService.providerSelfReports.set(instance.instanceName, { jid, at: Date.now() });
      const context = await this.clientCw(instance);
      const inbox = context?.provider?.enabled ? await this.getInbox(instance) : null;
      if (!inbox) return;
      try {
        await this.privilegedChatwootRequest(context.provider, {
          method: 'PATCH',
          path: `/api/v1/accounts/${context.provider.accountId}/inboxes/${inbox.id}/provider_self`,
          data: { whatsapp_jid: jid },
        });
        this.logger.info(JSON.stringify({ event: 'chatwoot_provider_self_reported', instance: instance.instanceName }));
      } catch (error) {
        const status = (error as any)?.response?.status;
        if (status !== 404) ChatwootService.providerSelfReports.delete(instance.instanceName);
        this.logger[status === 404 ? 'info' : 'warn'](
          JSON.stringify({
            event: status === 404 ? 'chatwoot_provider_self_unsupported' : 'chatwoot_provider_self_failed',
            instance: instance.instanceName,
            status: status ?? null,
          }),
        );
      }
    } catch (error) {
      this.logger.warn(`Provider self report failed for ${instance.instanceName}: ${(error as Error)?.message}`);
    }
  }

  /**
   * Chatwoot asks for avatars of contacts people are looking at: 'open' for a
   * dialog someone opened (front of the queue), 'list' for a loaded conversation
   * list. Signed like every Chatwoot webhook; no Chatwoot or WhatsApp call here.
   */
  /**
   * Chatwoot asks whether numbers from a shared contact card have WhatsApp
   * (contact_reachability_request v1): one batched whatsappNumber check.
   */
  private async receiveContactReachability(
    instance: InstanceDto,
    body: any,
    admission?: ChatwootOutboundWebhookHeaders,
  ): Promise<ContactReachabilityReply> {
    this.requireAdmission(admission);
    if (!groupCreateInstanceEnabled(instance, process.env.CHATWOOT_CONTACT_DISCOVERY_INSTANCES || ''))
      return { status: 'error', code: 'discovery_disabled' };
    const phones = parseReachabilityPhones(body);
    if (!phones.length) return { status: 'error', code: 'invalid_request' };
    const waInstance = this.waMonitor.waInstances[instance.instanceName];
    if (!waInstance?.client || waInstance.connectionStatus?.state !== 'open')
      return { status: 'error', code: 'not_connected' };
    const started = Date.now();
    const allowed = await takeLookupBudget(this.contactLookupBudget(), instance.instanceName, phones.length).catch(
      () => 0,
    );
    const reply = await checkContactReachability(
      phones,
      (numbers) => waInstance.whatsappNumber({ numbers }),
      undefined,
      allowed,
    );
    this.logger.info(
      JSON.stringify({
        event: 'chatwoot_contact_reachability_answered',
        instance: instance.instanceName,
        phones: phones.length,
        allowed,
        status: reply.status,
        ms: Date.now() - started,
      }),
    );
    return reply;
  }

  private static localContactLookupBudget = new LocalLookupBudgetStore();

  /** Per-instance lookup counters, in Redis when EVO has it (shared by replicas and restarts). */
  private contactLookupBudget(): LookupBudgetStore {
    const redis = this.configService.get<CacheConf>('CACHE')?.REDIS;
    if (redis?.ENABLED && redis.URI)
      return new RedisLookupBudgetStore(
        () => redisClient.getConnection() as any,
        redis.PREFIX_KEY ? `${redis.PREFIX_KEY}:` : '',
      );
    return ChatwootService.localContactLookupBudget;
  }

  private receiveAvatarRequest(instance: InstanceDto, body: any, admission?: ChatwootOutboundWebhookHeaders) {
    if (!admission) {
      throw Object.assign(new Error('Authenticated Chatwoot webhook admission is required'), {
        name: 'ChatwootWebhookAuthenticationError',
        status: 401,
      });
    }
    const lane = body?.priority === 'open' ? 'open' : body?.priority === 'list' ? 'list' : null;
    const contacts = Array.isArray(body?.contacts) ? body.contacts.slice(0, 50) : [];
    if (!lane) return { message: 'avatar_request_ignored', queued: 0 };
    let queued = 0;
    for (const contact of contacts) {
      const jid = chatwootContactJid(
        typeof contact?.identifier === 'string' ? contact.identifier : null,
        typeof contact?.phone_number === 'string' ? contact.phone_number : null,
      );
      const contactId = Number(contact?.id);
      if (!jid || !Number.isSafeInteger(contactId) || contactId <= 0) continue;
      const hasAvatar = contact?.has_avatar === true;
      if (
        this.enqueueAvatarSync(instance, {
          jid,
          lane,
          contactId,
          hasAvatar,
          viewed: !hasAvatar,
          reason: `chatwoot-${lane}`,
        })
      )
        queued++;
    }
    return { message: 'avatar_requested', queued };
  }

  public avatarSyncStatus(instance: InstanceDto) {
    return (
      ChatwootService.avatarQueues.get(instance.instanceName)?.report() ?? { queue: instance.instanceName, idle: true }
    );
  }

  public async updateContactAvatarInRecentConversations(instance: InstanceDto, limitContacts = 100) {
    try {
      if (!this.isImportHistoryAvailable()) {
        return;
      }

      const context = await this.clientCw(instance);
      if (!context) {
        this.logger.warn('client not found');
        return null;
      }
      const { client, provider } = context;

      const inbox = await this.getInbox(instance);
      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      const recentContacts = await chatwootImport.getContactsOrderByRecentConversations(inbox, provider, limitContacts);

      const contactIdentifiers = recentContacts
        .map((contact) => contact.identifier)
        .filter((identifier) => identifier !== null);

      const contactsWithProfilePicture = (
        await this.prismaRepository.contact.findMany({
          where: {
            instanceId: instance.instanceId,
            id: {
              in: contactIdentifiers,
            },
            profilePicUrl: {
              not: null,
            },
          },
        })
      ).reduce((acc: Map<string, ContactModel>, contact: ContactModel) => acc.set(contact.id, contact), new Map());

      recentContacts.forEach(async (contact) => {
        if (contactsWithProfilePicture.has(contact.identifier)) {
          client.contacts.update({
            accountId: Number(provider.accountId),
            id: contact.id,
            data: {
              avatar_url: contactsWithProfilePicture.get(contact.identifier).profilePictureUrl || null,
            },
          });
        }
      });
    } catch (error) {
      this.logger.error(`Error on update avatar in recent conversations: ${error.toString()}`);
    }
  }

  private async resolvePhoneJidForLid(instance: InstanceDto, lid: string) {
    const waInstance = this.waMonitor.waInstances[instance.instanceName] as any;
    const resolved = await waInstance?.resolvePhoneJidForLid?.(lid);
    return isPhoneJid(resolved) ? resolved : null;
  }

  private async refreshKnownLidMappings(instance: InstanceDto, mappingMessages: Pick<MessageModel, 'key'>[]) {
    const phoneJids = new Set<string>();
    for (const message of mappingMessages) {
      const key = message.key as { remoteJid?: string; remoteJidAlt?: string };
      if (isPhoneJid(key?.remoteJid)) {
        phoneJids.add(toCanonicalHistoryJid(key.remoteJid));
      }
      if (isPhoneJid(key?.remoteJidAlt)) {
        phoneJids.add(toCanonicalHistoryJid(key.remoteJidAlt));
      }
    }

    const [contacts, chats] = await Promise.all([
      this.prismaRepository.contact.findMany({
        where: { Instance: { name: instance.instanceName }, remoteJid: { endsWith: '@s.whatsapp.net' } },
        select: { remoteJid: true },
      }),
      this.prismaRepository.chat.findMany({
        where: { Instance: { name: instance.instanceName }, remoteJid: { endsWith: '@s.whatsapp.net' } },
        select: { remoteJid: true },
      }),
    ]);
    contacts.forEach((contact) => phoneJids.add(toCanonicalHistoryJid(contact.remoteJid)));
    chats.forEach((chat) => phoneJids.add(toCanonicalHistoryJid(chat.remoteJid)));

    const waInstance = this.waMonitor.waInstances[instance.instanceName] as any;
    const result = await waInstance?.refreshLidMappingsForPhoneJids?.(Array.from(phoneJids));
    return {
      attemptedPhoneJids: phoneJids.size,
      refreshedMappings: Number(result?.refreshedMappings || 0),
    };
  }

  private async getGroupIdentityNames(instance: InstanceDto, messages: MessageModel[]) {
    const groupJids = Array.from(
      new Set(
        messages
          .map((message) => (message.key as { remoteJid?: string })?.remoteJid)
          .filter((remoteJid): remoteJid is string => isGroupJid(remoteJid)),
      ),
    );
    const identityNames = new Map<string, string>();
    if (groupJids.length === 0) {
      return identityNames;
    }

    const storedGroups = await this.prismaRepository.chat.findMany({
      where: {
        Instance: { name: instance.instanceName },
        remoteJid: { in: groupJids },
      },
      select: { remoteJid: true, name: true },
    });
    storedGroups.forEach((group) => {
      if (group.name?.trim()) {
        identityNames.set(group.remoteJid, group.name.trim());
      }
    });

    const waInstance = this.waMonitor.waInstances[instance.instanceName] as any;
    const missingGroupJids = groupJids.filter((groupJid) => !identityNames.has(groupJid));
    const batchSize = 5;
    for (let offset = 0; offset < missingGroupJids.length; offset += batchSize) {
      const batch = missingGroupJids.slice(offset, offset + batchSize);
      const groupNames = await Promise.all(
        batch.map(async (groupJid) => {
          try {
            return [groupJid, await waInstance?.resolveGroupName?.(groupJid)] as const;
          } catch {
            return [groupJid, null] as const;
          }
        }),
      );
      groupNames.forEach(([groupJid, groupName]) => {
        if (groupName?.trim()) {
          identityNames.set(groupJid, groupName.trim());
        }
      });
    }

    return identityNames;
  }

  private async enableExtendedHistorySync(instance: InstanceDto) {
    await this.cache.hSet(this.extendedHistorySyncKey, instance.instanceName, true);
  }

  private async isExtendedHistorySyncEnabled(instance: InstanceDto) {
    return Boolean(await this.cache.hGet(this.extendedHistorySyncKey, instance.instanceName));
  }

  private async removeUnresolvedLidLabel(contactId: number) {
    await this.pgClient.query(
      `WITH target_tag AS (
         SELECT id FROM tags WHERE name = 'unresolved_lid' LIMIT 1
       ),
       removed AS (
         DELETE FROM taggings
         WHERE tag_id = (SELECT id FROM target_tag)
           AND taggable_type = 'Contact'
           AND taggable_id = $1
           AND context = 'labels'
         RETURNING tag_id
       )
       UPDATE tags
       SET taggings_count = (
         SELECT COUNT(*) FROM taggings
         WHERE taggings.tag_id = tags.id
           AND taggings.context = 'labels'
       )
       WHERE id = (SELECT id FROM target_tag)`,
      [contactId],
    );
  }

  // Queues a Baileys LID mapping for a paced, coalesced reconcile (one process-wide
  // drain, see chatwoot-lid-reconcile.ts) instead of running it on the event queue.
  public scheduleLidIdentityReconcile(instance: InstanceDto, lid: string, phoneJid: string) {
    if (!isLidJid(lid) || !isPhoneJid(phoneJid) || !instance?.instanceName) return;
    ChatwootService.lidReconcile ??= new LidReconcileScheduler(
      (job) =>
        // The newest service for the instance owns the run (instances get recreated).
        (ChatwootService.lidReconcileOwners.get(job.instanceName) ?? this).reconcileLidIdentity(
          { instanceName: job.instanceName },
          job.lid,
          job.phoneJid,
        ),
      (event, fields) =>
        event === 'chatwoot_lid_reconcile_failed'
          ? this.logger.warn(JSON.stringify({ event, ...fields }))
          : this.logger.info(JSON.stringify({ event, ...fields })),
    );
    ChatwootService.lidReconcileOwners.set(instance.instanceName, this);
    ChatwootService.lidReconcile.enqueue({ instanceName: instance.instanceName, lid, phoneJid });
  }

  // Contact by exact identifier (or, with `phoneNumber`, by phone) from the Chatwoot
  // database. undefined = no database here or an ambiguous phone match: ask the API.
  private async lidReconcileDbContact(
    provider: ChatwootModel,
    lookup: { identifier: string } | { phoneNumber: string },
  ): Promise<{ id: number; identifier: string | null } | null | undefined> {
    let available = false;
    try {
      available = !!this.pgClient && !!this.isImportHistoryAvailable();
    } catch {
      available = false;
    }
    if (!available) return undefined;
    const accountId = Number(provider.accountId);
    if (!Number.isSafeInteger(accountId) || accountId <= 0) return undefined;
    const byIdentifier = 'identifier' in lookup;
    const { rows } = await this.pgClient.query(
      `SELECT id, identifier FROM contacts WHERE account_id = $1 AND ${
        byIdentifier ? 'identifier = $2' : 'phone_number = $2'
      } ORDER BY id LIMIT 2`,
      [accountId, byIdentifier ? lookup.identifier : `+${lookup.phoneNumber}`],
    );
    if (rows.length > 1) return byIdentifier ? { id: Number(rows[0].id), identifier: rows[0].identifier } : undefined;
    return rows.length ? { id: Number(rows[0].id), identifier: rows[0].identifier } : null;
  }

  private async lidReconcileContactByIdentifier(instance: InstanceDto, provider: ChatwootModel, identifier: string) {
    const stored = await this.lidReconcileDbContact(provider, { identifier });
    return stored !== undefined ? stored : this.findContactByIdentifier(instance, identifier);
  }

  public async reconcileLidIdentity(instance: InstanceDto, lid: string, phoneJid: string) {
    if (!isLidJid(lid) || !isPhoneJid(phoneJid)) {
      return { status: 'invalid_mapping' };
    }

    const context = await this.clientCw(instance);
    if (!context) {
      return { status: 'chatwoot_unavailable' };
    }
    const { provider } = context;

    const canonicalLid = toCanonicalHistoryJid(lid);
    const canonicalPhoneJid = toCanonicalHistoryJid(phoneJid);
    // Database first: most mappings have no provisional contact at all, and then
    // a reconnect burst costs no Chatwoot API call.
    const provisionalContact = await this.lidReconcileContactByIdentifier(instance, provider, canonicalLid);
    if (!provisionalContact?.id) {
      return { status: 'no_provisional_contact' };
    }

    const phoneNumber = canonicalPhoneJid.split('@')[0].split(':')[0];
    const storedPhoneContact = async () => {
      const stored = await this.lidReconcileDbContact(provider, { phoneNumber });
      return stored !== undefined ? stored : this.findContact(instance, phoneNumber);
    };
    const canonicalContact =
      (await this.lidReconcileContactByIdentifier(instance, provider, canonicalPhoneJid)) ||
      (await storedPhoneContact());

    if (canonicalContact?.id && canonicalContact.id !== provisionalContact.id) {
      const merged = await this.mergeContacts(canonicalContact.id, provisionalContact.id, provider);
      if (!merged) {
        throw new Error(`Unable to merge provisional Chatwoot LID contact for ${instance.instanceName}`);
      }
      await this.removeUnresolvedLidLabel(canonicalContact.id);
      return { status: 'merged' };
    }

    await this.updateContact(instance, provisionalContact.id, {
      identifier: canonicalPhoneJid,
      phone_number: `+${phoneNumber}`,
    });
    const updatedContact = await this.lidReconcileContactByIdentifier(instance, provider, canonicalPhoneJid);
    if (updatedContact?.id !== provisionalContact.id) {
      throw new Error(`Unable to update provisional Chatwoot LID contact for ${instance.instanceName}`);
    }

    await this.removeUnresolvedLidLabel(provisionalContact.id);
    return { status: 'updated' };
  }

  public async reconcileStoredLidContacts(instance: InstanceDto) {
    if (!this.isImportHistoryAvailable()) {
      return { checked: 0, reconciled: 0, failed: 0 };
    }

    const provider = await this.getProvider(instance);
    const inbox = await this.getInbox(instance);
    if (!provider?.enabled || !inbox) {
      return { checked: 0, reconciled: 0, failed: 0 };
    }

    const provisionalContacts = (
      await this.pgClient.query(
        `SELECT DISTINCT contacts.identifier
         FROM contacts
         JOIN contact_inboxes ON contact_inboxes.contact_id = contacts.id
         WHERE contacts.account_id = $1
           AND contact_inboxes.inbox_id = $2
           AND (
             contacts.identifier LIKE '%@lid'
             OR contacts.identifier LIKE '%@hosted.lid'
           )`,
        [provider.accountId, inbox.id],
      )
    ).rows as Array<{ identifier: string }>;

    let reconciled = 0;
    let failed = 0;
    for (const contact of provisionalContacts) {
      try {
        const phoneJid = await this.resolvePhoneJidForLid(instance, contact.identifier);
        if (!phoneJid) {
          continue;
        }
        const result = await this.reconcileLidIdentity(instance, contact.identifier, phoneJid);
        if (result.status === 'merged' || result.status === 'updated') {
          reconciled++;
        }
      } catch (error) {
        failed++;
        this.logger.error(`Unable to reconcile stored Chatwoot LID contact: ${describeChatwootError(error)}`);
      }
    }

    return { checked: provisionalContacts.length, reconciled, failed };
  }

  public async syncStoredHistory(instance: InstanceDto, data: ChatwootHistorySyncDto = {}) {
    if (!this.isImportHistoryAvailable()) {
      throw new BadRequestException('Chatwoot history import database connection is not configured');
    }

    const releaseCapacity = await acquireFullHistoryCapacity();
    const releaseWriter = await acquireHistoryWriter(instance.instanceName);
    try {
      const provider = await this.getProvider(instance);
      if (!provider?.importMessages) {
        throw new BadRequestException(`Chatwoot message import is disabled for ${instance.instanceName}`);
      }

      const context = await this.clientCw(instance);
      if (!context) {
        throw new BadRequestException(`Chatwoot client is not available for ${instance.instanceName}`);
      }

      const inbox = await this.getInbox(instance);
      if (!inbox) {
        throw new BadRequestException(`Chatwoot inbox is not available for ${instance.instanceName}`);
      }
      const sinceTimestamp = data.since ? dayjs(data.since).unix() : null;
      if (data.since && (!dayjs(data.since).isValid() || sinceTimestamp <= 0)) {
        throw new BadRequestException('since must be a valid ISO-8601 timestamp');
      }

      // Retain compact identity evidence, not every historic payload/key object.
      const lidMap = new Map<string, string>();
      const mappingSources = new Map<string, { id: string; fingerprint: string }>();
      const phoneKeys = new Map<string, { key: any }>();
      // Preserve chronological evidence precedence even when database IDs arrive
      // out of order; key-only pages never retain complete message bodies.
      for await (const keys of storedHistoryPages(
        this.prismaRepository.message,
        { Instance: { name: instance.instanceName } },
        { id: true, key: true, messageTimestamp: true },
      )) {
        for (const row of keys) {
          const key = row.key as { remoteJid?: string; remoteJidAlt?: string };
          if (isLidJid(key?.remoteJid) && isPhoneJid(key?.remoteJidAlt)) {
            lidMap.set(key.remoteJid, key.remoteJidAlt);
            mappingSources.set(key.remoteJid, {
              id: row.id,
              fingerprint: historySourceFingerprint({ key: row.key, timestamp: row.messageTimestamp }),
            });
          }
          if (data.refreshLidMappings) {
            for (const jid of [key?.remoteJid, key?.remoteJidAlt]) {
              if (isPhoneJid(jid)) phoneKeys.set(jid, { key: { remoteJid: jid } });
            }
          }
        }
      }
      const scope = data.scope || 'direct';
      const unresolvedLidMode = data.unresolvedLidMode || 'skip';
      const lidMappingRefresh = data.refreshLidMappings
        ? await this.refreshKnownLidMappings(instance, Array.from(phoneKeys.values()))
        : { attemptedPhoneJids: 0, refreshedMappings: 0 };
      phoneKeys.clear();
      let targetRemoteJid: string | null | undefined = data.remoteJid;
      if (isLidJid(targetRemoteJid)) {
        targetRemoteJid =
          lidMap.get(targetRemoteJid) ||
          (await this.resolvePhoneJidForLid(instance, targetRemoteJid)) ||
          (unresolvedLidMode === 'provisional' ? toCanonicalHistoryJid(targetRemoteJid) : null);
      } else if (targetRemoteJid) targetRemoteJid = toCanonicalHistoryJid(targetRemoteJid);

      const dryRun = data.dryRun !== false;
      const result = {
        status: dryRun ? 'dry_run' : 'completed',
        instanceName: instance.instanceName,
        inboxId: inbox.id,
        providerEnabled: Boolean(provider.enabled),
        since: data.since || null,
        scope,
        unresolvedLidMode,
        attemptedPhoneJids: lidMappingRefresh.attemptedPhoneJids,
        refreshedLidMappings: lidMappingRefresh.refreshedMappings,
        remoteJidFiltered: Boolean(data.remoteJid),
        sourceMessages: 0,
        directMessages: 0,
        groupMessages: 0,
        groupMessagesSkipped: 0,
        systemMessagesSkipped: 0,
        invalidMessagesSkipped: 0,
        unresolvedLidMessages: 0,
        unresolvedLidChats: 0,
        provisionalLidMessages: 0,
        unresolvedLidMessagesSkipped: 0,
        unresolvedLidChatsSkipped: 0,
        normalizedMessages: 0,
        routeMessages: 0,
        existingMessages: 0,
        unsupportedMessagesSkipped: 0,
        duplicateSourceMessagesSkipped: 0,
        selectedMessages: 0,
        selectedGroupMessages: 0,
        selectedProvisionalLidMessages: 0,
        importedMessages: 0,
        appliedMessages: 0,
      };
      const unresolvedChats = new Set<string>();
      const seenImportable = new Set<string>();
      const selection: Array<{ id: string; source: string; fingerprint: string; peer: string; nativeLid?: string }> =
        [];
      const identityDonors = new Map<string, { first: string; last: string; name?: string }>();
      const identityTimestamps = new Map<string, { first: number; last: number }>();
      const identityPushNames = new Map<string, string>();
      for await (const page of storedHistoryPages(this.prismaRepository.message, {
        Instance: { name: instance.instanceName },
        ...(sinceTimestamp ? { messageTimestamp: { gte: Number(sinceTimestamp) } } : {}),
      })) {
        const normalized = await normalizeStoredHistoryMessages(
          page,
          [],
          (lid) => this.resolvePhoneJidForLid(instance, lid),
          {
            lidMap,
            onUnresolvedLid: (lid) => unresolvedChats.add(lid),
            retainProviderAliases: this.configService.get<Chatwoot>('CHATWOOT').PROVIDER_CONVERSATION_BINDINGS,
            includeGroups: scope === 'groups' || scope === 'all',
            includeUnresolvedLids: unresolvedLidMode === 'provisional' && (scope === 'direct' || scope === 'all'),
          },
        );
        const stats = normalized.stats;
        result.sourceMessages += stats.sourceMessages;
        result.directMessages += stats.directMessages;
        result.groupMessages += stats.groupMessages;
        result.systemMessagesSkipped += stats.systemMessages;
        result.invalidMessagesSkipped += stats.invalidMessages;
        result.unresolvedLidMessages += stats.unresolvedLidMessages;
        result.provisionalLidMessages += stats.provisionalLidMessages;
        result.normalizedMessages += stats.normalizedMessages;
        const rawKeys = new Map(page.map((row) => [row.id, row.key]));
        const route = normalized.messages.filter((message: any) => {
          const jid = message.key?.remoteJid;
          return (
            !(scope === 'groups' && !isGroupJid(jid)) &&
            !(scope === 'direct' && isGroupJid(jid)) &&
            !(data.remoteJid && !targetRemoteJid) &&
            (!targetRemoteJid || jid === targetRemoteJid)
          );
        });
        result.routeMessages += route.length;
        const existing = await chatwootImport.getExistingSourceIds(
          route.map((message: any) => message.key.id),
          undefined,
          inbox.id,
        );
        for (const message of route) {
          const key = message.key as { id: string; remoteJid: string };
          const source = toChatwootSourceId(key.id);
          if (existing.has(source)) {
            result.existingMessages++;
            continue;
          }
          if (!chatwootImport.getContentMessage(this, message as any)) {
            result.unsupportedMessagesSkipped++;
            continue;
          }
          if (seenImportable.has(source)) {
            result.duplicateSourceMessagesSkipped++;
            continue;
          }
          seenImportable.add(source);
          if (data.limit && result.selectedMessages >= data.limit) continue;
          result.selectedMessages++;
          if (isGroupJid(key.remoteJid)) result.selectedGroupMessages++;
          if (isLidJid(key.remoteJid)) result.selectedProvisionalLidMessages++;
          if (!dryRun) {
            const peer = toCanonicalHistoryJid(key.remoteJid);
            const nativePeer = (rawKeys.get(message.id) as { remoteJid?: string })?.remoteJid;
            selection.push({
              id: message.id,
              source,
              peer,
              fingerprint: historySourceFingerprint(message),
              ...(isLidJid(nativePeer) ? { nativeLid: nativePeer } : {}),
            });
            const timestamps = identityTimestamps.get(peer);
            identityTimestamps.set(peer, {
              first: timestamps?.first ?? message.messageTimestamp,
              last: message.messageTimestamp,
            });
            const donors = identityDonors.get(peer) || { first: message.id, last: message.id };
            donors.last = message.id;
            const peerName = incomingWhatsappName(message);
            if (!identityPushNames.has(peer) && peerName) {
              identityPushNames.set(peer, peerName);
              donors.name = message.id;
            }
            identityDonors.set(peer, donors);
          }
        }
      }
      // Every metadata donor (including a later page) is version-checked and
      // locked before the dependent write, not only when its own turn arrives.
      const selectedById = new Map(selection.map((entry) => [entry.id, entry]));
      if (!dryRun)
        for (let offset = 0; offset < selection.length; offset += HISTORY_PAGE_SIZE) {
          const planned = selection.slice(offset, offset + HISTORY_PAGE_SIZE);
          const needed = new Map(planned.map((entry) => [entry.id, entry]));
          for (const entry of planned) {
            const donors = identityDonors.get(entry.peer);
            for (const id of [donors.first, donors.last, donors.name].filter(Boolean))
              needed.set(id, selectedById.get(id));
          }
          const routing = new Map<string, { id: string; fingerprint: string }>();
          const externalLids = new Set<string>();
          for (const entry of needed.values())
            if (entry.nativeLid) {
              const donor = mappingSources.get(entry.nativeLid);
              if (donor) routing.set(donor.id, donor);
              else externalLids.add(entry.nativeLid);
            }
          const selectedRows = new Map<string, MessageModel>();
          const identityNames = await this.getGroupIdentityNames(
            instance,
            planned.map((entry) => ({ key: { remoteJid: entry.peer } }) as unknown as MessageModel),
          );
          const chatwootUser = await chatwootImport.getChatwootUser(provider);
          const imported = await withLockedHistoryDependencies(
            this.configService.get<Database>('DATABASE').CONNECTION.URI,
            instance.instanceName,
            [...needed.keys(), ...routing.keys()],
            async (rows) => {
              for (const row of rows) {
                const donor = routing.get(row.id);
                if (
                  donor &&
                  historySourceFingerprint({ key: row.key, timestamp: row.messageTimestamp }) !== donor.fingerprint
                )
                  throw new Error('Stored history routing dependency changed; refresh before retry');
              }
              const normalized = await normalizeStoredHistoryMessages(
                rows.filter((row) => needed.has(row.id)),
                [],
                undefined,
                {
                  lidMap,
                  retainProviderAliases: this.configService.get<Chatwoot>('CHATWOOT').PROVIDER_CONVERSATION_BINDINGS,
                  includeGroups: scope === 'groups' || scope === 'all',
                  includeUnresolvedLids: unresolvedLidMode === 'provisional' && (scope === 'direct' || scope === 'all'),
                },
              );
              const byId = new Map(normalized.messages.map((message) => [message.id, message]));
              for (const row of rows)
                if (needed.has(row.id)) {
                  const message = byId.get(row.id);
                  if (!message || historySourceFingerprint(message) !== needed.get(row.id).fingerprint)
                    throw new Error('Stored history source changed between planning and import; refresh before retry');
                  if (planned.some((entry) => entry.id === row.id)) selectedRows.set(row.id, message);
                }
            },
            async (signal) => {
              for (const lid of externalLids) {
                const current = await this.resolvePhoneJidForLid(instance, lid);
                if ((isPhoneJid(current) ? current : null) !== (lidMap.get(lid) || null))
                  throw new Error('Stored history live routing dependency changed; refresh before retry');
              }
              signal.throwIfAborted();

              const scope = createHistoryDatabaseScope(postgresClient.getChatwootConnection(), signal);
              try {
                const selected = planned.map((entry) => selectedRows.get(entry.id));
                return await chatwootImport.importHistoryMessages(instance, this, inbox, provider, {
                  messages: selected,
                  identityNames,
                  identityTimestamps,
                  identityPushNames,
                  database: scope.database,
                  chatwootUser,
                });
              } finally {
                await scope.close();
              }
            },
          );
          if (!Number.isInteger(imported))
            throw new Error(`Chatwoot history import failed for ${instance.instanceName}`);
          const applied = await chatwootImport.getExistingSourceIds(
            planned.map((entry) => entry.source),
            undefined,
            inbox.id,
          );
          if (applied.size !== planned.length)
            throw new Error(`Chatwoot history batch only applied ${applied.size}/${planned.length}`);
          result.importedMessages += Number(imported);
          result.appliedMessages += applied.size;
        }
      result.unresolvedLidChats = unresolvedChats.size;
      result.groupMessagesSkipped = scope === 'direct' ? result.groupMessages : 0;
      const includeProvisional = unresolvedLidMode === 'provisional' && scope !== 'groups';
      result.unresolvedLidMessagesSkipped = includeProvisional ? 0 : result.unresolvedLidMessages;
      result.unresolvedLidChatsSkipped = includeProvisional ? 0 : result.unresolvedLidChats;
      if (!dryRun) {
        if (result.selectedMessages) await this.waMonitor.waInstances[instance.instanceName]?.clearCacheChatwoot?.();
        if (scope === 'all' && unresolvedLidMode === 'provisional') await this.enableExtendedHistorySync(instance);
      }
      return result;
    } finally {
      releaseWriter();
      releaseCapacity();
    }
  }

  public async syncStoredHistoryBatch(instance: InstanceDto, data: ChatwootHistorySyncBatchDto) {
    if (!this.isImportHistoryAvailable()) {
      throw new BadRequestException('Chatwoot history import database connection is not configured');
    }
    if (data.contractVersion !== '2026-08-01' || data.dryRun !== false) {
      throw new BadRequestException('Unsupported Chatwoot cached history batch contract');
    }
    const releaseWriter = tryAcquireHistoryWriter(instance.instanceName);
    if (!releaseWriter) {
      throw new BadRequestException(`Chatwoot history sync is already running for ${instance.instanceName}`);
    }
    try {
      const provider = await this.getProvider(instance);
      if (!provider?.importMessages) {
        throw new BadRequestException(`Chatwoot message import is disabled for ${instance.instanceName}`);
      }

      const context = await this.clientCw(instance);
      if (!context) {
        throw new BadRequestException(`Chatwoot client is not available for ${instance.instanceName}`);
      }
      const inbox = await this.getInbox(instance);
      if (!inbox) {
        throw new BadRequestException(`Chatwoot inbox is not available for ${instance.instanceName}`);
      }

      const requestedSourceIds = new Set<string>();
      const requestedDatabaseIds = new Set<string>();
      for (const entry of data.messages) {
        const databaseId = String(entry.message.id || '');
        const key = entry.message.key as { id?: unknown };
        const canonicalSourceId = typeof key?.id === 'string' ? toChatwootSourceId(key.id) : '';
        if (!databaseId || canonicalSourceId !== entry.sourceId) {
          throw new BadRequestException('Cached history message source id does not match its embedded payload');
        }
        if (requestedSourceIds.has(entry.sourceId) || requestedDatabaseIds.has(databaseId)) {
          throw new BadRequestException('Cached history batch contains duplicate messages');
        }
        requestedSourceIds.add(entry.sourceId);
        requestedDatabaseIds.add(databaseId);
      }

      const storedMessages = await this.prismaRepository.message.findMany({
        where: {
          Instance: { name: instance.instanceName },
          id: { in: Array.from(requestedDatabaseIds) },
        },
      });
      const storedById = new Map(storedMessages.map((message) => [message.id, message]));
      const authoritativeMessages = data.messages.map((entry) => {
        const stored = storedById.get(String(entry.message.id));
        const storedKey = stored?.key as { id?: unknown } | undefined;
        if (!stored || typeof storedKey?.id !== 'string' || toChatwootSourceId(storedKey.id) !== entry.sourceId) {
          throw new BadRequestException('Cached history message is not available for the requested instance');
        }
        return stored;
      });

      const lidMappingRefresh = data.refreshLidMappings
        ? await this.refreshKnownLidMappings(instance, authoritativeMessages)
        : { attemptedPhoneJids: 0, refreshedMappings: 0 };
      const normalized = await normalizeStoredHistoryMessages(
        authoritativeMessages,
        authoritativeMessages,
        (lid) => this.resolvePhoneJidForLid(instance, lid),
        {
          retainProviderAliases: this.configService.get<Chatwoot>('CHATWOOT').PROVIDER_CONVERSATION_BINDINGS,
          includeGroups: data.scope === 'groups' || data.scope === 'all',
          includeUnresolvedLids:
            data.unresolvedLidMode === 'provisional' && (data.scope === 'direct' || data.scope === 'all'),
        },
      );
      const scopedMessages = normalized.messages.filter((message: any) => {
        const remoteJid = message.key?.remoteJid;
        if (data.scope === 'groups') return isGroupJid(remoteJid);
        if (data.scope === 'direct') return !isGroupJid(remoteJid);
        return true;
      });
      const { messages: uniqueMessages, duplicateMessages: duplicateSourceMessagesSkipped } =
        dedupeHistoryMessagesBySourceId(scopedMessages);
      const existingSourceIds = await chatwootImport.getExistingSourceIds(
        Array.from(requestedSourceIds),
        undefined,
        inbox.id,
      );
      const missingMessages = uniqueMessages.filter(
        (message: any) => !existingSourceIds.has(toChatwootSourceId(message.key.id)),
      );
      const importableMessages = missingMessages.filter((message: any) =>
        Boolean(chatwootImport.getContentMessage(this, message)),
      );

      let importedMessages = 0;
      let appliedMessages = 0;
      if (importableMessages.length > 0) {
        const identityNames = await this.getGroupIdentityNames(instance, importableMessages);
        const imported = await chatwootImport.importHistoryMessages(instance, this, inbox, provider, {
          messages: importableMessages,
          identityNames,
        });
        if (!Number.isInteger(imported)) {
          throw new Error(`Chatwoot cached history import failed for ${instance.instanceName}`);
        }
        importedMessages = Number(imported);
        const appliedSourceIds = await chatwootImport.getExistingSourceIds(
          importableMessages.map((message: any) => message.key.id),
          undefined,
          inbox.id,
        );
        if (appliedSourceIds.size !== importableMessages.length) {
          throw new Error(
            `Chatwoot cached history import only applied ${appliedSourceIds.size}/${importableMessages.length} messages for ${instance.instanceName}`,
          );
        }
        appliedMessages = appliedSourceIds.size;
        await this.waMonitor.waInstances[instance.instanceName]?.clearCacheChatwoot?.();
      }
      if (data.scope === 'all' && data.unresolvedLidMode === 'provisional') {
        await this.enableExtendedHistorySync(instance);
      }

      return {
        contractVersion: '2026-08-01',
        status: 'completed',
        instanceName: instance.instanceName,
        inboxId: inbox.id,
        providerEnabled: Boolean(provider.enabled),
        scope: data.scope,
        unresolvedLidMode: data.unresolvedLidMode,
        attemptedPhoneJids: lidMappingRefresh.attemptedPhoneJids,
        refreshedLidMappings: lidMappingRefresh.refreshedMappings,
        sourceMessages: data.messages.length,
        existingMessages: existingSourceIds.size,
        selectedMessages: data.messages.length,
        importedMessages,
        appliedMessages,
        unsupportedMessagesSkipped: missingMessages.length - importableMessages.length,
        duplicateSourceMessagesSkipped,
        processedSourceIds: Array.from(requestedSourceIds),
      };
    } finally {
      releaseWriter();
    }
  }

  private async getStoredHistoryRecoveryInbox(provider: ChatwootModel): Promise<inbox | null> {
    const result = await this.pgClient.query('SELECT id FROM inboxes WHERE account_id = $1 AND name = $2 ORDER BY id', [
      provider.accountId,
      provider.nameInbox,
    ]);
    const inboxId = uniqueHistoryRecoveryInboxId(result?.rows || []);
    if (!inboxId) {
      this.logger.warn(
        `Expected exactly one Chatwoot recovery inbox for account ${provider.accountId} and name ${provider.nameInbox}`,
      );
      return null;
    }

    return { id: inboxId } as inbox;
  }

  public async getStoredHistoryRecoveryCapability(instance: InstanceDto) {
    if (!this.isImportHistoryAvailable()) {
      throw new BadRequestException('Chatwoot history import database connection is not configured');
    }
    const provider = await this.getProvider(instance);
    if (!provider?.importMessages) {
      throw new BadRequestException(`Chatwoot message import is disabled for ${instance.instanceName}`);
    }
    const inbox = await this.getStoredHistoryRecoveryInbox(provider);
    if (!inbox) {
      throw new BadRequestException(`Chatwoot inbox is not available for ${instance.instanceName}`);
    }
    return {
      contractVersion: '2026-08-28',
      maxBatchSize: 500,
      operation: 'destination-aware-recovery',
      recoveryModes: ['standard', 'maximize'],
      ...historyRecoveryDestination(provider.accountId, inbox.id),
    };
  }

  public async reconcileStoredHistoryMappings(instance: InstanceDto, data: ChatwootHistoryMappingReconcileDto) {
    if (
      !this.isImportHistoryAvailable() ||
      !this.configService.get<Chatwoot>('CHATWOOT').PROVIDER_CONVERSATION_BINDINGS ||
      data.contractVersion !== '2026-10-08' ||
      typeof data.dryRun !== 'boolean' ||
      !Array.isArray(data.messages) ||
      data.messages.length < 1 ||
      data.messages.length > 250
    )
      throw new BadRequestException('Invalid bounded history mapping contract');
    const releaseWriter = tryAcquireHistoryWriter(instance.instanceName);
    if (!releaseWriter) throw new BadRequestException('Chatwoot history writer is already running');
    try {
      const provider = await this.getProvider(instance);
      if (!provider?.enabled || !provider.importMessages)
        throw new BadRequestException('Chatwoot history import is disabled');
      const inbox = await this.getStoredHistoryRecoveryInbox(provider);
      if (
        !inbox ||
        !matchesHistoryRecoveryDestination(
          data.expectedDestinationKey,
          data.expectedInboxId,
          provider.accountId,
          inbox.id,
        )
      )
        throw new BadRequestException('Chatwoot history mapping destination changed');
      const ids = data.messages.map((entry) => String(entry.message?.id || ''));
      const sources = data.messages.map((entry) => entry.sourceId);
      if (ids.some((id) => !id) || new Set(ids).size !== ids.length || new Set(sources).size !== sources.length)
        throw new BadRequestException('History mapping batch contains duplicate or absent identities');
      const stored = await this.prismaRepository.message.findMany({
        where: { Instance: { name: instance.instanceName }, id: { in: ids } },
      });
      const updates = await this.prismaRepository.messageUpdate.findMany({
        where: { Instance: { name: instance.instanceName }, messageId: { in: ids }, status: 'EDITED' },
        select: { messageId: true },
      });
      const edited = new Set(updates.map((row) => row.messageId));
      const selected = data.messages.map((entry) => {
        const row = stored.find((item) => item.id === entry.message.id);
        const key = row?.key as { id?: string; fromMe?: boolean };
        if (
          !row ||
          typeof key?.id !== 'string' ||
          typeof key.fromMe !== 'boolean' ||
          toChatwootSourceId(key.id) !== entry.sourceId ||
          (key.fromMe ? 'outgoing' : 'incoming') !== entry.expectedDirection ||
          row.messageTimestamp !== entry.message.messageTimestamp ||
          row.messageType !== entry.message.messageType ||
          !isDeepStrictEqual(row.key, entry.message.key) ||
          !isDeepStrictEqual(row.message, entry.message.message) ||
          classifyCachedHistoryRecord(row, row.status === 'EDITED' || edited.has(row.id)) !== 'ordinary'
        )
          throw new BadRequestException('History mapping requires the current exact ordinary source version');
        return row;
      });
      const outcomes = [];
      for (const row of selected)
        outcomes.push(
          await reconcileHistoryMessageBinding(
            postgresClient.getChatwootConnection(),
            this.prismaRepository,
            row,
            Number(provider.accountId),
            inbox.id,
            data.dryRun,
          ),
        );
      return {
        contractVersion: data.contractVersion,
        dryRun: data.dryRun,
        ...historyRecoveryDestination(provider.accountId, inbox.id),
        selectedMessages: selected.length,
        outcomes,
      };
    } finally {
      releaseWriter();
    }
  }

  public async syncStoredHistoryRecoveryBatch(
    instance: InstanceDto,
    data: ChatwootHistoryRecoveryBatchDto,
    historyIngress = false,
  ) {
    if (!this.isImportHistoryAvailable()) {
      throw new BadRequestException('Chatwoot history import database connection is not configured');
    }
    if (data.contractVersion !== '2026-08-28' || data.dryRun !== false) {
      throw new BadRequestException('Unsupported Chatwoot destination-aware recovery contract');
    }
    const releaseWriter = tryAcquireHistoryWriter(instance.instanceName);
    if (!releaseWriter) {
      throw new BadRequestException(`Chatwoot history sync is already running for ${instance.instanceName}`);
    }
    try {
      const provider = await this.getProvider(instance);
      // Late messages from the queue also go to a number without the import.
      const link = historyIngress && !provider?.importMessages ? await this.numberLinks.get(instance.instanceId) : null;
      const allowed = (settings: ChatwootModel) =>
        data.messages.every(({ message }) => mayGoHistoryWay(settings, link, Number(message.messageTimestamp)));
      if (!provider || !allowed(provider)) {
        throw new BadRequestException(`Chatwoot message import is disabled for ${instance.instanceName}`);
      }
      const inbox = await this.getStoredHistoryRecoveryInbox(provider);
      if (!inbox) {
        throw new BadRequestException(`Chatwoot inbox is not available for ${instance.instanceName}`);
      }
      const destination = historyRecoveryDestination(provider.accountId, inbox.id);
      if (
        !matchesHistoryRecoveryDestination(
          data.expectedDestinationKey,
          data.expectedInboxId,
          provider.accountId,
          inbox.id,
        )
      ) {
        throw new BadRequestException(
          `Chatwoot destination changed for ${instance.instanceName}; refresh capability before recovery`,
        );
      }

      const requestedSourceIds = new Set<string>();
      const requestedDatabaseIds = new Set<string>();
      for (const entry of data.messages) {
        const databaseId = String(entry.message.id || '');
        const key = entry.message.key as { id?: unknown; fromMe?: unknown };
        const canonicalSourceId = typeof key?.id === 'string' ? toChatwootSourceId(key.id) : '';
        const embeddedDirection = typeof key?.fromMe === 'boolean' ? (key.fromMe ? 'outgoing' : 'incoming') : undefined;
        if (!databaseId || canonicalSourceId !== entry.sourceId || embeddedDirection !== entry.expectedDirection) {
          throw new BadRequestException('Cached history message identity does not match its bound payload');
        }
        if (requestedSourceIds.has(entry.sourceId) || requestedDatabaseIds.has(databaseId)) {
          throw new BadRequestException('Cached history batch contains duplicate messages');
        }
        requestedSourceIds.add(entry.sourceId);
        requestedDatabaseIds.add(databaseId);
      }

      const storedMessages = await this.prismaRepository.message.findMany({
        where: {
          Instance: { name: instance.instanceName },
          id: { in: Array.from(requestedDatabaseIds) },
        },
      });
      const storedById = new Map(storedMessages.map((message) => [message.id, message]));
      const authoritativeMessages = data.messages.map((entry) => {
        const stored = storedById.get(String(entry.message.id));
        const storedKey = stored?.key as { id?: unknown; fromMe?: unknown } | undefined;
        if (!stored || typeof storedKey?.id !== 'string' || toChatwootSourceId(storedKey.id) !== entry.sourceId) {
          throw new BadRequestException('Cached history message is not available for the requested instance');
        }
        const authoritativeDirection =
          typeof storedKey.fromMe === 'boolean' ? (storedKey.fromMe ? 'outgoing' : 'incoming') : undefined;
        if (authoritativeDirection !== entry.expectedDirection) {
          throw new BadRequestException('Cached history message direction changed in authoritative storage');
        }
        if (
          stored.messageTimestamp !== entry.message.messageTimestamp ||
          !isDeepStrictEqual(stored.key, entry.message.key) ||
          !isDeepStrictEqual(stored.message, entry.message.message)
        ) {
          throw new BadRequestException('Cached history source version changed; refresh before recovery');
        }
        return stored;
      });
      const retainedEdits = await this.prismaRepository.messageUpdate.findMany({
        where: {
          Instance: { name: instance.instanceName },
          messageId: { in: Array.from(requestedDatabaseIds) },
          status: 'EDITED',
        },
        select: { messageId: true },
      });
      const editedIds = new Set(retainedEdits.map((edit) => edit.messageId));
      // Polls, invitations and company messages from the queue go in as text, like live ones. An import of a number's
      // whole history keeps its own rules.
      const kindMarks = new Map<string, object>(
        historyIngress
          ? authoritativeMessages
              .filter(
                (message) =>
                  message.status !== 'EDITED' &&
                  !editedIds.has(message.id) &&
                  messageKindText(message.message) !== undefined,
              )
              .map((message) => [message.id, messageKindMarks(message.message)])
          : [],
      );
      const classifications = new Map(
        authoritativeMessages.map((message) => [
          toChatwootSourceId((message.key as { id: string }).id),
          kindMarks.has(message.id)
            ? 'ordinary'
            : classifyCachedHistoryRecord(message, message.status === 'EDITED' || editedIds.has(message.id)),
        ]),
      );
      const missingPlaintextOriginals = new Map<
        string,
        { source: MessageModel; proof: IgnoredMissingPlaintextOriginalProof }
      >();
      for (const source of authoritativeMessages) {
        const sourceId = toChatwootSourceId((source.key as { id: string }).id);
        if (classifications.get(sourceId) !== 'plaintext_edit') continue;
        const proof = await captureMissingPlaintextEditOriginal(
          source,
          this.prismaRepository.message,
          Number(provider.accountId),
          inbox.id,
        );
        if (!proof)
          throw new Error(
            'Retained plaintext edit has an original; explicit latest-version reconciliation is required',
          );
        missingPlaintextOriginals.set(sourceId, { source, proof });
      }
      const editedMessages = authoritativeMessages.filter((message) => {
        const classification = classifications.get(toChatwootSourceId((message.key as { id: string }).id));
        return (
          (message.status === 'EDITED' || editedIds.has(message.id)) &&
          (classification === 'ordinary' ||
            classification === 'unavailable_image_edit' ||
            classification === 'unavailable_text_edit' ||
            classification === 'unavailable_document_edit' ||
            classification === 'unavailable_audio_edit' ||
            classification === 'unavailable_other_edit')
        );
      });
      const encryptedEdits = authoritativeMessages.filter(
        (message) => classifications.get(toChatwootSourceId((message.key as { id: string }).id)) === 'encrypted_edit',
      );
      const readEncryptedEditState = async (envelope: MessageModel, target: MessageModel) => {
        const [sourceRows, targetUpdates, competitors] = await Promise.all([
          this.prismaRepository.message.findMany({
            where: { instanceId: envelope.instanceId, id: { in: [envelope.id, target.id] } },
          }),
          this.prismaRepository.messageUpdate.findMany({
            where: { instanceId: envelope.instanceId, messageId: target.id, status: 'EDITED' },
          }),
          this.prismaRepository.message.findMany({
            where: {
              instanceId: envelope.instanceId,
              id: { not: envelope.id },
              messageTimestamp: { gte: envelope.messageTimestamp },
              OR: [
                {
                  message: {
                    path: ['secretEncryptedMessage', 'targetMessageKey', 'id'],
                    equals: (target.key as any).id,
                  },
                },
                { message: { path: ['protocolMessage', 'key', 'id'], equals: (target.key as any).id } },
                {
                  message: {
                    path: ['editedMessage', 'message', 'protocolMessage', 'key', 'id'],
                    equals: (target.key as any).id,
                  },
                },
              ],
            },
          }),
        ]);
        const byId = (rows: any[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
        return { sourceRows: byId(sourceRows), targetUpdates: byId(targetUpdates), competitors: byId(competitors) };
      };
      const missingEncryptedOriginals = new Map<
        string,
        { source: MessageModel; proof: IgnoredMissingEncryptedOriginalProof }
      >();
      const encryptedTargets = new Map<string, MessageModel>();
      const encryptedStates = new Map<string, Awaited<ReturnType<typeof readEncryptedEditState>>>();
      const unavailableOriginalTargets = new Set<string>();
      const selectedEncryptedOriginals = new Set<string>();
      const existingSelectedEncryptedOriginals = new Set<string>();
      const unavailableOriginalEdits = new Map<
        string,
        {
          source: MessageModel;
          target: MessageModel;
          state: UnavailableOriginalEditState;
          proof: UnavailableOriginalEditProof;
        }
      >();

      const recoveredEdits: Array<{ envelope: MessageModel; target: MessageModel; recovered: MessageModel }> = [];
      const supersededEdits = new Map<string, SupersededHistoryEdit>();
      const ignoredEdits = new Map<
        string,
        { envelope: MessageModel; target: MessageModel; kind: IgnoredHistoryEditKind; rejection: string }
      >();
      for (const message of authoritativeMessages) {
        const sourceId = toChatwootSourceId((message.key as { id: string }).id);
        if (classifications.get(sourceId) === 'conflicting_text_edit')
          ignoredEdits.set(sourceId, {
            envelope: message,
            target: message,
            kind: 'conflicting',
            rejection: CONFLICTING_TEXT_EDIT_REJECTION,
          });
      }
      for (const envelope of encryptedEdits) {
        const targetKey = (envelope.message as any).secretEncryptedMessage.targetMessageKey;
        const matches = await this.prismaRepository.message.findMany({
          where: { instanceId: envelope.instanceId, key: { path: ['id'], equals: targetKey.id } },
        });
        if (matches.length === 0) {
          const proof = await captureMissingEncryptedEditOriginal(
            envelope,
            this.prismaRepository.message,
            Number(provider.accountId),
            inbox.id,
          );
          if (!proof) throw new Error('Missing encrypted edit original appeared before qualification');
          missingEncryptedOriginals.set(proof.sourceId, { source: envelope, proof });
          continue;
        }
        if (matches.length !== 1) throw new Error('Retained encrypted edit original is ambiguous');
        const target = matches[0];
        assertIgnoredEditOriginalIdentity(envelope, target);
        const state = await readEncryptedEditState(envelope, target);
        if (
          state.sourceRows.length !== 2 ||
          !state.sourceRows.some((row) => isDeepStrictEqual(row, envelope)) ||
          !state.sourceRows.some((row) => isDeepStrictEqual(row, target))
        )
          throw new Error('Retained encrypted edit source or original rotated');
        const verified = await chatwootImport.getVerifiedRecoverySourceIds([target], inbox.id, provider);
        const targetSourceId = toChatwootSourceId((target.key as { id: string }).id);
        const selectedTarget = authoritativeMessages.filter((message) => message.id === target.id);
        const selectedAvailableOriginal =
          selectedTarget.length === 1 &&
          isDeepStrictEqual(selectedTarget[0], target) &&
          classifications.get(targetSourceId) === 'ordinary' &&
          target.chatwootMessageId == null &&
          target.chatwootInboxId == null &&
          target.chatwootConversationId == null;
        if (verified.has(targetSourceId) && selectedAvailableOriginal) {
          selectedEncryptedOriginals.add(target.id);
          existingSelectedEncryptedOriginals.add(target.id);
        }
        if (!verified.has(targetSourceId)) {
          if (!isUnavailableNullEditOriginal(target)) {
            if (!selectedAvailableOriginal)
              throw new Error('Retained encrypted edit requires an existing unique destination original');
            selectedEncryptedOriginals.add(target.id);
          } else {
            if (
              encryptedEdits.filter(
                (edit) => (edit.message as any).secretEncryptedMessage.targetMessageKey.id === (target.key as any).id,
              ).length !== 1
            )
              throw new Error('Unavailable encrypted edit original has competing requested edits');
            const proof = await chatwootImport.captureUnavailableOriginalEdit(
              envelope,
              target,
              state,
              inbox.id,
              provider,
            );
            unavailableOriginalEdits.set(proof.sourceId, { source: envelope, target, state, proof });
            unavailableOriginalTargets.add(target.id);
          }
        }
        encryptedTargets.set(envelope.id, target);
        encryptedStates.set(envelope.id, state);
      }
      const qualifiedEncryptedEdits = encryptedEdits.filter(
        (envelope) => !missingEncryptedOriginals.has(toChatwootSourceId((envelope.key as { id: string }).id)),
      );
      const assertEncryptedEditCurrent = async (envelope: MessageModel, target: MessageModel) => {
        if (!isDeepStrictEqual(await readEncryptedEditState(envelope, target), encryptedStates.get(envelope.id)))
          throw new Error('Retained encrypted edit source, ordering or current original rotated');
      };
      for (const envelope of qualifiedEncryptedEdits) {
        const target = encryptedTargets.get(envelope.id)!;
        const state = encryptedStates.get(envelope.id)!;
        if (unavailableOriginalTargets.has(target.id)) continue;
        const sameTarget = qualifiedEncryptedEdits.filter((edit) => encryptedTargets.get(edit.id)?.id === target.id);
        if (state.competitors.length) {
          if (sameTarget.length !== 1 || state.targetUpdates.length || target.status === 'EDITED')
            throw new Error('Superseded provider edit current original ordering is ambiguous');
          const newerState = await readEncryptedEditState(state.competitors[0], target);
          const qualified = qualifySupersededHistoryEdit(envelope, target, state, newerState);
          supersededEdits.set(toChatwootSourceId((envelope.key as { id: string }).id), qualified);
          ignoredEdits.set(toChatwootSourceId((envelope.key as { id: string }).id), {
            envelope,
            target,
            kind: 'conflicting',
            rejection: 'retained_edit_superseded_by_authenticated_newer_source',
          });
          continue;
        }
        if (
          sameTarget.length > 1 ||
          state.targetUpdates.length ||
          state.competitors.length ||
          target.status === 'EDITED'
        ) {
          ignoredEdits.set(toChatwootSourceId((envelope.key as { id: string }).id), {
            envelope,
            target,
            kind: 'conflicting',
            rejection: 'retained_edit_order_conflict',
          });
          continue;
        }
        try {
          recoveredEdits.push({ envelope, target, recovered: recoverEncryptedHistoryEdit(envelope, target) });
        } catch (error) {
          const kind = ignoredHistoryEditFailure(error);
          if (!kind) throw error;
          ignoredEdits.set(toChatwootSourceId((envelope.key as { id: string }).id), {
            envelope,
            target,
            kind,
            rejection: (error as Error).message,
          });
        }
      }
      const albumParents = authoritativeMessages.filter(
        (message) => classifications.get(toChatwootSourceId((message.key as { id: string }).id)) === 'album_container',
      );
      const albumPreservation = await preserveAlbumContainers(
        albumParents,
        this.prismaRepository.message,
        postgresClient.getChatwootConnection(),
        Number(provider.accountId),
        inbox.id,
        'container_only',
        async (parent) => {
          const wa = this.waMonitor.waInstances[instance.instanceName] as any;
          const registered = await this.prismaRepository.instance.findUnique({
            where: { id: parent.instanceId },
            select: { id: true, name: true, ownerJid: true },
          });
          if (
            !registered ||
            registered.name !== instance.instanceName ||
            (instance.instanceId && registered.id !== instance.instanceId) ||
            wa?.instanceId !== registered.id ||
            wa?.connectionStatus?.state !== 'open'
          )
            throw new Error('Direct album receiving owner is unproved');
          // Local authenticated state getter only: no native RPC, reupload or provider action.
          const { me } = await wa.baileysGetAuthState();
          return {
            instanceId: registered.id,
            accountID: Number(provider.accountId),
            inboxID: inbox.id,
            registeredPN: registered.ownerJid,
            livePN: me?.id,
            liveLID: me?.lid,
          };
        },
      );
      const ordinaryMessages = authoritativeMessages.filter(
        (message) => classifications.get(toChatwootSourceId((message.key as { id: string }).id)) === 'ordinary',
      );
      await albumPreservation.assertCurrent();
      const preparedBySourceId = new Map(
        ordinaryMessages.map((message) => {
          const sourceId = toChatwootSourceId((message.key as { id: string }).id);
          const display = kindMarks.has(message.id)
            ? messageKindAsText(message)
            : ['associatedChildMessage', 'ephemeralMessage'].includes(message.messageType)
              ? {
                  ...message,
                  messageType: retainedHistoryMedia(message).type,
                  message: retainedHistoryDisplayBody(message),
                }
              : message;
          const prepared =
            data.recoveryMode === 'maximize' &&
            !['lottieStickerMessage', 'buttonsMessage'].includes(message.messageType)
              ? prepareStoredHistoryRecoveryMessage(display)
              : { message: display, recovery: 'native' as const, reason: 'standard_mode' };
          return [sourceId, prepared] as const;
        }),
      );
      const preparedMessages = ordinaryMessages.map((message) => {
        const sourceId = toChatwootSourceId((message.key as { id: string }).id);
        return preparedBySourceId.get(sourceId)?.message || message;
      });

      const lidMappingRefresh = data.refreshLidMappings
        ? await this.refreshKnownLidMappings(instance, authoritativeMessages)
        : { attemptedPhoneJids: 0, refreshedMappings: 0 };
      const normalized = await normalizeStoredHistoryMessages(
        preparedMessages,
        authoritativeMessages,
        (lid) => this.resolvePhoneJidForLid(instance, lid),
        {
          retainProviderAliases: this.configService.get<Chatwoot>('CHATWOOT').PROVIDER_CONVERSATION_BINDINGS,
          includeGroups: data.scope === 'groups' || data.scope === 'all',
          includeUnresolvedLids:
            data.unresolvedLidMode === 'provisional' && (data.scope === 'direct' || data.scope === 'all'),
        },
      );
      if (historyIngress) {
        const settings = await this.prismaRepository.setting.findUnique({ where: { instanceId: instance.instanceId } });
        const current = await this.prismaRepository.chatwoot.findUnique({ where: { instanceId: instance.instanceId } });
        if (
          !current?.enabled ||
          !allowed(current) ||
          this.inboundProviderFingerprint(current) !== this.inboundProviderFingerprint(provider) ||
          normalized.messages.some((message) => ignoresHistoryPeer(current, message, settings?.groupsIgnore))
        )
          throw new Error('InboundHistoryRouteIgnored');
      }
      const normalizedSourceIds = new Set(
        normalized.messages.map((message) => toChatwootSourceId((message.key as { id: string }).id)),
      );
      const scopedMessages = normalized.messages.filter((message: any) => {
        const remoteJid = message.key?.remoteJid;
        if (data.scope === 'groups') return isGroupJid(remoteJid);
        if (data.scope === 'direct') return !isGroupJid(remoteJid);
        return true;
      });
      const scopedSourceIds = new Set(
        scopedMessages.map((message) => toChatwootSourceId((message.key as { id: string }).id)),
      );
      const { messages: uniqueMessages, duplicateMessages: duplicateSourceMessagesSkipped } =
        dedupeHistoryMessagesBySourceId(scopedMessages);
      const normalizedPeerBySource = new Map(
        normalized.messages.map((message) => [
          toChatwootSourceId((message.key as { id: string }).id),
          (message.key as { remoteJid: string }).remoteJid,
        ]),
      );
      const taggedAuthorityMessages = [...authoritativeMessages, ...encryptedTargets.values()].map((message) => ({
        ...message,
        key: {
          ...(message.key as any),
          remoteJid:
            normalizedPeerBySource.get(toChatwootSourceId((message.key as { id: string }).id)) ||
            (message.key as any).remoteJid,
        },
      }));
      const taggedMediaSourceIds = await this.assertTaggedHistoryMediaStored(
        taggedAuthorityMessages,
        instance,
        provider,
        inbox.id,
      );
      const existingSourceIds = await chatwootImport.getVerifiedRecoverySourceIds(
        authoritativeMessages,
        inbox.id,
        provider,
      );
      const readUnavailableOriginalState = async (target: MessageModel): Promise<UnavailableOriginalEditState> => {
        const [current, updates] = await Promise.all([
          this.prismaRepository.message.findUnique({ where: { id: target.id } }),
          this.prismaRepository.messageUpdate.findMany({
            where: { instanceId: target.instanceId, messageId: target.id, status: 'EDITED' },
          }),
        ]);
        if (!isDeepStrictEqual(current, target)) throw new Error('Unavailable edit original native source rotated');
        return {
          sourceRows: [current],
          targetUpdates: updates.sort((a, b) => a.id.localeCompare(b.id)),
          competitors: [],
        };
      };
      // Preserve the previously proven unavailable encrypted original dependencies.
      for (const target of editedMessages.filter((row) => unavailableOriginalTargets.has(row.id))) {
        const state = await readUnavailableOriginalState(target);
        const proof = await chatwootImport.captureUnavailableOriginalEdit(target, target, state, inbox.id, provider);
        unavailableOriginalEdits.set(proof.sourceId, { source: target, target, state, proof });
      }
      const ignoredNullEdits = new Map<
        string,
        { source: MessageModel; state: UnavailableOriginalEditState; proof: IgnoredNullEditProof }
      >();
      const initiallyMissing = uniqueMessages.filter(
        (message: any) => !existingSourceIds.has(toChatwootSourceId(message.key.id)),
      );
      const cachedMedia = await prepareCachedRecoveryMedia(
        initiallyMissing.filter((message) => !kindMarks.has(message.id)).map((message) => storedById.get(message.id)!),
        (message) =>
          this.prismaRepository.media.findFirst({ where: { messageId: message.id, instanceId: message.instanceId } }),
        (name, limit, mime) => this.readCachedRecoveryObject(name, limit, mime),
        (message) => this.readRecoveryMedia(message, provider),
      );
      if (cachedMedia.size) {
        const config = this.configService.get<Chatwoot>('CHATWOOT');
        if (!config.PROVIDER_CONVERSATION_BINDINGS || !config.NATIVE_BRIDGE_TOKEN)
          throw new Error('cached_media_silent_import_unavailable');
        await this.assertSilentHistoryMediaCapability(instance, provider, inbox.id);
      }
      const currentWholeSource = await this.prismaRepository.message.findMany({
        where: { Instance: { name: instance.instanceName }, id: { in: Array.from(requestedDatabaseIds) } },
      });
      if (
        currentWholeSource.length !== authoritativeMessages.length ||
        currentWholeSource.some((row) => !isDeepStrictEqual(row, storedById.get(row.id)))
      )
        throw new Error('cached_media_whole_source_rotated_before_import');
      await chatwootImport.activateHistorySourceGuards(
        Array.from(
          new Set([
            ...requestedSourceIds,
            ...Array.from(encryptedTargets.values()).map((target) =>
              toChatwootSourceId((target.key as { id: string }).id),
            ),
          ]),
        ).filter((id) => !albumPreservation.proofs.has(id)),
        inbox.id,
      );
      const outboundBridgeSourceIds = await chatwootImport.reconcileOutboundHistoryBindings(
        authoritativeMessages,
        inbox.id,
      );
      for (const sourceId of outboundBridgeSourceIds) existingSourceIds.add(sourceId);
      const missingMessages = uniqueMessages.filter(
        (message: any) => !existingSourceIds.has(toChatwootSourceId(message.key.id)),
      );
      // Retained edits are updates, even when the original source already exists.
      // Confirm them before acknowledging this batch so the ordinary worker can retry failures.
      const editedSourceIds = new Set(
        editedMessages.map((message) => toChatwootSourceId((message.key as { id: string }).id)),
      );
      for (const { envelope, target, recovered } of recoveredEdits.filter(
        ({ target }) => !selectedEncryptedOriginals.has(target.id),
      )) {
        await assertEncryptedEditCurrent(envelope, target);
        try {
          await chatwootImport.reconcileProviderHistoryEdits([recovered], inbox.id, provider, this, true);
        } catch (error) {
          // This exact rejection occurs before applyWhatsappProviderEdit. Unknown write outcomes still stop.
          if (
            !(error instanceof Error) ||
            error.message !== 'Authenticated provider edit cannot replace a different existing edit'
          )
            throw error;
          ignoredEdits.set(toChatwootSourceId((envelope.key as { id: string }).id), {
            envelope,
            target,
            kind: 'conflicting',
            rejection: error.message,
          });
        }
      }
      const preservedEdits = await chatwootImport.reconcileProviderHistoryEdits(
        editedMessages.filter(
          (message) => !unavailableOriginalEdits.has(toChatwootSourceId((message.key as { id: string }).id)),
        ),
        inbox.id,
        provider,
        this,
        false,
        undefined,
        async (source) => {
          const state = await readUnavailableOriginalState(source);
          const proof = ignoredNullEditProof(source, state, Number(provider.accountId), inbox.id);
          ignoredNullEdits.set(proof.sourceId, { source, state, proof });
        },
      );
      const importableMessages = missingMessages.filter(
        (message: any) =>
          !cachedMedia.has(message.id) && Boolean(chatwootImport.getContentMessage(this, message, true)),
      );
      const importableSourceIds = new Set(
        importableMessages.map((message) => toChatwootSourceId((message.key as { id: string }).id)),
      );

      let importedMessages = 0;
      let appliedMessages = 0;
      let appliedSourceIds = new Set<string>();
      if (importableMessages.length > 0) {
        const identityNames = await this.getGroupIdentityNames(instance, importableMessages);
        const imported = await chatwootImport.importHistoryMessages(instance, this, inbox, provider, {
          messages: importableMessages,
          identityNames,
          kindMarks,
        });
        if (!Number.isInteger(imported)) {
          throw new Error(`Chatwoot recovery import failed for ${instance.instanceName}`);
        }
        importedMessages = Number(imported);
        appliedSourceIds = await chatwootImport.getVerifiedRecoverySourceIds(importableMessages, inbox.id, provider);
        if (appliedSourceIds.size !== importableMessages.length) {
          throw new Error(
            `Chatwoot recovery only applied ${appliedSourceIds.size}/${importableMessages.length} messages for ${instance.instanceName}`,
          );
        }
        appliedMessages = appliedSourceIds.size;
        await this.waMonitor.waInstances[instance.instanceName]?.clearCacheChatwoot?.();
      }

      for (const message of missingMessages) {
        const cached = cachedMedia.get(message.id);
        if (!cached) continue;
        const sourceId = toChatwootSourceId((message.key as { id: string }).id);
        if ((await chatwootImport.getVerifiedRecoverySourceIds([message], inbox.id, provider)).has(sourceId))
          throw new Error('cached_media_destination_rotated_before_import');
        const current = await this.prismaRepository.message.findUnique({ where: { id: message.id } });
        const original = storedById.get(message.id);
        const currentMedia = await this.prismaRepository.media.findFirst({
          where: { messageId: message.id, instanceId: message.instanceId },
        });
        if (!isDeepStrictEqual(current, original) || !isDeepStrictEqual(currentMedia, cached.media))
          throw new Error('cached_media_source_rotated_before_import');
        const mapped = chatwootImport.createMessagesMapByIdentity([message]);
        const peer = [...mapped.keys()][0];
        const fks = await chatwootImport.selectOrCreateFksFromChatwoot(
          provider,
          inbox,
          new Map([[peer, { first: message.messageTimestamp, last: message.messageTimestamp }]]),
          mapped,
          await this.getGroupIdentityNames(instance, [message]),
        );
        const conversationId = Number(fks.get(peer)?.conversation_id);
        if (!Number.isSafeInteger(conversationId) || conversationId < 1)
          throw new Error('cached_media_canonical_destination_unavailable');
        const canonical = await postgresClient.getChatwootConnection().query(
          `SELECT c.id, c.display_id FROM conversations c JOIN provider_conversation_bindings b
           ON b.conversation_id=c.id AND b.account_id=c.account_id AND b.inbox_id=c.inbox_id
           WHERE c.id=$1 AND c.account_id=$2 AND c.inbox_id=$3 AND b.provider='whatsapp' AND b.peer=$4`,
          [conversationId, Number(provider.accountId), inbox.id, peer],
        );
        const displayId = Number(canonical.rows[0]?.display_id);
        if (canonical.rows.length !== 1 || !Number.isSafeInteger(displayId) || displayId < 1)
          throw new Error('cached_media_canonical_destination_unavailable');
        const content =
          message.messageType === 'templateMessage'
            ? retainedTemplate(message.message).text
            : this.getConversationMessage(message.message);
        const uploaded = await this.sendData(
          displayId,
          Readable.from(cached.bytes),
          cached.descriptor.filename,
          (message.key as { fromMe: boolean }).fromMe ? 'outgoing' : 'incoming',
          content,
          instance,
          message,
          sourceId,
          undefined,
          provider,
          false,
          {
            inboxId: inbox.id,
            timestamp: message.messageTimestamp,
            peer,
            mimetype: cached.descriptor.mimetype,
            size: cached.descriptor.size,
            sha256: cached.descriptor.digest.toString('hex'),
            mediaType: cachedHistoryMediaType(original),
            ...([
              'associatedChildMessage',
              'templateMessage',
              'lottieStickerMessage',
              'ephemeralMessage',
              'stickerMessage',
            ].includes(original.messageType)
              ? {
                  nativeSource: {
                    message_type: original.messageType,
                    sha256: createHash('sha256').update(JSON.stringify(original)).digest('hex'),
                  },
                }
              : {}),
          },
        );
        await this.verifyRecoveryMediaDestination(message, provider, inbox.id, cached.descriptor, cached.bytes, {
          conversationId,
          displayId,
          content,
          attributes: uploaded.expectedContentAttributes,
        });
        await this.assertTaggedHistoryMediaStored([message], instance, provider, inbox.id, new Set([sourceId]));
        taggedMediaSourceIds.add(sourceId);
        appliedSourceIds.add(sourceId);
        importableSourceIds.add(sourceId);
        importedMessages++;
        appliedMessages++;
      }

      const importedEditOriginals = new Map<
        string,
        Awaited<ReturnType<typeof chatwootImport.verifyImportedHistoryEditOriginal>>
      >();
      for (const envelope of qualifiedEncryptedEdits) {
        const target = encryptedTargets.get(envelope.id)!;
        if (!selectedEncryptedOriginals.has(target.id)) continue;
        await assertEncryptedEditCurrent(envelope, target);
        const sourceId = toChatwootSourceId((target.key as { id: string }).id);
        const newlyImported = appliedSourceIds.has(sourceId) && importableSourceIds.has(sourceId);
        const verifiedPreviousImport =
          existingSelectedEncryptedOriginals.has(target.id) &&
          existingSourceIds.has(sourceId) &&
          (![
            'imageMessage',
            'audioMessage',
            'videoMessage',
            'documentMessage',
            'associatedChildMessage',
            'templateMessage',
          ].includes(target.messageType) ||
            taggedMediaSourceIds.has(sourceId));
        if (!newlyImported && !verifiedPreviousImport)
          throw new Error('Retained encrypted edit original was not imported and verified in this batch');
        const verified = await chatwootImport.getVerifiedRecoverySourceIds([target], inbox.id, provider);
        if (!verified.has(sourceId))
          throw new Error('Retained encrypted edit requires an existing unique destination original');
        importedEditOriginals.set(
          target.id,
          await chatwootImport.verifyImportedHistoryEditOriginal(target, inbox.id, provider),
        );
      }
      for (const { envelope, target, recovered } of recoveredEdits.filter(({ target }) =>
        selectedEncryptedOriginals.has(target.id),
      )) {
        await assertEncryptedEditCurrent(envelope, target);
        try {
          await chatwootImport.reconcileProviderHistoryEdits([recovered], inbox.id, provider, this, true, {
            ...importedEditOriginals.get(target.id)!,
            recoveredVersionSHA256: createHash('sha256').update(JSON.stringify(recovered)).digest('hex'),
          });
        } catch (error) {
          // This exact rejection occurs before applyWhatsappProviderEdit. Unknown write outcomes still stop.
          if (
            !(error instanceof Error) ||
            error.message !== 'Authenticated provider edit cannot replace a different existing edit'
          )
            throw error;
          ignoredEdits.set(toChatwootSourceId((envelope.key as { id: string }).id), {
            envelope,
            target,
            kind: 'conflicting',
            rejection: error.message,
          });
        }
      }
      await chatwootImport.reconcileProviderHistoryEdits(
        editedMessages.filter((message) =>
          appliedSourceIds.has(toChatwootSourceId((message.key as { id: string }).id)),
        ),
        inbox.id,
        provider,
        this,
      );

      const ignoredEditProofs = new Map();
      const captureIgnored = async (ignored: {
        envelope: MessageModel;
        target: MessageModel;
        kind: IgnoredHistoryEditKind;
        rejection: string;
      }) => {
        const sourceId = toChatwootSourceId((ignored.envelope.key as { id: string }).id);
        const superseded = supersededEdits.get(sourceId);
        if (superseded) {
          await assertEncryptedEditCurrent(ignored.envelope, ignored.target);
          if (!isDeepStrictEqual(await readEncryptedEditState(superseded.newer, ignored.target), superseded.newerState))
            throw new Error('Superseded provider edit newer source or native ordering rotated');
          return chatwootImport.captureSupersededHistoryEdit(
            ignored.envelope,
            ignored.target,
            inbox.id,
            provider,
            superseded,
          );
        }
        return chatwootImport.captureIgnoredHistoryEdit(
          ignored.envelope,
          ignored.target,
          inbox.id,
          provider,
          ignored.kind,
          ignored.rejection,
          importedEditOriginals.get(ignored.target.id),
        );
      };
      for (const envelope of qualifiedEncryptedEdits) {
        const target = encryptedTargets.get(envelope.id)!;
        await assertEncryptedEditCurrent(envelope, target);
        const ignored = ignoredEdits.get(toChatwootSourceId((envelope.key as { id: string }).id));
        if (ignored)
          ignoredEditProofs.set(toChatwootSourceId((envelope.key as { id: string }).id), await captureIgnored(ignored));
      }
      for (const [sourceId, ignored] of ignoredEdits) {
        if (classifications.get(sourceId) === 'conflicting_text_edit') {
          const current = await this.prismaRepository.message.findUnique({ where: { id: ignored.envelope.id } });
          if (!isDeepStrictEqual(current, ignored.envelope))
            throw new Error('Ignored provider edit native source rotated');
          ignoredEditProofs.set(
            sourceId,
            await chatwootImport.captureIgnoredHistoryEdit(
              ignored.envelope,
              ignored.target,
              inbox.id,
              provider,
              ignored.kind,
              ignored.rejection,
            ),
          );
        }
      }
      for (const envelope of qualifiedEncryptedEdits)
        await assertEncryptedEditCurrent(envelope, encryptedTargets.get(envelope.id)!);
      await albumPreservation.assertCurrent();
      for (const [sourceId, ignored] of ignoredEdits) {
        if (classifications.get(sourceId) === 'conflicting_text_edit') {
          const source = await this.prismaRepository.message.findUnique({ where: { id: ignored.envelope.id } });
          if (!isDeepStrictEqual(source, ignored.envelope))
            throw new Error('Ignored provider edit native source rotated');
        }
        const current = await captureIgnored(ignored);
        if (!isDeepStrictEqual(current, ignoredEditProofs.get(sourceId)))
          throw new Error('Ignored provider edit destination or media rotated before acknowledgement');
      }
      for (const envelope of qualifiedEncryptedEdits)
        await assertEncryptedEditCurrent(envelope, encryptedTargets.get(envelope.id)!);
      for (const [id, cached] of cachedMedia) {
        const current = await this.prismaRepository.message.findUnique({ where: { id } });
        const media = await this.prismaRepository.media.findFirst({
          where: { messageId: id, instanceId: current?.instanceId },
        });
        if (!isDeepStrictEqual(current, storedById.get(id)) || !isDeepStrictEqual(media, cached.media))
          throw new Error('cached_media_source_rotated_before_acknowledgement');
      }
      await this.assertTaggedHistoryMediaStored(
        taggedAuthorityMessages,
        instance,
        provider,
        inbox.id,
        taggedMediaSourceIds,
      );
      for (const [sourceId, unavailable] of unavailableOriginalEdits) {
        const state =
          unavailable.source.id === unavailable.target.id
            ? await readUnavailableOriginalState(unavailable.target)
            : await readEncryptedEditState(unavailable.source, unavailable.target);
        if (!isDeepStrictEqual(state, unavailable.state))
          throw new Error('Unavailable edit original ordering or source rotated before acknowledgement');
        const proof = await chatwootImport.captureUnavailableOriginalEdit(
          unavailable.source,
          unavailable.target,
          state,
          inbox.id,
          provider,
        );
        if (!isDeepStrictEqual(proof, unavailable.proof) || proof.sourceId !== sourceId)
          throw new Error('Unavailable edit original dependency proof rotated before acknowledgement');
      }
      for (const ignored of ignoredNullEdits.values()) {
        const state = await readUnavailableOriginalState(ignored.source);
        const proof = ignoredNullEditProof(ignored.source, state, Number(provider.accountId), inbox.id);
        if (!isDeepStrictEqual(state, ignored.state) || !isDeepStrictEqual(proof, ignored.proof))
          throw new Error('Ignored NULL edit source or provenance rotated before acknowledgement');
      }
      for (const missing of missingEncryptedOriginals.values()) {
        const proof = await captureMissingEncryptedEditOriginal(
          missing.source,
          this.prismaRepository.message,
          Number(provider.accountId),
          inbox.id,
        );
        if (!isDeepStrictEqual(proof, missing.proof))
          throw new Error('Missing encrypted edit original or source rotated before acknowledgement');
      }
      for (const missing of missingPlaintextOriginals.values()) {
        const proof = await captureMissingPlaintextEditOriginal(
          missing.source,
          this.prismaRepository.message,
          Number(provider.accountId),
          inbox.id,
        );
        if (!isDeepStrictEqual(proof, missing.proof))
          throw new Error('Missing plaintext edit original or source rotated before acknowledgement');
      }
      const outcomes = Array.from(requestedSourceIds).map((sourceId) => {
        const missingPlaintextOriginal = missingPlaintextOriginals.get(sourceId)?.proof;
        if (missingPlaintextOriginal)
          return {
            sourceId,
            status: 'skipped',
            reason: UNAVAILABLE_ORIGINAL_EDIT_REASON,
            recovery: 'unsupported',
            unavailableOriginalEdit: missingPlaintextOriginal,
          };
        const missingEncryptedOriginal = missingEncryptedOriginals.get(sourceId)?.proof;
        if (missingEncryptedOriginal)
          return {
            sourceId,
            status: 'skipped',
            reason: UNAVAILABLE_ORIGINAL_EDIT_REASON,
            recovery: 'unsupported',
            unavailableOriginalEdit: missingEncryptedOriginal,
          };
        const ignoredNullEdit = ignoredNullEdits.get(sourceId)?.proof;
        if (ignoredNullEdit)
          return {
            sourceId,
            status: 'skipped',
            reason: UNAVAILABLE_ORIGINAL_EDIT_REASON,
            recovery: 'unsupported',
            unavailableOriginalEdit: ignoredNullEdit,
          };
        const preparation = preparedBySourceId.get(sourceId);
        const classification = classifications.get(sourceId);
        const unavailableOriginalEdit = unavailableOriginalEdits.get(sourceId)?.proof;
        if (unavailableOriginalEdit)
          return {
            sourceId,
            status: 'skipped',
            reason: UNAVAILABLE_ORIGINAL_EDIT_REASON,
            recovery: 'unsupported',
            unavailableOriginalEdit,
          };
        if (classification === 'album_container')
          return {
            sourceId,
            status: 'skipped',
            reason: 'preserved_unsupported_album_container',
            recovery: 'unsupported',
            albumPreservation: albumPreservation.proofs.get(sourceId),
          };
        if (classification === 'encrypted_edit' || classification === 'conflicting_text_edit') {
          const ignoredEditPreservation = ignoredEditProofs.get(sourceId);
          if (ignoredEditPreservation)
            return {
              sourceId,
              status: 'skipped',
              reason: supersededEdits.has(sourceId) ? SUPERSEDED_HISTORY_EDIT_REASON : IGNORED_HISTORY_EDIT_REASON,
              recovery: supersededEdits.has(sourceId) ? 'native' : 'unsupported',
              ignoredEditPreservation,
            };
          return { sourceId, status: 'existing', reason: 'authenticated_provider_edit_reconciled', recovery: 'native' };
        }
        if (classification === 'pin_control' || classification === 'poll_control')
          return {
            sourceId,
            status: 'skipped',
            reason: `preserved_unsupported_${classification}`,
            recovery: 'unsupported',
          };
        if (
          classification === 'reaction_control' ||
          classification === 'encryption_control' ||
          classification === 'metadata_control'
        ) {
          return { sourceId, status: 'skipped', reason: `known_${classification}`, recovery: 'unsupported' };
        }
        if (preservedEdits.has(sourceId)) {
          return { sourceId, status: 'existing', reason: preservedEdits.get(sourceId), recovery: 'native' };
        }
        if (existingSourceIds.has(sourceId)) {
          return {
            sourceId,
            status: 'existing',
            reason: editedSourceIds.has(sourceId) ? 'provider_edit_reconciled' : 'already_in_destination',
            recovery: preparation?.recovery,
          };
        }
        if (appliedSourceIds.has(sourceId)) {
          return {
            sourceId,
            status: 'imported',
            reason: editedSourceIds.has(sourceId) ? 'provider_edit_reconciled' : preparation?.reason || 'native',
            recovery: preparation?.recovery,
          };
        }
        const reason = !normalizedSourceIds.has(sourceId)
          ? 'normalization_filtered'
          : !scopedSourceIds.has(sourceId)
            ? 'scope_filtered'
            : !importableSourceIds.has(sourceId)
              ? 'unsupported_content'
              : 'not_applied';
        if (reason === 'not_applied') {
          throw new Error(`Chatwoot recovery outcome is ambiguous for ${sourceId}`);
        }
        return { sourceId, status: 'skipped', reason, recovery: preparation?.recovery };
      });
      const skippedMessages = outcomes.filter((outcome) => outcome.status === 'skipped').length;
      const placeholderMessages = outcomes.filter(
        (outcome) => outcome.status === 'imported' && outcome.recovery === 'placeholder',
      ).length;

      // Complete dependency recaptures before changing native pointer-only metadata.
      // Skipped edits and controls do not represent a destination message to bind.
      const nativeBindings = [];
      for (const row of authoritativeMessages) {
        if (!this.configService.get<Chatwoot>('CHATWOOT').PROVIDER_CONVERSATION_BINDINGS) break;
        const sourceId = toChatwootSourceId((row.key as { id: string }).id);
        if (
          classifications.get(sourceId) !== 'ordinary' ||
          !outcomes.some(
            (outcome) => outcome.sourceId === sourceId && ['existing', 'imported'].includes(outcome.status),
          )
        )
          continue;
        nativeBindings.push(
          await reconcileHistoryMessageBinding(
            postgresClient.getChatwootConnection(),
            this.prismaRepository,
            row,
            Number(provider.accountId),
            inbox.id,
            false,
          ),
        );
      }

      if (data.scope === 'all' && data.unresolvedLidMode === 'provisional') {
        await this.enableExtendedHistorySync(instance);
      }

      return {
        contractVersion: '2026-08-28',
        status: 'completed',
        instanceName: instance.instanceName,
        ...destination,
        providerEnabled: Boolean(provider.enabled),
        scope: data.scope,
        unresolvedLidMode: data.unresolvedLidMode,
        recoveryMode: data.recoveryMode,
        attemptedPhoneJids: lidMappingRefresh.attemptedPhoneJids,
        refreshedLidMappings: lidMappingRefresh.refreshedMappings,
        sourceMessages: data.messages.length,
        existingMessages: outcomes.filter((outcome) => outcome.status === 'existing').length,
        selectedMessages: data.messages.length,
        importedMessages,
        appliedMessages,
        skippedMessages,
        placeholderMessages,
        duplicateSourceMessagesSkipped,
        processedSourceIds: Array.from(requestedSourceIds),
        nativeBindings,
        outcomes,
      };
    } finally {
      releaseWriter();
    }
  }

  private async incrementalHistorySince(instance: InstanceDto) {
    const checkpoint = await this.cache.hGet(this.historySyncCheckpointKey, instance.instanceName);
    const parsedCheckpoint = checkpoint ? dayjs(checkpoint) : null;
    return parsedCheckpoint?.isValid()
      ? parsedCheckpoint.subtract(15, 'minutes').toISOString()
      : dayjs().subtract(6, 'hours').toISOString();
  }

  public async syncLostMessages(instance: InstanceDto, requestedSince?: string) {
    try {
      if (!this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE) {
        return;
      }

      const extendedHistorySync = await this.isExtendedHistorySyncEnabled(instance);
      const since = requestedSince || (await this.incrementalHistorySince(instance));
      await enqueueIncrementalHistorySync(instance.instanceName, since, async (coalescedSince) => {
        await this.syncStoredHistory(instance, {
          dryRun: false,
          since: coalescedSince,
          scope: extendedHistorySync ? 'all' : 'direct',
          unresolvedLidMode: extendedHistorySync ? 'provisional' : 'skip',
        });
        await this.cache.hSet(this.historySyncCheckpointKey, instance.instanceName, dayjs().toISOString());
      });
    } catch (error) {
      this.logger.error(`Error on incremental Chatwoot history sync: ${formatCaughtError(error)}`);
      return;
    }
  }
}
