import { createHash, randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import {
  CHATWOOT_OUTBOUND_EXPIRED,
  ChatwootProviderDeliveryPart,
  WHATSAPP_RECIPIENT_NOT_FOUND,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-delivery-status';
import { ChatwootEvoRouteBinding } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-ingress-scope';
import { chatwootReplyReferences } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-reply-context';

export type ChatwootOutboundState =
  | 'pending'
  | 'preparing'
  | 'sending'
  | 'callback_pending'
  | 'failure_callback_pending'
  | 'completed'
  | 'ambiguous'
  | 'delete_pending'
  | 'deleted'
  | 'quarantined'
  | 'failed';

export type ChatwootOutboundPhase = 'prepare' | 'transport' | 'callback';
export type ChatwootOutboundValidation = 'valid' | 'deleted' | 'mismatch';
export type ChatwootOutboundWorkClass = 'transport' | 'maintenance' | 'any';

export interface ChatwootOutboundOrigin {
  providerId: string;
  baseUrl: string;
  accountId: number;
  inboxId: number;
  conversationId: number;
  messageId: number;
  contactInboxSourceId?: string;
  contactId?: number;
  contactInboxId?: number;
  inboxName: string;
  snapshotFingerprint: string;
  routeBinding: ChatwootEvoRouteBinding;
}

export interface ChatwootOutboundPayload {
  chatId: string;
  text: string | null;
  attachmentId?: number;
  attachmentUrl?: string;
  nativeForward?: {
    sourceChatwootMessageId: number;
    sourceWhatsappMessageId?: string;
  };
  quotedChatwootMessageId?: number;
  quotedWhatsappMessageId?: string;
  quoteText?: string;
  /** Native WhatsApp mention JIDs for group @notifications */
  mentioned?: string[];
  /**
   * Album container part: sends only WhatsApp's albumMessage header. It is not
   * a Chatwoot delivery part (no attachment, no caption, no source id callback).
   */
  album?: ChatwootOutboundAlbum;
  /** Planned WAID of this message's album container; the media joins that album. */
  albumParentWhatsappMessageId?: string;
  /** false = send text without a link preview (bbc-api system sends set content_attributes.link_preview=false). */
  linkPreview?: false;
  /**
   * Staff picked a contact in Chatwoot (content_attributes.shared_contact): the
   * customer gets a WhatsApp contact card; `text` stays the readable fallback.
   */
  sharedContact?: ChatwootOutboundSharedContact;
  /** Epoch ms after which the message may no longer leave (Chatwoot's `send_within_seconds`); absent = waits without limit. */
  sendBefore?: number;
  origin: ChatwootOutboundOrigin;
}

export interface ChatwootOutboundSharedContact {
  name: string;
  /** E.164 numbers, first one is the main number. */
  phones: string[];
}

export const MAX_SHARED_CONTACT_PHONES = 5;
const SHARED_CONTACT_PHONE = /^\+[1-9]\d{6,14}$/;

/**
 * The contact card Chatwoot asks for (content_attributes.shared_contact =
 * {name, phones}), or null when absent or malformed: then the message's text
 * goes out as before.
 */
export function chatwootSharedContact(contentAttributes: unknown): ChatwootOutboundSharedContact | null {
  const card = (contentAttributes as Record<string, any> | null | undefined)?.shared_contact;
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
  // eslint-disable-next-line no-control-regex
  const name = typeof card.name === 'string' ? card.name.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';
  if (!name || name.length > 100) return null;
  if (!Array.isArray(card.phones) || card.phones.length === 0 || card.phones.length > MAX_SHARED_CONTACT_PHONES) {
    return null;
  }
  const phones = [...new Set(card.phones.map((phone: unknown) => (typeof phone === 'string' ? phone.trim() : '')))];
  if (!phones.every((phone: string) => SHARED_CONTACT_PHONE.test(phone))) return null;
  return { name, phones: phones as string[] };
}

export interface ChatwootOutboundAlbum {
  expectedImageCount: number;
  expectedVideoCount: number;
}

export interface ChatwootOutboundPart {
  operationKey: string;
  messageSetHash: string;
  partIdentity: string;
  partIndex: number;
  partCount: number;
  plannedWhatsappMessageId: string;
  laneKey: string;
  payload: ChatwootOutboundPayload;
}

export interface StoredChatwootOutboundOperation extends ChatwootOutboundPart {
  id: string;
  instanceId: string;
  chatwootMessageId: number;
  chatwootInboxId: number;
  chatwootConversationId: number;
  state: ChatwootOutboundState;
  whatsappMessageId?: string;
  preparationAttempts: number;
  sendAttempts: number;
  transportOutcomeUnresolved: boolean;
  callbackAttempts: number;
  claimGeneration: number;
  webhookDeliveryId?: string;
  laneKey: string;
  laneSequence: bigint;
  webhookReceivedAt?: Date;
  messageCreatedAt?: Date;
  createdAt?: Date;
  claimedAt?: Date;
  validatedAt?: Date;
  sendStartedAt?: Date;
  sentAt?: Date;
  callbackStartedAt?: Date;
  callbackContext?: unknown;
  result?: unknown;
  lastErrorClass?: string;
}

export interface ChatwootOutboundAdmission {
  deliveryId: string;
  receivedAt: Date;
  messageCreatedAt?: Date;
  /** Chatwoot's limit for a reply a person typed; absent for every other message. */
  sendWithinMs?: number;
  maxBacklog: number;
  maxOldestAgeMs: number;
}

export interface ChatwootOutboundBacklog {
  depth: number;
  oldestAt: Date | null;
}

export interface ChatwootOutboundMessageStatus {
  ready: boolean;
  leader: boolean;
  outcome: 'waiting' | 'success' | 'partial_success' | 'failure';
  callbackParts: ChatwootProviderDeliveryPart[];
  /** Delivery parts of a complete success (album containers are not); defaults to partCount. */
  expectedCallbackParts?: number;
}

export interface ChatwootOutboundStore {
  recoverExpired(now: Date): Promise<void>;
  claim(
    workerId: string,
    now: Date,
    leaseExpiresAt: Date,
    workClass?: ChatwootOutboundWorkClass,
  ): Promise<StoredChatwootOutboundOperation | null>;
  backlog(): Promise<ChatwootOutboundBacklog>;
  markValidated(id: string, workerId: string, claimGeneration: number, now: Date): Promise<void>;
  markCallbackStarted(id: string, workerId: string, claimGeneration: number, now: Date): Promise<void>;
  markSending(
    id: string,
    workerId: string,
    claimGeneration: number,
    providerContext: unknown,
    now: Date,
  ): Promise<boolean>;
  markCallbackPending(
    id: string,
    workerId: string,
    claimGeneration: number,
    whatsappMessageId: string,
    result: unknown,
    now: Date,
  ): Promise<void>;
  /**
   * Durably records the exact WAID as soon as WhatsApp accepted the relay, while
   * the transport worker keeps its lease for local post-send persistence. The
   * lane is released (callback_pending is not lane blocking); the callback is
   * not claimable until releaseCallbackLease.
   */
  markTransportSent(
    id: string,
    workerId: string,
    claimGeneration: number,
    whatsappMessageId: string,
    result: unknown,
    now: Date,
  ): Promise<boolean>;
  releaseCallbackLease(id: string, workerId: string, claimGeneration: number, now: Date): Promise<void>;
  markFailureCallbackPending(
    operation: StoredChatwootOutboundOperation,
    workerId: string,
    errorClass: string,
    now: Date,
  ): Promise<void>;
  markMessageCompleted(operation: StoredChatwootOutboundOperation, workerId: string, now: Date): Promise<void>;
  markMessageFailed(operation: StoredChatwootOutboundOperation, workerId: string, now: Date): Promise<void>;
  schedulePending(
    id: string,
    workerId: string,
    claimGeneration: number,
    nextAttemptAt: Date,
    errorClass: string,
  ): Promise<void>;
  deferPending(
    id: string,
    workerId: string,
    claimGeneration: number,
    nextAttemptAt: Date,
    errorClass: string,
  ): Promise<void>;
  deferCallback(
    id: string,
    workerId: string,
    claimGeneration: number,
    nextAttemptAt: Date,
    errorClass: string,
  ): Promise<void>;
  scheduleCallback(
    id: string,
    workerId: string,
    claimGeneration: number,
    nextAttemptAt: Date,
    errorClass: string,
  ): Promise<void>;
  scheduleFailureCallback(
    id: string,
    workerId: string,
    claimGeneration: number,
    nextAttemptAt: Date,
    errorClass: string,
  ): Promise<void>;
  scheduleAmbiguous(
    id: string,
    workerId: string,
    claimGeneration: number,
    nextAttemptAt: Date,
    errorClass: string,
  ): Promise<void>;
  resolveQuarantinedTransport(
    id: string,
    workerId: string,
    claimGeneration: number,
    whatsappMessageId: string,
    now: Date,
  ): Promise<void>;
  scheduleQuarantined(
    id: string,
    workerId: string,
    claimGeneration: number,
    nextAttemptAt: Date,
    errorClass: string,
  ): Promise<void>;
  quarantineMessage(operation: StoredChatwootOutboundOperation, workerId: string, errorClass: string): Promise<void>;
  requestDeletion(operation: StoredChatwootOutboundOperation): Promise<void>;
  markDeleted(operation: StoredChatwootOutboundOperation, workerId: string, now: Date): Promise<void>;
  scheduleDeletion(
    id: string,
    workerId: string,
    claimGeneration: number,
    nextAttemptAt: Date,
    errorClass: string,
  ): Promise<void>;
  hasRetainedMessage(instanceId: string, messageId: number): Promise<boolean>;
  messageStatus(operation: StoredChatwootOutboundOperation): Promise<ChatwootOutboundMessageStatus>;
  findSentMessageId(operation: StoredChatwootOutboundOperation): Promise<string | null>;
}

export interface ChatwootOutboundHandler {
  prepare(
    operation: StoredChatwootOutboundOperation,
    signal: AbortSignal,
  ): Promise<{ validation: ChatwootOutboundValidation; context?: unknown }>;
  validate(
    operation: StoredChatwootOutboundOperation,
    phase: ChatwootOutboundPhase,
    signal: AbortSignal,
  ): Promise<ChatwootOutboundValidation>;
  /**
   * Transport fence. `preparedContext` is this claim's preparation context; a
   * handler may reuse its exact snapshot when still fresh (`snapshotReused`).
   */
  revalidateTransport(
    operation: StoredChatwootOutboundOperation,
    signal: AbortSignal,
    preparedContext?: unknown,
  ): Promise<{ validation: ChatwootOutboundValidation; providerContext?: unknown; snapshotReused?: boolean }>;
  isReady(operation: StoredChatwootOutboundOperation, context: unknown, signal: AbortSignal): Promise<boolean>;
  send(
    operation: StoredChatwootOutboundOperation,
    context: unknown,
    onTransportStart: () => Promise<void>,
    signal: AbortSignal,
    onTransportComplete?: (sent: { whatsappMessageId: string; result: unknown }) => Promise<void>,
  ): Promise<{ whatsappMessageId: string; result: unknown }>;
  confirm(
    operation: StoredChatwootOutboundOperation,
    callbackParts: ChatwootProviderDeliveryPart[],
    signal: AbortSignal,
  ): Promise<void>;
  fail(operation: StoredChatwootOutboundOperation, signal: AbortSignal): Promise<void>;
  delete(operation: StoredChatwootOutboundOperation, signal: AbortSignal): Promise<'deleted' | 'waiting'>;
  observe?(event: string, metrics: Record<string, number | string | null>): void;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

const asRequiredInteger = (value: unknown, field: string): number => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`Invalid ${field}`);
  return number;
};

const requiredString = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`Invalid ${field}`);
  return value.trim();
};

const normalizeBaseUrl = (value: string) => value.replace(/\/+$/, '');

export function buildChatwootOutboundParts(params: {
  instanceId: string;
  body: any;
  chatId: string;
  formattedText: string | null;
  origin: ChatwootOutboundOrigin;
  mentioned?: string[];
  nativeForward?: {
    sourceChatwootMessageId: number;
    sourceWhatsappMessageId?: string;
  };
  /** The channel can send WhatsApp albums (Baileys); otherwise every attachment stays separate. */
  albums?: boolean;
}): ChatwootOutboundPart[] {
  const instanceId = requiredString(params.instanceId, 'EVO instance id');
  const messageId = asRequiredInteger(params.body?.id, 'Chatwoot message id');
  const accountId = asRequiredInteger(params.body?.account?.id, 'Chatwoot account id');
  const inboxId = asRequiredInteger(params.body?.inbox?.id, 'Chatwoot inbox id');
  const conversationId = asRequiredInteger(params.body?.conversation?.id, 'Chatwoot conversation id');
  if (params.body?.event !== 'message_created') throw new Error('Invalid Chatwoot outbound event');
  if (
    params.origin.accountId !== accountId ||
    params.origin.inboxId !== inboxId ||
    params.origin.conversationId !== conversationId ||
    params.origin.messageId !== messageId ||
    params.origin.routeBinding.instance_id !== instanceId ||
    params.origin.routeBinding.inbox_id !== inboxId
  ) {
    throw new Error('Chatwoot outbound origin mismatch');
  }
  requiredString(params.origin.providerId, 'Chatwoot provider id');
  requiredString(params.origin.inboxName, 'Chatwoot inbox name');
  if (
    Number(params.body?.outbound_snapshot?.version) !== 1 ||
    !/^[a-f0-9]{64}$/.test(String(params.body?.outbound_snapshot?.fingerprint || '')) ||
    params.origin.snapshotFingerprint !== params.body.outbound_snapshot.fingerprint
  ) {
    throw new Error('Invalid Chatwoot outbound snapshot');
  }
  const normalizedOrigin = {
    ...params.origin,
    baseUrl: normalizeBaseUrl(requiredString(params.origin.baseUrl, 'Chatwoot base URL')),
  };
  const hashOrigin = {
    providerId: normalizedOrigin.providerId,
    baseUrl: normalizedOrigin.baseUrl,
    accountId: normalizedOrigin.accountId,
    inboxId: normalizedOrigin.inboxId,
    conversationId: normalizedOrigin.conversationId,
    messageId: normalizedOrigin.messageId,
    contactInboxSourceId: normalizedOrigin.contactInboxSourceId,
    inboxName: normalizedOrigin.inboxName,
    snapshotFingerprint: normalizedOrigin.snapshotFingerprint,
    routeBinding: normalizedOrigin.routeBinding,
  };
  const chatId = requiredString(params.chatId, 'WhatsApp destination');
  const quoted = chatwootReplyReferences(params.body?.content_attributes);
  const noLinkPreview = chatwootNoLinkPreview(params.body?.content_attributes);
  const rawSharedContact = chatwootSharedContact(params.body?.content_attributes);
  const nativeForward = params.nativeForward
    ? {
        sourceChatwootMessageId: asRequiredInteger(
          params.nativeForward.sourceChatwootMessageId,
          'native forward source message id',
        ),
        sourceWhatsappMessageId: params.nativeForward.sourceWhatsappMessageId
          ? requiredString(params.nativeForward.sourceWhatsappMessageId, 'native forward source WhatsApp id')
          : undefined,
      }
    : undefined;
  if (params.body?.attachments !== undefined && !Array.isArray(params.body.attachments)) {
    throw new Error('Invalid current Chatwoot attachments');
  }
  const attachments = (params.body?.attachments || []).map((attachment: any) => {
    const attachmentId = asRequiredInteger(attachment?.id, 'Chatwoot attachment id');
    const attachmentUrl = requiredString(attachment?.data_url, 'Chatwoot attachment URL');
    return { attachmentId, attachmentUrl, albumKind: chatwootAttachmentAlbumKind(attachment, attachmentUrl) };
  });
  attachments.sort((left, right) => left.attachmentId - right.attachmentId);
  if (new Set(attachments.map((attachment) => attachment.attachmentId)).size !== attachments.length) {
    throw new Error('Duplicate Chatwoot attachment id');
  }
  if (attachments.length > MAX_CHATWOOT_OUTBOUND_PARTS) {
    throw new Error('Chatwoot outbound message exceeds provider part limit');
  }
  if (
    !nativeForward &&
    attachments.length === 0 &&
    (typeof params.formattedText !== 'string' || params.formattedText.length === 0)
  ) {
    throw new Error('Invalid empty Chatwoot outbound message');
  }
  // A contact card is a text-only message (no attachments, not a forward).
  const sharedContact = !nativeForward && attachments.length === 0 ? rawSharedContact : null;

  // Two or more photos/videos of one Chatwoot message go out as one WhatsApp
  // album. Upload order (attachment id) is kept: the album container and all
  // its media stand where its first photo/video stands; documents can't join.
  const albumMedia = nativeForward || !params.albums ? [] : attachments.filter((attachment) => attachment.albumKind);
  const album =
    albumMedia.length >= MIN_CHATWOOT_OUTBOUND_ALBUM_ITEMS &&
    albumMedia.length <= MAX_CHATWOOT_OUTBOUND_ALBUM_ITEMS &&
    attachments.length < MAX_CHATWOOT_OUTBOUND_PARTS
      ? {
          identity: `album:${albumMedia.map((attachment) => attachment.attachmentId).join(',')}`,
          album: {
            expectedImageCount: albumMedia.filter((attachment) => attachment.albumKind === 'image').length,
            expectedVideoCount: albumMedia.filter((attachment) => attachment.albumKind === 'video').length,
          },
        }
      : null;
  const firstAlbumIndex = album ? attachments.findIndex((attachment) => attachment.albumKind) : -1;
  const orderedAttachments = album
    ? attachments.flatMap((attachment, index) =>
        index === firstAlbumIndex ? albumMedia : attachment.albumKind ? [] : [attachment],
      )
    : attachments;
  type PartSpec = {
    identity: string;
    attachmentId?: number;
    attachmentUrl?: string;
    album?: ChatwootOutboundAlbum;
    inAlbum?: boolean;
  };
  const partSpecs: PartSpec[] = nativeForward
    ? [{ identity: `native-forward:${nativeForward.sourceChatwootMessageId}` }]
    : attachments.length > 0
      ? orderedAttachments.flatMap(({ attachmentId, attachmentUrl, albumKind }) => [
          ...(album && attachmentId === albumMedia[0].attachmentId ? [album] : []),
          {
            identity: `attachment:${attachmentId}`,
            attachmentId,
            attachmentUrl,
            ...(album && albumKind ? { inAlbum: true } : {}),
          },
        ])
      : [{ identity: 'text' }];
  // Unchanged canonical form for non-album messages keeps their frozen identity.
  const canonicalSet = partSpecs.map((part) => ({
    identity: part.identity,
    attachmentId: part.attachmentId ?? null,
    attachmentUrl: part.attachmentUrl ?? null,
    ...(part.album ? { album: part.album } : {}),
  }));
  const messageSetHash = hash(
    JSON.stringify({
      instanceId,
      messageId,
      chatId,
      text: params.formattedText,
      quoted: quoted.chatwootMessageId || null,
      ...(quoted.quoteText ? { quoteText: quoted.quoteText } : {}),
      mentioned: Array.isArray(params.mentioned) ? [...params.mentioned].sort() : [],
      nativeForward: nativeForward || null,
      // Only contact cards add the key, so every other message keeps its frozen identity.
      ...(sharedContact ? { sharedContact } : {}),
      // Contact and contact-inbox numeric IDs strengthen new snapshots, but are
      // excluded from the frozen identity so pre-upgrade retained rows replay
      // against their original operation keys instead of being quarantined.
      origin: hashOrigin,
      parts: canonicalSet,
    }),
  );

  const operationKeyFor = (identity: string) => hash(`${instanceId}:${messageId}:${messageSetHash}:${hash(identity)}`);
  const albumParentWhatsappMessageId = album ? plannedWhatsappMessageIdFor(operationKeyFor(album.identity)) : undefined;
  // The text rides as the caption of one attachment (owner, task 48: "text on the PDF"): the first
  // file outside the album when there is one (a PDF or other document), so an album beside files has
  // no caption; otherwise the first attachment, which for photos/videos only is the album's first item.
  const textPartIndex = (() => {
    const firstFile = partSpecs.findIndex((part) => part.attachmentUrl && !part.inAlbum);
    return firstFile >= 0 ? firstFile : partSpecs.findIndex((part) => part.attachmentUrl);
  })();

  return partSpecs.map((part, partIndex) => {
    const partIdentity = hash(part.identity);
    const operationKey = operationKeyFor(part.identity);
    return {
      operationKey,
      messageSetHash,
      partIdentity,
      partIndex,
      partCount: partSpecs.length,
      plannedWhatsappMessageId: plannedWhatsappMessageIdFor(operationKey),
      laneKey: hash(`${instanceId}:${chatId}`),
      payload: {
        chatId,
        // One Chatwoot message with N attachments becomes N WhatsApp messages;
        // the text rides as the caption of one of them only (textPartIndex).
        text:
          nativeForward || part.album || (part.attachmentUrl && (partIndex !== textPartIndex || !params.formattedText))
            ? null
            : params.formattedText,
        attachmentId: part.attachmentId,
        attachmentUrl: part.attachmentUrl,
        nativeForward,
        quotedChatwootMessageId: part.album ? undefined : quoted.chatwootMessageId,
        quotedWhatsappMessageId: part.album ? undefined : quoted.whatsappMessageId,
        quoteText: part.album ? undefined : quoted.quoteText,
        mentioned:
          !part.album && Array.isArray(params.mentioned) && params.mentioned.length ? params.mentioned : undefined,
        ...(part.album ? { album: part.album } : {}),
        ...(part.inAlbum ? { albumParentWhatsappMessageId } : {}),
        ...(noLinkPreview ? { linkPreview: false as const } : {}),
        ...(sharedContact ? { sharedContact } : {}),
        origin: normalizedOrigin,
      },
    };
  });
}

/** True when the Chatwoot message asks to be sent without a link preview (automated sends only). */
export function chatwootNoLinkPreview(contentAttributes: unknown): boolean {
  const attributes = contentAttributes as Record<string, unknown> | null | undefined;
  return attributes?.link_preview === false;
}

/**
 * Chatwoot's message webhook serializes `created_at` as an ISO-8601 string
 * (event payloads elsewhere use epoch seconds). Accept both; a value later than
 * receipt (beyond clock skew) is not a usable creation time.
 */
export function chatwootWebhookMessageCreatedAt(value: unknown, receivedAt: Date): Date | undefined {
  let ms: number;
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()))) {
    const seconds = Number(value);
    ms = seconds > 1e12 ? seconds : seconds * 1_000;
  } else if (typeof value === 'string' && value.trim().length > 0) {
    ms = Date.parse(value);
  } else {
    return undefined;
  }
  if (!Number.isFinite(ms) || ms <= 0 || ms > receivedAt.getTime() + 60_000) return undefined;
  return new Date(ms);
}

const MAX_SEND_WITHIN_SECONDS = 7 * 24 * 60 * 60;

/** `send_within_seconds` of Chatwoot's webhook. Anything but a sane whole number means no limit, as before. */
export function chatwootSendWithinMs(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= MAX_SEND_WITHIN_SECONDS
    ? (value as number) * 1_000
    : undefined;
}

/** Why the message failed. `lastErrorClass` may already name a failed report to Chatwoot instead. */
export const outboundFailureClass = (operation: { result?: unknown; lastErrorClass?: string | null }) =>
  (operation.result as { failure?: string } | null | undefined)?.failure ?? operation.lastErrorClass;

export const isOutboundExpired = (operation: { payload: ChatwootOutboundPayload }, now: Date): boolean =>
  operation.payload.sendBefore !== undefined && operation.payload.sendBefore <= now.getTime();

export const outboundRetryDelayMs = (attempt: number): number =>
  Math.min(300_000, 5_000 * 2 ** Math.max(0, Math.min(attempt - 1, 6)));

export const MAX_OUTBOUND_PREPARATION_ATTEMPTS = 6;
// A WhatsApp socket that is restarting or reconnecting (every EVO deploy, a
// phone that went offline) is not the operation's fault: such sends wait
// without consuming preparation attempts, up to this long after admission.
export const MAX_OUTBOUND_CONNECTION_WAIT_MS = 30 * 60_000;
// The wait is polled at least this often so a send leaves soon after reconnect.
export const OUTBOUND_CONNECTION_POLL_MAX_MS = 30_000;
// Expired-lease recovery is a five-statement transaction. Every worker slot
// used to run it before each claim; one shared pass per interval is enough for
// ten-minute leases and keeps it off the hot path of a woken send.
const OUTBOUND_RECOVERY_INTERVAL_MS = 1_000;
const OUTBOUND_LATENCY_REPORT_MS = 60_000;
const OUTBOUND_LATENCY_SAMPLE_LIMIT = 10_000;

const percentile = (sorted: number[], p: number): number | null =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] : null;

type OutboundLatencyMetric =
  | 'total'
  | 'receiptToClaim'
  | 'validation'
  | 'preTransport'
  | 'preparation'
  | 'fence'
  | 'transport'
  | 'messageToReceipt';

interface OutboundTransportTiming {
  fenceStartedAt?: Date;
  transportStartedAt?: Date;
  snapshotReused?: boolean;
}
export const MAX_CHATWOOT_OUTBOUND_PARTS = 100;
export const MIN_CHATWOOT_OUTBOUND_ALBUM_ITEMS = 2;
/** Album container whose media resolve to fewer than two photos/videos: never sent. */
export const CHATWOOT_OUTBOUND_ALBUM_NOT_NEEDED = 'AlbumNotNeeded';
export const MAX_CHATWOOT_OUTBOUND_ALBUM_ITEMS = 30;

const plannedWhatsappMessageIdFor = (operationKey: string) => `WD${operationKey.slice(0, 18).toUpperCase()}`;

// Same rule as the send path: these image formats go out as documents.
const ALBUM_EXCLUDED_EXTENSIONS = new Set(['gif', 'svg', 'tiff', 'tif', 'dxf', 'dwg']);
const ALBUM_IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp']);
const ALBUM_VIDEO_EXTENSIONS = new Set(['mp4', '3gp', 'mov', 'm4v']);

/**
 * Whether a Chatwoot attachment can join a WhatsApp album, from the webhook's
 * file_type (enum name or index) and the file extension; anything unclear is
 * sent as before, outside an album.
 */
export function chatwootAttachmentAlbumKind(attachment: any, url: string): 'image' | 'video' | null {
  let extension = typeof attachment?.extension === 'string' ? attachment.extension : '';
  if (!extension) {
    try {
      extension = new URL(url).pathname.split('/').pop()?.split('.').slice(1).pop() || '';
    } catch {
      extension = '';
    }
  }
  extension = extension.replace(/^\./, '').toLowerCase();
  if (ALBUM_EXCLUDED_EXTENSIONS.has(extension)) return null;
  const fileType = attachment?.file_type;
  if (fileType === 'image' || fileType === 0) return 'image';
  if (fileType === 'video' || fileType === 2) return 'video';
  if (fileType !== undefined && fileType !== null) return null;
  if (ALBUM_IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (ALBUM_VIDEO_EXTENSIONS.has(extension)) return 'video';
  return null;
}

/** Album containers are transport-only parts and never a Chatwoot delivery part. */
export const isChatwootOutboundAlbumContainer = (operation: { payload?: ChatwootOutboundPayload | null }) =>
  Boolean(operation?.payload?.album);

const errorClass = (error: unknown): string => {
  if (error && typeof error === 'object' && 'name' in error && typeof error.name === 'string')
    return error.name.slice(0, 100);
  // HTTP exceptions (BadRequestException and friends) throw plain objects
  // `{ status, error: 'Bad Request', message }` without a name.
  if (error && typeof error === 'object' && 'error' in error && typeof error.error === 'string') {
    const name = error.error.replace(/[^A-Za-z0-9]/g, '');
    if (name) return `Http${name}`.slice(0, 100);
  }
  return 'Error';
};

// Baileys rethrows socket failures as BadRequestException(error.toString()),
// so the class alone ("HttpBadRequest") cannot tell them from a bad payload.
const WHATSAPP_CONNECTION_ERROR =
  /\b(?:Connection (?:Closed|Terminated|Lost|Failure)|connection was lost|socket (?:is )?(?:not (?:open|ready)|closed)|not connected)\b/i;

// Baileys answers a send to a number without a WhatsApp account with
// BadRequestException(onWhatsApp result): { jid, exists: false, ... }.
// Retrying cannot help, so the operation fails at once.
export const isWhatsappRecipientMissing = (error: unknown): boolean => {
  const candidate = error as { status?: unknown; message?: unknown } | null;
  if (!candidate || typeof candidate !== 'object' || Number(candidate.status) !== 400) return false;
  const entries = Array.isArray(candidate.message) ? candidate.message : [candidate.message];
  if (entries.length !== 1) return false;
  const item = entries[0] as { exists?: unknown; jid?: unknown } | null;
  return (
    !!item &&
    typeof item === 'object' &&
    item.exists === false &&
    typeof item.jid === 'string' &&
    item.jid.endsWith('@s.whatsapp.net')
  );
};

export const isWhatsappConnectionError = (error: unknown): boolean => {
  if (errorClass(error) === 'WhatsappNotReady') return true;
  return WHATSAPP_CONNECTION_ERROR.test(sanitizedOutboundErrorMessage(error) ?? '');
};

/**
 * A short, log-safe description of a failure: URLs (presigned media links),
 * emails / WhatsApp JIDs and long digit runs (phone numbers) are masked.
 */
export const sanitizedOutboundErrorMessage = (error: unknown): string | null => {
  let raw: unknown =
    error && typeof error === 'object' && 'message' in error ? (error as { message?: unknown }).message : error;
  if (Array.isArray(raw)) raw = raw.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('; ');
  else if (raw && typeof raw === 'object') {
    try {
      raw = JSON.stringify(raw);
    } catch {
      raw = null;
    }
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/[^\s@"']+@[^\s@"']+/g, '<address>')
    .replace(/\d{6,}/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
};

export class ChatwootOutboundQueue {
  private readonly workerId = `chatwoot-outbound-${process.pid}-${randomUUID()}`;
  private timer: NodeJS.Timeout | null = null;
  private readonly activeRuns = new Set<Promise<void>>();
  private stopped = true;
  private recovery: { startedAt: number; promise: Promise<void> } | null = null;
  private latencies: Record<OutboundLatencyMetric, number[]> = ChatwootOutboundQueue.emptyLatencies();
  private fenceSnapshotsReused = 0;
  private latencyTimer: NodeJS.Timeout | null = null;
  private readonly loopDelay = monitorEventLoopDelay({ resolution: 20 });

  constructor(
    private readonly store: ChatwootOutboundStore,
    private readonly handler: ChatwootOutboundHandler,
    private readonly pollIntervalMs = 1_000,
    private readonly leaseMs = 600_000,
    private readonly timeouts = { validation: 20_000, readiness: 10_000, send: 120_000, callback: 30_000 },
    private readonly concurrency = { transport: 4, maintenance: 2 },
  ) {}

  public async start() {
    if (!this.stopped) return;
    this.stopped = false;
    await this.recoverExpired(new Date(), true);
    this.loopDelay.enable();
    this.latencyTimer = setInterval(() => this.reportLatency(), OUTBOUND_LATENCY_REPORT_MS);
    this.latencyTimer.unref?.();
    this.schedule(0);
  }

  public async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.latencyTimer) clearInterval(this.latencyTimer);
    this.latencyTimer = null;
    this.loopDelay.disable();
    await Promise.all(this.activeRuns);
    this.reportLatency();
  }

  /** Emits and resets webhook-to-WhatsApp latency percentiles for the last window. */
  public reportLatency() {
    const window = this.latencies;
    const fenceReused = this.fenceSnapshotsReused;
    this.latencies = ChatwootOutboundQueue.emptyLatencies();
    this.fenceSnapshotsReused = 0;
    if (window.total.length === 0) {
      this.loopDelay.reset();
      return;
    }
    const metrics: Record<string, number | null> = { sent: window.total.length, fenceReused };
    for (const [metric, samples] of Object.entries(window)) {
      const sorted = [...samples].sort((a, b) => a - b);
      metrics[`${metric}P50Ms`] = percentile(sorted, 0.5);
      metrics[`${metric}P95Ms`] = percentile(sorted, 0.95);
    }
    metrics.totalMaxMs = Math.max(...window.total);
    // Event-loop delay over the window: separates in-process stalls from slow IO.
    metrics.eventLoopP50Ms = Math.round(this.loopDelay.percentile(50) / 1e6);
    metrics.eventLoopP99Ms = Math.round(this.loopDelay.percentile(99) / 1e6);
    metrics.eventLoopMaxMs = Math.round(this.loopDelay.max / 1e6);
    this.loopDelay.reset();
    this.handler.observe?.('chatwoot_outbound_latency', metrics);
  }

  private static emptyLatencies(): Record<OutboundLatencyMetric, number[]> {
    return {
      total: [],
      receiptToClaim: [],
      validation: [],
      preTransport: [],
      preparation: [],
      fence: [],
      transport: [],
      messageToReceipt: [],
    };
  }

  private recordSent(operation: StoredChatwootOutboundOperation, timing: OutboundTransportTiming, sentAt: Date) {
    const { fenceStartedAt, transportStartedAt } = timing;
    if (timing.snapshotReused) this.fenceSnapshotsReused += 1;
    const samples: [OutboundLatencyMetric, number | null][] = [
      ['total', this.duration(operation.webhookReceivedAt ?? operation.createdAt, sentAt)],
      ['receiptToClaim', this.duration(operation.webhookReceivedAt ?? operation.createdAt, operation.claimedAt)],
      ['validation', this.duration(operation.claimedAt, operation.validatedAt)],
      ['preTransport', this.duration(operation.validatedAt, transportStartedAt)],
      // preTransport = preparation (readiness, recipient/quote/media) + fence (transport snapshot).
      ['preparation', this.duration(operation.validatedAt, fenceStartedAt)],
      ['fence', this.duration(fenceStartedAt, transportStartedAt)],
      ['transport', this.duration(transportStartedAt, sentAt)],
      ['messageToReceipt', this.duration(operation.messageCreatedAt, operation.webhookReceivedAt)],
    ];
    for (const [metric, value] of samples) {
      if (value !== null && this.latencies[metric].length < OUTBOUND_LATENCY_SAMPLE_LIMIT) {
        this.latencies[metric].push(value);
      }
    }
    this.handler.observe?.('chatwoot_outbound_transport_sent', {
      group: String((operation.payload as any)?.chatId || '').endsWith('@g.us') ? 1 : 0,
      media: (operation.payload as any)?.attachmentUrl ? 1 : 0,
      quoted:
        (operation.payload as any)?.quotedWhatsappMessageId || (operation.payload as any)?.quotedChatwootMessageId
          ? 1
          : 0,
      receiptToCommitMs: this.duration(operation.webhookReceivedAt, operation.createdAt),
      commitToClaimMs: this.duration(operation.createdAt, operation.claimedAt),
      validationMs: this.duration(operation.claimedAt, operation.validatedAt),
      preTransportMs: this.duration(operation.validatedAt, transportStartedAt),
      preparationMs: this.duration(operation.validatedAt, fenceStartedAt),
      fenceMs: this.duration(fenceStartedAt, transportStartedAt),
      fenceReused: timing.snapshotReused ? 1 : 0,
      transportMs: this.duration(transportStartedAt, sentAt),
      receiptToSentMs: this.duration(operation.webhookReceivedAt, sentAt),
    });
  }

  private async recoverExpired(now: Date, force = false) {
    const current = this.recovery;
    if (!force && current && now.getTime() - current.startedAt < OUTBOUND_RECOVERY_INTERVAL_MS) {
      await current.promise;
      return;
    }
    const promise = this.store.recoverExpired(now);
    this.recovery = { startedAt: now.getTime(), promise: promise.catch(() => undefined) };
    await promise;
  }

  public wake() {
    if (this.stopped) return;
    this.idleTicks = 0;
    if (this.timer) clearTimeout(this.timer);
    this.schedule(0);
  }

  // Idle ticks in a row. While idle, one claim per work class probes for work
  // (instead of filling every slot) and the tick backs off up to 4 s; admissions
  // and finished work call wake(), so new sends never wait for the backoff.
  private idleTicks = 0;
  static readonly IDLE_POLL_MAX_MS = 4_000;

  public async runOnce(workClass: ChatwootOutboundWorkClass = 'any'): Promise<boolean> {
    const now = new Date();
    await this.recoverExpired(now);
    const operation = await this.store.claim(this.workerId, now, new Date(now.getTime() + this.leaseMs), workClass);
    if (!operation) return false;

    if (operation.state === 'callback_pending') {
      await this.confirm(operation);
      return true;
    }
    if (operation.state === 'failure_callback_pending') {
      await this.confirmFailure(operation);
      return true;
    }
    if (operation.state === 'delete_pending') {
      await this.delete(operation);
      return true;
    }
    if (operation.state === 'ambiguous') {
      let validation: ChatwootOutboundValidation;
      try {
        validation = await this.withTimeout('OutboundValidationTimeout', this.timeouts.validation, (signal) =>
          this.handler.validate(operation, 'callback', signal),
        );
      } catch (error) {
        await this.store.scheduleAmbiguous(
          operation.id,
          this.workerId,
          operation.claimGeneration,
          new Date(Date.now() + outboundRetryDelayMs(operation.sendAttempts + 1)),
          errorClass(error),
        );
        return true;
      }
      if (validation === 'deleted') {
        await this.store.requestDeletion(operation);
        return true;
      }
      if (validation === 'mismatch') {
        await this.store.quarantineMessage(operation, this.workerId, 'OutboundBindingMismatch');
        return true;
      }
      const reconciledMessageId = await this.store.findSentMessageId(operation);
      if (reconciledMessageId) {
        await this.store.markCallbackPending(
          operation.id,
          this.workerId,
          operation.claimGeneration,
          reconciledMessageId,
          null,
          new Date(),
        );
        this.wake();
      } else {
        await this.store.scheduleAmbiguous(
          operation.id,
          this.workerId,
          operation.claimGeneration,
          new Date(Date.now() + this.reconciliationDelayMs(operation)),
          'AwaitingExactWhatsappMessage',
        );
      }
      return true;
    }
    if (operation.state === 'quarantined') {
      const reconciledMessageId = await this.store.findSentMessageId(operation);
      if (reconciledMessageId) {
        await this.store.resolveQuarantinedTransport(
          operation.id,
          this.workerId,
          operation.claimGeneration,
          reconciledMessageId,
          new Date(),
        );
        this.wake();
      } else {
        await this.store.scheduleQuarantined(
          operation.id,
          this.workerId,
          operation.claimGeneration,
          new Date(Date.now() + this.reconciliationDelayMs(operation)),
          'AwaitingExactWhatsappMessage',
        );
      }
      return true;
    }

    let validation: ChatwootOutboundValidation;
    let ready: boolean;
    let preparedContext: unknown;
    try {
      const prepared = await this.withTimeout('OutboundValidationTimeout', this.timeouts.validation, (signal) =>
        this.handler.prepare(operation, signal),
      );
      validation = prepared.validation;
      preparedContext = prepared.context;
      if (validation === 'deleted') {
        await this.store.requestDeletion(operation);
        return true;
      }
      if (validation === 'valid') {
        operation.validatedAt = new Date();
        await this.store.markValidated(operation.id, this.workerId, operation.claimGeneration, operation.validatedAt);
      }
      ready =
        validation === 'valid'
          ? await this.withTimeout('OutboundReadinessTimeout', this.timeouts.readiness, (signal) =>
              this.handler.isReady(operation, preparedContext, signal),
            )
          : false;
    } catch (error) {
      if (errorClass(error) === 'OutboundMessageDeleted') {
        await this.store.requestDeletion(operation);
        return true;
      }
      if (isWhatsappRecipientMissing(error)) {
        await this.failRecipientMissing(operation);
        return true;
      }
      if (this.waitsForWhatsapp(operation, error)) {
        await this.deferUntilWhatsappReady(operation, error);
        return true;
      }
      await this.retryPreparation(operation, errorClass(error), error);
      return true;
    }
    if (validation === 'mismatch') {
      await this.store.quarantineMessage(operation, this.workerId, 'OutboundBindingMismatch');
      return true;
    }
    if (!ready) {
      await this.deferUntilWhatsappReady(operation);
      return true;
    }

    let transportStarted = false;
    let transportStartedAt: Date | undefined;
    let fenceStartedAt: Date | undefined;
    let snapshotReused = false;
    let transportCommitted = false;
    let transportCommit: Promise<void> | null = null;
    let callbackReleased = false;
    // Called by the provider right after WhatsApp accepted the relay and before
    // optional local history/media/webhook work. Never throws into transport:
    // without a durable commit the final result path below decides as before.
    const onTransportComplete = (sent: { whatsappMessageId: string; result: unknown }) => {
      if (!transportStarted || transportCommitted || transportCommit) return transportCommit ?? Promise.resolve();
      if (typeof sent?.whatsappMessageId !== 'string' || sent.whatsappMessageId.length === 0) return Promise.resolve();
      transportCommit = (async () => {
        const sentAt = new Date();
        try {
          if (
            !(await this.store.markTransportSent(
              operation.id,
              this.workerId,
              operation.claimGeneration,
              sent.whatsappMessageId,
              sent.result,
              sentAt,
            ))
          ) {
            return;
          }
        } catch {
          return;
        }
        transportCommitted = true;
        operation.sendStartedAt = transportStartedAt;
        operation.sentAt = sentAt;
        this.recordSent(operation, { fenceStartedAt, transportStartedAt, snapshotReused }, sentAt);
        // Hand the Chatwoot callback to a maintenance slot right away instead
        // of after local post-send work (history row, media re-upload,
        // webhooks): staff see "sent" as soon as WhatsApp accepted the relay.
        // The callback waits for the local history row itself before binding.
        try {
          await this.store.releaseCallbackLease(operation.id, this.workerId, operation.claimGeneration, new Date());
          callbackReleased = true;
        } catch {
          // The final path below releases it once more.
        }
        // The destination lane is free now; the next message may start.
        this.wake();
      })();
      return transportCommit;
    };
    try {
      const sent = await this.withTimeout('OutboundSendTimeout', this.timeouts.send, (signal) =>
        this.handler.send(
          operation,
          preparedContext,
          async () => {
            if (transportStarted) return;
            if (signal.aborted) {
              const error = new Error('Outbound operation aborted before transport fencing');
              error.name = 'OutboundOperationAborted';
              throw error;
            }
            fenceStartedAt = new Date();
            const transportSnapshot = await this.withTimeout(
              'OutboundValidationTimeout',
              this.timeouts.validation,
              (signal) => this.handler.revalidateTransport(operation, signal, preparedContext),
            );
            snapshotReused = transportSnapshot.snapshotReused === true;
            const transportValidation = transportSnapshot.validation;
            if (transportValidation === 'deleted') {
              const error = new Error('Chatwoot message was deleted before transport');
              error.name = 'OutboundMessageDeleted';
              throw error;
            }
            if (transportValidation === 'mismatch') {
              const error = new Error('Outbound binding changed before transport');
              error.name = 'OutboundBindingMismatch';
              throw error;
            }
            if (signal.aborted) {
              const error = new Error('Outbound operation aborted before transport fencing');
              error.name = 'OutboundOperationAborted';
              throw error;
            }
            transportStartedAt = new Date();
            // The recovery pass fails expired messages about once a second; this is the exact limit.
            if (isOutboundExpired(operation, transportStartedAt)) {
              const error = new Error('Outbound message waited too long');
              error.name = CHATWOOT_OUTBOUND_EXPIRED;
              throw error;
            }
            const sendStarted = await this.store.markSending(
              operation.id,
              this.workerId,
              operation.claimGeneration,
              transportSnapshot.providerContext,
              transportStartedAt,
            );
            if (!sendStarted) throw new Error('OutboundLeaseLost');
            transportStarted = true;
          },
          signal,
          onTransportComplete,
        ),
      );
      if (transportCommit) await transportCommit;
      if (transportCommitted) {
        if (!callbackReleased)
          await this.store.releaseCallbackLease(operation.id, this.workerId, operation.claimGeneration, new Date());
        this.wake();
        return true;
      }
      if (!transportStarted) throw new Error('TransportNotStarted');
      if (!sent.whatsappMessageId) throw new Error('MissingWhatsappMessageId');
      const sentAt = new Date();
      operation.sendStartedAt = transportStartedAt;
      operation.sentAt = sentAt;
      await this.store.markCallbackPending(
        operation.id,
        this.workerId,
        operation.claimGeneration,
        sent.whatsappMessageId,
        sent.result,
        sentAt,
      );
      this.recordSent(operation, { fenceStartedAt, transportStartedAt, snapshotReused }, sentAt);
      this.wake();
    } catch (error) {
      if (transportCommit) await transportCommit;
      if (transportCommitted) {
        // The exact WAID is already durable; a later local persistence error
        // or timeout must not turn a delivered message into an ambiguous one.
        if (!callbackReleased)
          await this.store.releaseCallbackLease(operation.id, this.workerId, operation.claimGeneration, new Date());
        this.wake();
        return true;
      }
      const classified = errorClass(error);
      const nextAttemptAt = new Date(Date.now() + outboundRetryDelayMs(operation.sendAttempts + 1));
      if (classified === 'OutboundMessageDeleted') {
        await this.store.requestDeletion(operation);
      } else if (classified === 'OutboundBindingMismatch') {
        await this.store.quarantineMessage(operation, this.workerId, classified);
      } else if (transportStarted) {
        await this.store.scheduleAmbiguous(
          operation.id,
          this.workerId,
          operation.claimGeneration,
          nextAttemptAt,
          classified,
        );
      } else if (isWhatsappRecipientMissing(error)) {
        await this.failRecipientMissing(operation);
      } else if (classified === CHATWOOT_OUTBOUND_ALBUM_NOT_NEEDED || classified === CHATWOOT_OUTBOUND_EXPIRED) {
        // Nothing was sent: an album's media go out as single messages, an expired message not at all.
        await this.store.markFailureCallbackPending(operation, this.workerId, classified, new Date());
        this.wake();
      } else if (this.waitsForWhatsapp(operation, error)) {
        await this.deferUntilWhatsappReady(operation, error);
      } else {
        await this.retryPreparation(operation, classified, error);
      }
    }
    return true;
  }

  // Exact-WAID reconciliation scans retained messages. A row that stays
  // unresolved backs off to the five-minute cap instead of rescanning every
  // ten seconds forever; claimGeneration grows on every reconciliation claim.
  private reconciliationDelayMs(operation: StoredChatwootOutboundOperation) {
    return outboundRetryDelayMs(Math.max(operation.sendAttempts + 1, operation.claimGeneration));
  }

  // Connection errors wait for the socket; past MAX_OUTBOUND_CONNECTION_WAIT_MS
  // they count as ordinary preparation failures so nothing waits forever.
  private waitsForWhatsapp(operation: StoredChatwootOutboundOperation, error: unknown): boolean {
    if (!isWhatsappConnectionError(error)) return false;
    const since = Math.max(operation.webhookReceivedAt?.getTime() ?? 0, operation.createdAt?.getTime() ?? 0);
    return !since || Date.now() - since < MAX_OUTBOUND_CONNECTION_WAIT_MS;
  }

  private async deferUntilWhatsappReady(operation: StoredChatwootOutboundOperation, error?: unknown) {
    if (error !== undefined && errorClass(error) !== 'WhatsappNotReady') {
      this.handler.observe?.('chatwoot_outbound_waiting_for_whatsapp', {
        operationId: operation.id,
        chatwootMessageId: operation.chatwootMessageId,
        partIndex: operation.partIndex,
        errorClass: errorClass(error),
        errorMessage: sanitizedOutboundErrorMessage(error),
      });
    }
    await this.store.deferPending(
      operation.id,
      this.workerId,
      operation.claimGeneration,
      new Date(Date.now() + Math.min(OUTBOUND_CONNECTION_POLL_MAX_MS, outboundRetryDelayMs(operation.claimGeneration))),
      'WhatsappNotReady',
    );
  }

  private async failRecipientMissing(operation: StoredChatwootOutboundOperation) {
    this.handler.observe?.('chatwoot_outbound_recipient_not_on_whatsapp', {
      operationId: operation.id,
      chatwootMessageId: operation.chatwootMessageId,
      partIndex: operation.partIndex,
    });
    await this.store.markFailureCallbackPending(operation, this.workerId, WHATSAPP_RECIPIENT_NOT_FOUND, new Date());
    this.wake();
  }

  private async retryPreparation(operation: StoredChatwootOutboundOperation, classified: string, error?: unknown) {
    // lastErrorClass keeps only the class; the sanitized message goes to the
    // log with the operation id so a terminal failure stays diagnosable.
    this.handler.observe?.('chatwoot_outbound_preparation_failed', {
      operationId: operation.id,
      chatwootMessageId: operation.chatwootMessageId,
      partIndex: operation.partIndex,
      attempt: operation.preparationAttempts + 1,
      maxAttempts: MAX_OUTBOUND_PREPARATION_ATTEMPTS,
      errorClass: classified,
      errorMessage: sanitizedOutboundErrorMessage(error),
    });
    if (operation.preparationAttempts + 1 >= MAX_OUTBOUND_PREPARATION_ATTEMPTS) {
      await this.store.markFailureCallbackPending(operation, this.workerId, classified, new Date());
      this.wake();
      return;
    }
    await this.store.schedulePending(
      operation.id,
      this.workerId,
      operation.claimGeneration,
      new Date(Date.now() + outboundRetryDelayMs(operation.preparationAttempts + 1)),
      classified,
    );
  }

  private async confirm(operation: StoredChatwootOutboundOperation) {
    try {
      const status = await this.store.messageStatus(operation);
      if (
        !status.ready ||
        !status.leader ||
        (status.outcome === 'success' &&
          status.callbackParts.length !== (status.expectedCallbackParts ?? operation.partCount))
      ) {
        await this.store.deferCallback(
          operation.id,
          this.workerId,
          operation.claimGeneration,
          new Date(Date.now() + outboundRetryDelayMs(operation.callbackAttempts + 1)),
          'AwaitingMessageParts',
        );
        return;
      }
      operation.callbackStartedAt = new Date();
      await this.store.markCallbackStarted(
        operation.id,
        this.workerId,
        operation.claimGeneration,
        operation.callbackStartedAt,
      );
      await this.withTimeout('OutboundCallbackTimeout', this.timeouts.callback, (signal) =>
        this.handler.confirm(operation, status.callbackParts, signal),
      );
      await this.store.markMessageCompleted(operation, this.workerId, new Date());
      this.observeCompletion(operation, 'success');
    } catch (error) {
      if (errorClass(error) === 'OutboundMessageDeleted') {
        await this.store.requestDeletion(operation);
        return;
      }
      if (errorClass(error) === 'OutboundBindingMismatch') {
        await this.store.quarantineMessage(operation, this.workerId, 'OutboundBindingMismatch');
        return;
      }
      await this.store.scheduleCallback(
        operation.id,
        this.workerId,
        operation.claimGeneration,
        new Date(Date.now() + outboundRetryDelayMs(operation.callbackAttempts + 1)),
        errorClass(error),
      );
    }
  }

  private async confirmFailure(operation: StoredChatwootOutboundOperation) {
    try {
      const status = await this.store.messageStatus(operation);
      if (!status.leader) {
        await this.store.deferCallback(
          operation.id,
          this.workerId,
          operation.claimGeneration,
          new Date(Date.now() + outboundRetryDelayMs(operation.callbackAttempts + 1)),
          'AwaitingFailureCallbackLeader',
        );
        return;
      }
      if (!status.ready) {
        await this.store.deferCallback(
          operation.id,
          this.workerId,
          operation.claimGeneration,
          new Date(Date.now() + outboundRetryDelayMs(operation.callbackAttempts + 1)),
          'AwaitingMessageParts',
        );
        return;
      }
      operation.callbackStartedAt = new Date();
      await this.store.markCallbackStarted(
        operation.id,
        this.workerId,
        operation.claimGeneration,
        operation.callbackStartedAt,
      );
      if (status.outcome === 'partial_success') {
        await this.withTimeout('OutboundCallbackTimeout', this.timeouts.callback, (signal) =>
          this.handler.confirm(operation, status.callbackParts, signal),
        );
        await this.store.markMessageCompleted(operation, this.workerId, new Date());
        this.observeCompletion(operation, 'partial_success');
      } else {
        await this.withTimeout('OutboundCallbackTimeout', this.timeouts.callback, (signal) =>
          this.handler.fail(operation, signal),
        );
        await this.store.markMessageFailed(operation, this.workerId, new Date());
        this.observeCompletion(operation, 'failure');
      }
    } catch (error) {
      if (errorClass(error) === 'OutboundMessageDeleted') {
        await this.store.requestDeletion(operation);
        return;
      }
      if (errorClass(error) === 'OutboundBindingMismatch') {
        await this.store.quarantineMessage(operation, this.workerId, 'OutboundBindingMismatch');
        return;
      }
      await this.store.scheduleFailureCallback(
        operation.id,
        this.workerId,
        operation.claimGeneration,
        new Date(Date.now() + outboundRetryDelayMs(operation.callbackAttempts + 1)),
        errorClass(error),
      );
    }
  }

  private async delete(operation: StoredChatwootOutboundOperation) {
    try {
      const outcome = await this.withTimeout('OutboundDeleteTimeout', this.timeouts.callback, (signal) =>
        this.handler.delete(operation, signal),
      );
      if (outcome === 'deleted') {
        await this.store.markDeleted(operation, this.workerId, new Date());
      } else {
        await this.store.scheduleDeletion(
          operation.id,
          this.workerId,
          operation.claimGeneration,
          new Date(Date.now() + outboundRetryDelayMs(operation.sendAttempts + 1)),
          'AwaitingExactWhatsappMessage',
        );
      }
    } catch (error) {
      if (errorClass(error) === 'OutboundBindingMismatch') {
        await this.store.quarantineMessage(operation, this.workerId, 'OutboundBindingMismatch');
        return;
      }
      await this.store.scheduleDeletion(
        operation.id,
        this.workerId,
        operation.claimGeneration,
        new Date(Date.now() + outboundRetryDelayMs(operation.callbackAttempts + 1)),
        errorClass(error),
      );
    }
  }

  private async withTimeout<T>(
    errorName: string,
    timeoutMs: number,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const error = new Error(errorName);
        error.name = errorName;
        reject(error);
      }, timeoutMs);
    });
    try {
      return await Promise.race([task(controller.signal), timeout]);
    } finally {
      clearTimeout(timer!);
    }
  }

  private duration(start: Date | undefined, end: Date | undefined): number | null {
    return start && end ? Math.max(0, end.getTime() - start.getTime()) : null;
  }

  private observeCompletion(operation: StoredChatwootOutboundOperation, outcome: string) {
    const now = new Date();
    this.handler.observe?.('chatwoot_outbound_completed', {
      outcome,
      ...(outcome === 'success' ? {} : { failure: outboundFailureClass(operation) }),
      messageToReceiptMs: this.duration(operation.messageCreatedAt, operation.webhookReceivedAt),
      receiptToCommitMs: this.duration(operation.webhookReceivedAt, operation.createdAt),
      sentToCallbackMs: this.duration(operation.sentAt, now),
      sentToCallbackStartMs: this.duration(operation.sentAt, operation.callbackStartedAt),
      callbackMs: this.duration(operation.callbackStartedAt, now),
      messageToSentMs: this.duration(operation.messageCreatedAt, operation.sentAt),
      totalMs: this.duration(operation.messageCreatedAt ?? operation.createdAt, now),
    });
  }

  private schedule(delayMs: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped) return;
      const probe = this.idleTicks > 0;
      const before = this.activeRuns.size;
      this.fillSlots('transport', probe ? 1 : this.concurrency.transport);
      this.fillSlots('maintenance', probe ? 1 : this.concurrency.maintenance);
      // Runs still in flight from earlier ticks count as activity.
      if (before > 0) this.idleTicks = 0;
      else this.idleTicks += 1;
      const backoff =
        this.idleTicks > 1
          ? Math.min(ChatwootOutboundQueue.IDLE_POLL_MAX_MS, this.pollIntervalMs * 2 ** (this.idleTicks - 1))
          : this.pollIntervalMs;
      this.schedule(backoff);
    }, delayMs);
    this.timer.unref?.();
  }

  private fillSlots(workClass: Exclude<ChatwootOutboundWorkClass, 'any'>, limit: number) {
    const activeOfClass = [...this.activeRuns].filter((run: any) => run.workClass === workClass).length;
    for (let index = activeOfClass; index < Math.max(1, limit); index += 1) {
      let processed = false;
      const run: Promise<void> & { workClass?: string } = this.runOnce(workClass)
        .then((result) => {
          processed = result;
        })
        .catch(() => undefined)
        .finally(() => {
          this.activeRuns.delete(run);
          if (processed) this.wake();
        });
      run.workClass = workClass;
      this.activeRuns.add(run);
    }
  }
}
