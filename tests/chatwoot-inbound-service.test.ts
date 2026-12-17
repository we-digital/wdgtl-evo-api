import { cachedHistoryMediaType, nativeCachedMediaPayload, CACHED_MEDIA_FILE_LIMIT } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-cached-media';
import {
  readRetainedChatwootMedia,
  retainedVideoProxyUrl,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-retained-chatwoot-video';
import { ignoresHistoryPeer, persistHistoryIngress } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-history-ingress';
import { legacyWhatsappGroupContent } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-group-display';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';

import { classifyCachedHistoryRecord } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-cached-history-record';
import {
  retainedHistoryDisplayBody,
  retainedHistoryMedia,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-retained-history-formats';
import {
  normalizeStoredHistoryMessages,
  toChatwootSourceId,
  isGroupJid,
  isLidJid,
  toCanonicalHistoryJid,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-history-sync';
import { ChatwootIngressDeliveryFence } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-ingress-delivery-fence';
import {
  chatwootEvoRouteBindingsEqual,
  extractChatwootIngressMentionJids,
  isChatwootLinkedClientSentEvent,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-ingress-scope';
import {
  ChatwootInboundQueue,
  inboundDeliveryId,
  inboundLedgerHash, inboundLedgerPayloadIntact, inboundPayloadHash,
  inboundProviderFingerprint,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-queue';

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
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-native-source';

import {
  deliverWithoutMedia,
  mediaFailureKind,
  mediaUnavailableContent,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-media-unavailable';
import {
  chatwootErrorFields,
  inboundPresentUnverifiedClasses,
  inboundReceiverHttpError,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-receiver-errors';
import { isPhoneOnly, kindArrivedSoon, messageKindAsText, messageKindText, phoneOnlyReplacement } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-message-kinds';
import { lateSince, lateVerdict, mayGoHistoryWay } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-late-message';
import { extractWhatsappReplyStanzaId } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-reply-context';

import { requireTrustedChatwootUrl } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-trusted-egress';

function literalService() {
  const source = fs.readFileSync(
    path.resolve('src/api/integrations/chatbot/chatwoot/services/chatwoot.service.ts'),
    'utf8',
  );
  const file = ts.createSourceFile('service.ts', source, ts.ScriptTarget.Latest, true);
  const klass = file.statements.find(ts.isClassDeclaration)!;
  const methods = [
    'isDurableInboundBody',
    'isDurableLiveBody',
    'persistReceivedHistory',
    'entryWithRow',
    'replacePhoneOnly',
    'lateMessagesSince',
    'inboundRecord',
    'inboundProviderFingerprint',
    'deliverQueuedInbound',
    'deliverQueuedHistory',
    'receiverIdempotent',
    'verifyQueuedHistoryDestination',
    'requestInboundConversation',
    'createMessage',
    'processWhatsappEvent',
    'mediaPrefetchKey',
    'dropMediaPrefetch',
    'downloadInboundMedia',
  ].map((name) => klass.members.find((m) => m.name?.getText(file) === name)!.getText(file));
  const js = ts.transpileModule(`module.exports=class Consumer {${methods.join('\n')}}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const context = {
    // The provider bus is off in these sandboxes (utils/chatwoot-bus.ts).
    busInstanceEnabled: () => false,
    BUS_CAPTURE_CONVERSATION: -1,
    kindArrivedSoon, messageKindAsText, messageKindText,
    isPhoneOnly, phoneOnlyReplacement, tryAgain: (run: any) => run(), lateSince, lateVerdict, mayGoHistoryWay, chatwootIgnoresJid: () => false,
    module: { exports: undefined as any },
    historyRecoveryDestination: () => ({ destinationKey: "synthetic-destination" }),
    Buffer,
    structuredClone,
    Readable,
    path,
    mimeTypes: { extension: () => 'jpg' },
    JSON,
    canonicalInboundBody,
    durableWrappedMediaTypes: ['associatedChildMessage'],
    retainedHistoryDisplayBody,
    retainedHistoryMedia,
    persistHistoryIngress, ignoresHistoryPeer, normalizeStoredHistoryMessages, toChatwootSourceId,
    cachedHistoryMediaType, nativeCachedMediaPayload, CACHED_MEDIA_FILE_LIMIT, retainedVideoProxyUrl, readRetainedChatwootMedia, URL,
    chatwootImport:{getHistoryContentMessage:(service:any,body:any)=>service.getConversationMessage(body.message)},
    createHash,
    isDeepStrictEqual,
    legacyWhatsappGroupContent,
    classifyCachedHistoryRecord,
    inboundPayloadHash,
    inboundLedgerHash,
    inboundLedgerPayloadIntact,
    inboundDeliveryId,
    inboundHistoryDocumentProjection,
    inboundNativeSnapshot,
    resolveInboundNativeBody,
    MAX_NATIVE_COPIES,
    NATIVE_COPY_QUERY_LIMIT,
    inboundAcceptedSourceHashes,
    inboundSourceCandidates,
    inboundSourceIdentityHash,
    isBlankNativeCopy,
    isBlankReactionTwin,
    isInboundTransportOnly,
    chatwootErrorFields,
    inboundPresentUnverifiedClasses,
    inboundReceiverHttpError,
    deliverWithoutMedia,
    mediaFailureKind,
    mediaUnavailableContent,
    isLidJid,
      isGroupJid,
    isChatwootLinkedClientSentEvent,
    extractWhatsappReplyStanzaId,
    isChatwootOutboundEcho: async () => false,
    toCanonicalHistoryJid,
    chatwootEvoRouteBindingsEqual,
    extractChatwootIngressMentionJids,
    isChatwootLinkedClientSentEvent,
    Prisma: { AnyNull: 'synthetic-any-null' },
    requireTrustedChatwootUrl,
    axios: { post: async (..._args: any[]) => ({ data: { id: 9 } }) },
    i18next: { t: () => 'Contact' },
    formatIncomingWhatsappMentions: (value: string) => value,
    // C74: HEIC conversion is covered in chatwoot-heic-jpeg.test.ts; here media passes through.
    heicMediaAsJpeg: async (media: { bytes: Buffer; fileName: string }) => media,
  };
  vm.runInNewContext(js, context);
  const service = new context.module.exports();
  service.testAxios = context.axios;
  service.numberLinks = { get: async () => null };
  service.logger = { info() {}, warn() {}, error() {} };
  return service;
}
function fixture() {
  const service = literalService();
  const literalProcess = service.processWhatsappEvent;
  service.logger = { info() {}, warn() {}, error() {} };
  service.getAdsMessage = () => ({});
  service.getReactionMessage = () => null;
  service.isInteractiveButtonMessage = () => false;
  const peer = '120363000000000000@g.us';
  const native: any = {
    id: 'native-A',
    instanceId: 'one',
    key: { id: 'A', remoteJid: peer, fromMe: false },
    messageType: 'conversation',
    message: { conversation: 'synthetic' },
    messageTimestamp: 1700000000,
    pushName: 'sender',
    contextInfo: null,
    participant: null,
    status: 'READ',
    chatwootMessageId: null,
    chatwootInboxId: null,
    chatwootConversationId: null,
    chatwootContactInboxSourceId: null,
  };
  const provider = {
    id: 'provider',
    instanceId: 'one',
    accountId: '1',
    url: 'https://cw.synthetic',
    nameInbox: 'synthetic',
    enabled: true,
  };
  const binding = {
    version: 1,
    provider: 'evo_whatsapp',
    inbox_id: 42,
    instance_id: 'one',
    instance_name: 'one',
    receiver_fingerprint: 'a'.repeat(64),
  };
  const item: any = {
    id: inboundDeliveryId('one', native),
    instanceId: 'one',
    instanceName: 'one',
    providerId: 'provider',
    providerFingerprint: service.inboundProviderFingerprint(provider),
    accountId: 1,
    inboxId: 42,
    peer,
    sourceId: 'WAID:A',
    fromMe: false,
    payload: structuredClone(native),
    payloadHash: inboundPayloadHash(native),
    attempts: 1,
    leaseOwner: 'owner',
  };
  let rows: any[] = [];
  let creates = 0;
  const updates: any[] = [];
  const queries: any[] = [];
  const owner = () => ({
    id: 9,
    inbox_id: 42,
    message_type: 0,
    private: false,
    content: native.message.conversation,
    content_attributes: { we_digital_ingress: { source_payload_sha256: inboundPayloadHash(native) } },
    source_id: 'WAID:A',
    conversation_id: 77,
    account_id: 1,
    ci_inbox_id: 42,
    ci_contact_id: 3,
    contact_id: 3,
    contact_account_id: 1,
    identifier: peer,
    provider: 'whatsapp',
    peer,
    attachments: 0,
    contact_inbox_source_id: 'source-ci',
  });
  service.prismaRepository = {
    instance: { findUnique: async () => ({ name: 'one' }) },
    setting: {findUnique:async()=>({groupsIgnore:false})},
    chatwoot: { findUnique: async () => provider },
    message: {
      findMany: async () => [structuredClone(native)],
      updateMany: async (params: any) => {
        updates.push(params);
        return { count: 1 };
      },
    },
  };
  service.waMonitor = { waInstances: { one: { connectionStatus: { state: 'open' } } } };
  service.getInbox = async () => ({ id: 42 });
  service.buildEvoRouteBinding = () => binding;
  service.inboxRouteBinding = () => binding;
  service.inboundStore = {
    bindInbox: async (id: string, ownerName: string, inbox: number) => {
      assert.equal(id, item.id);
      assert.equal(ownerName, 'owner');
      assert.equal(inbox, 42);
      return true;
    },
  };
  service.createConversation = async () => 77;
  service.getConversationMessage = (msg: any) => msg.conversation;
  service.isMediaMessage = (msg: any) => Boolean(msg.imageMessage || msg.documentMessage);
  service.inboundDeliveryFence = new ChatwootIngressDeliveryFence();
  service.configService = { get: () => ({}) };
  service.receiverIdempotencyChecks = new Map();
  service.inboundMediaFallbacks = new WeakMap();
  service.durableInboundBodies = new WeakSet();
  service.inboundCanonicalContexts = new WeakMap();
  service.pgClient = {
    query: async (sql: string, params: any[]) => {
      queries.push({ sql, params });
      assert.equal(params[0], 1);
      assert.equal(params[1], 42);
      assert.equal(params[2][0], 'WAID:A');
      assert.ok(sql.includes('m.account_id=$1 AND m.inbox_id=$2'));
      return { rows: structuredClone(rows) };
    },
  };
  service.processWhatsappEvent = async (_event: string, _instance: any, body: any) => {
    assert.equal(service.durableInboundBodies.has(body), true);
    assert.equal(service.requestInboundConversation({ instanceId: 'one', instanceName: 'one' }, provider, body), 77);
    creates++;
    rows = [owner()];
    return { id: 9 };
  };
  return {
    service,
    literalProcess,
    item,
    native,
    provider,
    owner,
    get rows() {
      return rows;
    },
    set rows(value: any[]) {
      rows = value;
    },
    get creates() {
      return creates;
    },
    updates,
    queries,
  };
}

test('literal delivery reads scoped aliases before POST then fresh native version before exact-PK CAS', async () => {
  const f = fixture();
  const ack = await f.service.deliverQueuedInbound(f.item);
  assert.equal(ack.id, 9);
  assert.equal(f.creates, 1);
  assert.equal(f.queries.length, 2);
  assert.equal(f.updates.length, 1);
  assert.equal(f.updates[0].where.id, 'native-A');
  assert.equal(f.updates[0].where.key.equals.remoteJid, f.item.peer);
  assert.equal(f.updates[0].data.chatwootInboxId, 42);
  assert.equal(f.updates[0].data.chatwootContactInboxSourceId, 'source-ci');
});

// The group message of 2026-12-09: a plain text that quotes a location. The database gave the
// longitude back with a few changed last bits. Made-up coordinates, real shape.
function nudge(value: number, steps: number) {
  const float = new Float64Array([value]);
  new BigInt64Array(float.buffer)[0] += BigInt(steps);
  return float[0];
}
const quotedLocation = (degreesLatitude: number, degreesLongitude: number) => ({
  stanzaId: 'QUOTED',
  participant: '10000000001@s.whatsapp.net',
  quotedMessage: { locationMessage: { degreesLatitude, degreesLongitude, name: 'Synthetic place', jpegThumbnail: '/9j/4AAQ' } },
});
const LAT = -1.2345678901234567,
  LON = 101.23456789012345;

for (const [name, stored] of [
  ['unchanged', [LAT, LON]],
  ['longitude three steps lower', [LAT, nudge(LON, -3)]],
  ['both changed', [nudge(LAT, 4), nudge(LON, -4)]],
] as [string, [number, number]][]) {
  test(`a message that quotes a location is delivered when the database returns the coordinates: ${name}`, async () => {
    const f = fixture();
    f.native.contextInfo = quotedLocation(LAT, LON);
    const record = f.service.inboundRecord({ instanceId: 'one', instanceName: 'one' }, f.provider, f.native, 'pending');
    f.native.contextInfo = quotedLocation(...stored);
    Object.assign(f.item, { payload: structuredClone(f.native), payloadHash: record.payloadHash });
    assert.equal((await f.service.deliverQueuedInbound(f.item)).id, 9);
    assert.equal(f.creates, 1);
  });
}

test('a stored copy that really changed is still refused, and an older exact hash stays valid', async () => {
  const f = fixture();
  f.native.contextInfo = quotedLocation(LAT, LON);
  const { payloadHash } = f.service.inboundRecord({ instanceId: 'one', instanceName: 'one' }, f.provider, f.native, 'pending');
  for (const change of [
    (body: any) => (body.message.conversation = 'other text'),
    (body: any) => (body.contextInfo.quotedMessage.locationMessage.degreesLongitude += 0.00001), // about a metre
    (body: any) => (body.contextInfo.quotedMessage.locationMessage.name = 'Other place'),
  ]) {
    const payload = structuredClone(f.native);
    change(payload);
    Object.assign(f.item, { payload, payloadHash });
    await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundStoredSourceChanged/);
  }
  assert.equal(f.creates, 0);
  Object.assign(f.item, { payload: structuredClone(f.native), payloadHash: inboundPayloadHash(f.native) });
  assert.equal((await f.service.deliverQueuedInbound(f.item)).id, 9);
});

test('historical delivery uses verified v2 importer while offline, never live callbacks, and requires native readback', async () => {
  const f = fixture();
  (f.provider as any).importMessages = true;
  f.item.state = 'history_pending';
  f.service.waMonitor.waInstances.one.connectionStatus.state = 'close';
  f.service.getStoredHistoryRecoveryInbox = async () => ({id:42});
  f.rows=[{...f.owner(),display_id:77,created_at_epoch:f.native.messageTimestamp}];
  let imports = 0, corrupt = false;
  f.service.syncStoredHistoryRecoveryBatch = async (_instance: any, batch: any) => {
    imports++;
    assert.equal(batch.contractVersion, '2026-08-28');
    assert.equal(batch.messages.length, 1);
    assert.equal(batch.messages[0].sourceId, f.item.sourceId);
    assert.equal(batch.messages[0].expectedDirection, 'incoming');
    assert.equal(batch.scope, 'groups');
    assert.equal(batch.refreshLidMappings, false);
    assert.equal(batch.recoveryMode, 'standard');
    assert.equal(batch.expectedInboxId,42);
    return { skippedMessages:0, placeholderMessages:0,
      outcomes:[{sourceId:f.item.sourceId,status:'imported'}],
      nativeBindings:[{sourceId:f.item.sourceId,status:'bound',messageId:9,conversationId:77}] };
  };
  f.service.prismaRepository.message.findUnique = async () => ({...f.native,
    chatwootMessageId:corrupt?10:9,chatwootInboxId:42,chatwootConversationId:77});
  assert.deepEqual({...await f.service.deliverQueuedInbound(f.item)},{id:9,inbox_id:42,conversation_id:77});
  assert.equal(imports,1);assert.equal(f.creates,0);assert.equal(f.queries.length,2);
  corrupt=true;
  await assert.rejects(f.service.deliverQueuedInbound(f.item),/InboundNativePointerContradiction/);
});

test('history importer disabled after capture retains the task without a destination write', async () => {
  const f=fixture();f.item.state='history_pending';
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundRouteNotReady/);
  assert.equal(f.creates,0);assert.equal(f.queries.length,0);
});
test('lost POST ACK is recovered by unique scoped readback without another write', async () => {
  const f = fixture();
  f.service.processWhatsappEvent = async () => {
    f.rows = [f.owner()];
    throw new Error('lost ACK');
  };
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /lost ACK/);
  const ack = await f.service.deliverQueuedInbound(f.item);
  assert.equal(ack.id, 9);
  assert.equal(f.creates, 0);
});
test('root restored unique legacy text satisfies pending source without another POST', async () => {
  const f = fixture();
  const owner = f.owner();
  owner.content_attributes = {};
  f.rows = [owner];
  await f.service.deliverQueuedInbound(f.item);
  assert.equal(f.creates, 0);
});
for (const [label, change] of [
  ['crosspeer', { peer: '120363999999999999@g.us' }],
  ['differentinbox', { inbox_id: 33 }],
  ['wrongdirection', { message_type: 1 }],
  ['private', { private: true }],
  ['wrongCI', { ci_contact_id: 99 }],
  ['wrongContactAccount', { contact_account_id: 2 }],
  ['wrongGroupIdentifier', { identifier: 'foreign@g.us' }],
  ['differentbody', { content: 'foreign' }],
])
  test(`literal ${label} owner refuses without POST/native pointer change`, async () => {
    const f = fixture();
    f.rows = [{ ...f.owner(), ...(change as object) }];
    await assert.rejects(f.service.deliverQueuedInbound(f.item));
    assert.equal(f.creates, 0);
    // Same identity, other text: present but unverified, and linked to that message.
    assert.equal(f.updates.length, label === 'differentbody' ? 1 : 0);
  });
test('ambiguous two owners refuses instead of choosing a winner', async () => {
  const f = fixture();
  f.rows = [f.owner(), { ...f.owner(), id: 10 }];
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /Ambiguous/);
  assert.equal(f.creates, 0);
});
test('same source alias only in another inbox does not suppress current destination', async () => {
  const f = fixture();
  await f.service.deliverQueuedInbound(f.item);
  assert.ok(f.queries.every((q) => q.params[1] === 42));
  assert.equal(f.creates, 1);
});
test('current native edit replaces stale queued body before first destination creation', async () => {
  const f = fixture();
  f.native.message.conversation = 'latest edit';
  f.native.status = 'EDITED';
  await f.service.deliverQueuedInbound(f.item);
  assert.equal(f.creates, 1);
  assert.equal(f.updates[0].where.message.equals.conversation, 'latest edit');
});
test('unavailable native edit is retained and never rendered as an ordinary message', async () => {
  const f = fixture();
  f.native.message = null;
  f.native.status = 'EDITED';
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /PayloadUnavailable/);
  assert.equal(f.creates, 0);
  assert.equal(f.queries.length, 0);
});
test('source changes during POST leaves unconfirmed receipt and does not CAS pointers', async () => {
  const f = fixture();
  const original = f.service.processWhatsappEvent;
  f.service.processWhatsappEvent = async (...args: any[]) => {
    const ack = await original(...args);
    f.native.message.conversation = 'new edit during POST';
    return ack;
  };
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /ChangedDuringDelivery/);
  assert.equal(f.updates.length, 0);
});
test('closed native receiver holds delivery before any CW call', async () => {
  const f = fixture();
  f.service.waMonitor.waInstances.one.connectionStatus.state = 'close';
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /RouteNotReady/);
  assert.equal(f.queries.length, 0);
  assert.equal(f.creates, 0);
});
test('changed provider account or immutable route fingerprint holds, without retry to new receiver', async () => {
  const f = fixture();
  f.provider.accountId = '2';
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /RouteNotReady/);
  assert.equal(f.queries.length, 0);
});
test('native pointer contradiction is not overwritten after unique receiver readback', async () => {
  const f = fixture();
  f.native.chatwootMessageId = 999;
  f.rows = [f.owner()];
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /PointerContradiction/);
  assert.equal(f.updates.length, 0);
});

test('contradictory recorded source payload hash holds even when rendered text matches', async () => {
  const f = fixture();
  f.rows = [{ ...f.owner(), content_attributes: { we_digital_ingress: { source_payload_sha256: 'f'.repeat(64) } } }];
  // Present in the same inbox with the right identity but an unprovable stamp: closed, never confirmed or POSTed.
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundReceiverPresentUnverified/);
  assert.equal(f.creates, 0);
});
test('bounded native selection refuses overflow rather than assuming an unseen version matches', async () => {
  const f = fixture();
  f.service.prismaRepository.message.findMany = async () =>
    Array.from({ length: NATIVE_COPY_QUERY_LIMIT }, () => structuredClone(f.native));
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /Ambiguous/);
  assert.equal(f.creates, 0);
});
test('every durable retry rechecks receiver state, without a completed in-memory fence shortcut', async () => {
  const f = fixture();
  f.rows = [f.owner()];
  await f.service.deliverQueuedInbound(f.item);
  f.rows = [{ ...f.owner(), private: true }];
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /IdentityMismatch/);
});

for (const mode of ['ack', 'timeout', '502'])
  test(`literal queued text POST ${mode} uses trusted URL, bounded deadline and no legacy unscoped bind`, async () => {
    const f = fixture();
    let posts = 0,
      binds = 0;
    const body = structuredClone(f.native);
    f.service.durableInboundBodies.add(body);
    f.service.clientCw = async () => ({
      provider: { ...f.provider, token: 'synthetic-test-token' },
      client: {
        messages: {
          create: () => {
            throw Error('SDK path must not run');
          },
        },
      },
    });
    f.service.configService = {
      get: () => ({ TRUSTED_BASE_URL: 'https://cw.synthetic', NATIVE_BRIDGE_TOKEN: 'synthetic-bridge-token' }),
    };
    f.service.getReplyToIds = async () => ({ in_reply_to_external_id: 'WAID:parent' });
    f.service.ingressAttributes = async () => ({
      we_digital_ingress: { source_payload_sha256: inboundPayloadHash(body) },
    });
    f.service.bindInboundChatwootMessageId = async () => {
      binds++;
    };
    f.service.testAxios.post = async (url: string, data: any, config: any) => {
      posts++;
      assert.equal(url, 'https://cw.synthetic/api/v1/accounts/1/conversations/77/messages');
      assert.equal(config.timeout, 30000);
      assert.equal(config.maxRedirects, 0);
      assert.equal(config.headers['api-access-token'], 'synthetic-test-token');
      // Without the bridge credential Chatwoot answers a replay with a 422 unique violation.
      assert.equal(config.headers['X-Chatwoot-Native-Bridge-Token'], 'synthetic-bridge-token');
      assert.equal(data.source_id, 'WAID:A');
      assert.equal(data.message_type, 'incoming');
      assert.equal(data.private, false);
      assert.equal(data.content_attributes.in_reply_to_external_id, 'WAID:parent');
      assert.equal(data.content_attributes.we_digital_ingress.source_payload_sha256, inboundPayloadHash(body));
      if (mode !== 'ack')
        throw Object.assign(new Error('synthetic receiver failure'), {
          name: mode === '502' ? 'HTTP502' : 'TimeoutError',
        });
      return { data: { id: 9 } };
    };
    const action = f.service.createMessage(
      { instanceId: 'one', instanceName: 'one' },
      77,
      'synthetic',
      'incoming',
      false,
      undefined,
      body,
      'WAID:A',
    );
    if (mode === 'ack') assert.equal((await action).id, 9);
    else await assert.rejects(action);
    assert.equal(posts, 1);
    assert.equal(binds, 0);
  });

function useLiteralProcess(f: ReturnType<typeof fixture>) {
  let resolutions = 0;
  let writes = 0;
  let deliveredBody: any;
  f.service.createConversation = async () => {
    resolutions++;
    return 77;
  };
  f.service.clientCw = async () => ({ client: {}, provider: f.provider });
  f.service.processWhatsappEvent = f.literalProcess;
  f.service.createMessage = async (
    _instance: any,
    conversation: number,
    content: string,
    direction: string,
    _private: boolean,
    _tags: any,
    body: any,
    sourceId: string,
  ) => {
    assert.equal(conversation, 77);
    assert.equal(content, f.owner().content);
    assert.equal(direction, 'incoming');
    assert.equal(sourceId, 'WAID:A');
    deliveredBody = body;
    writes++;
    f.rows = [f.owner()];
    return { id: 9 };
  };
  return {
    get resolutions() {
      return resolutions;
    },
    get writes() {
      return writes;
    },
    get deliveredBody() {
      return deliveredBody;
    },
  };
}

test('literal incoming consumer resolves once and preserves owner/native post-ACK checks', async () => {
  const f = fixture();
  const calls = useLiteralProcess(f);
  const ack = await f.service.deliverQueuedInbound(f.item);
  assert.equal(ack.id, 9);
  assert.equal(calls.resolutions, 1);
  assert.equal(calls.writes, 1);
  assert.equal(f.queries.length, 2);
  assert.equal(f.updates.length, 1);
  assert.equal(f.service.inboundCanonicalContexts.has(calls.deliveredBody), false);
});

for (const [label, mutate] of [
  [
    'provider account',
    (f: any, _body: any) => {
      f.provider.accountId = '2';
    },
  ],
  [
    'provider route',
    (f: any, _body: any) => {
      f.provider.nameInbox = 'moved';
    },
  ],
  [
    'registered receiver',
    (f: any, _body: any) => {
      f.service.buildEvoRouteBinding = () => ({
        version: 1,
        provider: 'evo_whatsapp',
        inbox_id: 42,
        instance_id: 'one',
        instance_name: 'one',
        receiver_fingerprint: 'b'.repeat(64),
      });
    },
  ],
  [
    'receiver disconnected',
    (f: any, _body: any) => {
      f.service.waMonitor.waInstances.one.connectionStatus.state = 'close';
    },
  ],
  [
    'native peer',
    (_f: any, body: any) => {
      body.key.remoteJid = '120363999999999999@g.us';
    },
  ],
  [
    'native direction',
    (_f: any, body: any) => {
      body.key.fromMe = true;
    },
  ],
  [
    'native source',
    (_f: any, body: any) => {
      body.key.id = 'OTHER';
    },
  ],
  [
    'native version',
    (_f: any, body: any) => {
      body.message.conversation = 'changed';
    },
  ],
] as const)
  test(`request-local ${label} rotation refuses before POST, never reuses a changed context`, async () => {
    const f = fixture();
    const calls = useLiteralProcess(f);
    let received: any;
    f.service.processWhatsappEvent = async function (event: string, instance: any, body: any) {
      received = body;
      mutate(f, body);
      return f.literalProcess.call(this, event, instance, body);
    };
    await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundRequestCanonicalChanged/);
    assert.equal(calls.resolutions, 1);
    assert.equal(calls.writes, 0);
    assert.equal(f.updates.length, 0);
    assert.equal(f.service.inboundCanonicalContexts.has(received), false);
  });

test('retry after lost ACK discards the request context and resolves again before alias readback', async () => {
  const f = fixture();
  const calls = useLiteralProcess(f);
  let delivered: any;
  f.service.createMessage = async (
    _instance: any,
    _conversation: number,
    _content: string,
    _direction: string,
    _private: boolean,
    _tags: any,
    body: any,
  ) => {
    delivered = body;
    f.rows = [f.owner()];
    throw new Error('lost ACK');
  };
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /lost ACK/);
  assert.equal(f.service.inboundCanonicalContexts.has(delivered), false);
  const ack = await f.service.deliverQueuedInbound(f.item);
  assert.equal(ack.id, 9);
  assert.equal(calls.resolutions, 2);
});

test('a cloned body or another receiver cannot inherit request-local canonical authority', async () => {
  const f = fixture();
  let received: any;
  f.service.processWhatsappEvent = async function (_event: string, instance: any, body: any) {
    received = body;
    assert.equal(this.requestInboundConversation(instance, f.provider, structuredClone(body)), null);
    assert.throws(
      () => this.requestInboundConversation({ ...instance, instanceId: 'other' }, f.provider, body),
      /InboundRequestCanonicalChanged/,
    );
    assert.throws(
      () => this.requestInboundConversation({ ...instance, instanceName: 'other' }, f.provider, body),
      /InboundRequestCanonicalChanged/,
    );
    f.rows = [f.owner()];
    return { id: 9 };
  };
  await f.service.deliverQueuedInbound(f.item);
  assert.equal(f.service.inboundCanonicalContexts.has(received), false);
});

test('direct/non-queued incoming and outgoing calls continue their original resolver path', async () => {
  for (const fromMe of [false, true]) {
    const f = fixture();
    const calls = useLiteralProcess(f);
    const body = structuredClone(f.native);
    body.key.fromMe = fromMe;
    f.service.createMessage = async () => ({ id: 9 });
    await f.service.processWhatsappEvent('messages.upsert', { instanceId: 'one', instanceName: 'one' }, body);
    assert.equal(calls.resolutions, 1);
    assert.equal(f.service.inboundCanonicalContexts.has(body), false);
  }
});

for (const blank of [false, true])
  test(`provider-original plaintext survives ${blank ? 'blank' : 'equivalent'} crypto transport copy`, async () => {
    const f = fixture();
    f.native.message.senderKeyDistributionMessage = {
      groupId: f.item.peer,
      axolotlSenderKeyDistributionMessage: 'AQID',
    };
    f.item.payload = structuredClone(f.native);
    f.item.payload.message.senderKeyDistributionMessage.axolotlSenderKeyDistributionMessage = { 0: 1, 1: 2, 2: 3 };
    f.item.payloadHash = inboundPayloadHash(f.item.payload);
    const copy = structuredClone(f.native);
    copy.id = 'native-B';
    copy.messageTimestamp += 4;
    copy.message.senderKeyDistributionMessage.axolotlSenderKeyDistributionMessage = 'BAUG';
    if (blank) copy.message.conversation = '';
    f.service.prismaRepository.message.findMany = async () => [structuredClone(f.native), structuredClone(copy)];
    f.service.processWhatsappEvent = async (_event: string, _instance: any, body: any) => {
      assert.equal(body.messageTimestamp, f.item.payload.messageTimestamp);
      assert.equal(body.message.conversation, 'synthetic');
      f.rows = [
        { ...f.owner(), content_attributes: { we_digital_ingress: { source_payload_sha256: f.item.payloadHash } } },
      ];
      return { id: 9 };
    };
    const ack = await f.service.deliverQueuedInbound(f.item);
    assert.equal(ack.id, 9);
    assert.equal(f.updates.length, 2);
    assert.equal(f.updates[1].where.message.equals.conversation, blank ? '' : 'synthetic');
  });

test('existing plaintext destination reconciles event/native byte representation without a POST', async () => {
  const f = fixture();
  f.native.message.messageContextInfo = { messageSecret: 'AQID' };
  f.item.payload = structuredClone(f.native);
  f.item.payload.message.messageContextInfo.messageSecret = { 0: 1, 1: 2, 2: 3 };
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  f.rows = [
    { ...f.owner(), content_attributes: { we_digital_ingress: { source_payload_sha256: f.item.payloadHash } } },
  ];
  await f.service.deliverQueuedInbound(f.item);
  assert.equal(f.creates, 0);
  assert.equal(f.updates.length, 1);
});

for (const [label, change] of [
  [
    'different text',
    (copy: any) => {
      copy.message.conversation = 'conflicting';
    },
  ],
  [
    'blank edit',
    (copy: any) => {
      copy.message.conversation = '';
      copy.status = 'EDITED';
    },
  ],
  [
    'different author',
    (copy: any) => {
      copy.pushName = 'foreign';
    },
  ],
  [
    'cross peer',
    (copy: any) => {
      copy.key.remoteJid = 'foreign@g.us';
    },
  ],
  [
    'unknown control',
    (copy: any) => {
      copy.message.protocolMessage = { type: 0 };
    },
  ],
] as const)
  test(`transport reconciliation refuses ${label}`, async () => {
    const f = fixture();
    f.native.message.senderKeyDistributionMessage = {
      groupId: f.item.peer,
      axolotlSenderKeyDistributionMessage: 'AQID',
    };
    f.item.payload = structuredClone(f.native);
    f.item.payloadHash = inboundPayloadHash(f.item.payload);
    const copy = structuredClone(f.native);
    copy.id = 'native-B';
    change(copy);
    f.service.prismaRepository.message.findMany = async () => [structuredClone(f.native), copy];
    await assert.rejects(f.service.deliverQueuedInbound(f.item), /Ambiguous/);
    assert.equal(f.creates, 0);
    assert.equal(f.updates.length, 0);
  });

test('transport-copy source rotation during receiver POST invalidates ACK before any native pointer CAS', async () => {
  const f = fixture();
  f.native.message.senderKeyDistributionMessage = { groupId: f.item.peer, axolotlSenderKeyDistributionMessage: 'AQID' };
  f.item.payload = structuredClone(f.native);
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  const copy = structuredClone(f.native);
  copy.id = 'native-B';
  copy.messageTimestamp += 4;
  f.service.prismaRepository.message.findMany = async () => [structuredClone(f.native), structuredClone(copy)];
  f.service.processWhatsappEvent = async () => {
    f.rows = [f.owner()];
    copy.messageTimestamp++;
    return { id: 9 };
  };
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /ChangedDuringDelivery/);
  assert.equal(f.updates.length, 0);
});

test('transport-copy reconciliation does not grant outgoing retries', () => {
  const stored = {
    key: { id: 'outbound', remoteJid: 'peer@s.whatsapp.net', fromMe: true },
    messageType: 'conversation',
    messageTimestamp: 1700000000,
    status: 'READ',
    message: {
      conversation: 'synthetic',
      senderKeyDistributionMessage: { axolotlSenderKeyDistributionMessage: 'AQID' },
    },
  };
  const transportCopy = structuredClone(stored);
  transportCopy.messageTimestamp += 4;
  assert.throws(() => resolveInboundNativeBody([stored, transportCopy], stored), /Ambiguous/);
});

async function recoveredDocumentFixture() {
  const f = fixture();
  const bytes = Buffer.alloc(32, 7).toString('base64');
  f.native.key = {
    id: 'A',
    fromMe: false,
    remoteJid: '100000000000000@lid',
    remoteJidAlt: '628123456789@s.whatsapp.net',
    participant: '',
  };
  f.native.messageType = 'documentMessage';
  f.native.message = {
    documentMessage: {
      caption: '',
      fileSha256: bytes,
      fileEncSha256: bytes,
      mediaKey: bytes,
      jpegThumbnail: 'AQID',
      fileLength: { low: 110906, high: 0, unsigned: true },
      mimetype: 'application/pdf',
      fileName: 'synthetic.pdf',
    },
    messageContextInfo: { messageSecret: bytes, deviceListMetadata: { recipientKeyHash: 'AQID' } },
    mediaUrl: 'https://storage.synthetic/native.pdf',
  };
  f.native.participant = null;
  f.native.pushName = 'synthetic author';
  f.item.payload = structuredClone(f.native);
  delete f.item.payload.message.mediaUrl;
  for (const field of ['fileSha256', 'fileEncSha256', 'mediaKey', 'jpegThumbnail'])
    f.item.payload.message.documentMessage[field] = Object.fromEntries(
      [...Buffer.from(f.native.message.documentMessage[field], 'base64')].map((value, index) => [String(index), value]),
    );
  f.item.payload.message.messageContextInfo.messageSecret = { type: 'Buffer', data: [...Buffer.alloc(32, 7)] };
  f.item.payload.message.messageContextInfo.deviceListMetadata.recipientKeyHash = { 0: 1, 1: 2, 2: 3 };
  f.item.peer = f.native.key.remoteJid;
  f.item.id = inboundDeliveryId('one', f.item.payload);
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  const projected = await inboundHistoryDocumentProjection(f.native, f.item.payload);
  f.service.getConversationMessage = async (msg: any) => msg.documentMessage.caption;
  f.service.getReplyToIds = async () => ({});
  const binding = f.service.buildEvoRouteBinding();
  f.rows = [
    {
      ...f.owner(),
      peer: projected.key.remoteJid,
      identifier: projected.key.remoteJid,
      content: '',
      attachments: 1,
      created_at_epoch: f.native.messageTimestamp,
      content_attributes: {
        we_digital_ingress: {
          source_payload_sha256: inboundPayloadHash(projected),
          provider: 'evo_whatsapp',
          scope: 'direct',
          from_me: false,
          direction: 'inbound',
          route: structuredClone(binding),
        },
        provider_history_native: {
          message_id: f.native.id,
          from_me: false,
          remote_jid: projected.key.remoteJid,
          participant: '',
          participant_alt: null,
          push_name: f.native.pushName,
        },
        external_created_at: f.native.messageTimestamp,
      },
    },
  ];
  let physical = 0;
  f.service.assertTaggedHistoryMediaStored = async (
    messages: any[],
    instance: any,
    provider: any,
    inbox: number,
    required: Set<string>,
  ) => {
    physical++;
    assert.equal(inbox, 42);
    assert.deepEqual([...required], ['WAID:A']);
    assert.deepEqual(JSON.parse(JSON.stringify(messages[0])), JSON.parse(JSON.stringify(projected)));
    return new Set(['WAID:A']);
  };
  return {
    ...f,
    get rows() {
      return f.rows;
    },
    set rows(value: any[]) {
      f.rows = value;
    },
    get creates() {
      return f.creates;
    },
    get physical() {
      return physical;
    },
  };
}

test('exact cached document history projection confirms existing owner through full physical proof without POST', async () => {
  const f = await recoveredDocumentFixture();
  const original = JSON.stringify(f.item.payload);
  const native = JSON.stringify(f.native);
  const ack = await f.service.deliverQueuedInbound(f.item);
  assert.equal(ack.id, 9);
  assert.equal(f.creates, 0);
  assert.equal(f.physical, 1);
  assert.equal(f.queries.length, 2);
  assert.equal(JSON.stringify(f.item.payload), original);
  assert.equal(JSON.stringify(f.native), native);
  assert.equal(f.updates.length, 1);
  assert.equal(f.updates[0].data.chatwootMessageId, 9);
});

test('cached document fallback rejects semantic changes, malformed bytes, foreign owner and missing full proof', async () => {
  const changes = [
    (f: any) => (f.native.message.documentMessage.caption = 'changed'),
    (f: any) => (f.native.message.documentMessage.fileName = 'changed.pdf'),
    (f: any) => f.native.message.documentMessage.fileLength.low++,
    (f: any) => (f.native.message.unknownNode = { opaque: true }),
    (f: any) => (f.item.payload.message.documentMessage.fileSha256 = { 0: 999 }),
    (f: any) => (f.native.contextInfo = { stanzaId: 'foreign' }),
    (f: any) => (f.native.instanceId = 'foreign'),
    (f: any) => (f.native.status = 'EDITED'),
    (f: any) => f.native.messageTimestamp++,
    (f: any) => (f.native.messageType = 'imageMessage'),
  ];
  for (const mutate of changes) {
    const f = await recoveredDocumentFixture();
    mutate(f);
    f.item.payloadHash = inboundPayloadHash(f.item.payload);
    await assert.rejects(f.service.deliverQueuedInbound(f.item));
    assert.equal(f.creates, 0);
    // Never confirmed; at most the identity-proven owner is linked (present but unverified).
    assert.ok(f.updates.every((update: any) => update.data.chatwootMessageId === 9));
  }
  // Identity mismatches never link; a proven identity with unprovable metadata links only.
  for (const mutate of [
    (r: any) => (r.inbox_id = 43),
    (r: any) => (r.message_type = 1),
    (r: any) => (r.private = true),
    (r: any) => (r.peer = 'foreign@g.us'),
  ]) {
    const f = await recoveredDocumentFixture();
    const rows = f.rows;
    mutate(rows[0]);
    f.rows = rows;
    await assert.rejects(f.service.deliverQueuedInbound(f.item));
    assert.equal(f.creates, 0);
    assert.equal(f.updates.length, 0);
  }
  for (const mutate of [
    (r: any) => r.created_at_epoch++,
    (r: any) => r.content_attributes.external_created_at++,
    (r: any) => (r.content_attributes.provider_history_native.message_id = 'foreign'),
    (r: any) => (r.content_attributes.we_digital_ingress.route.receiver_fingerprint = 'f'.repeat(64)),
    (r: any) => (r.content_attributes.in_reply_to_external_id = 'WAID:foreign'),
    (r: any) => (r.content_attributes.we_digital_ingress.source_payload_sha256 = 'f'.repeat(64)),
  ]) {
    const f = await recoveredDocumentFixture();
    const rows = f.rows;
    mutate(rows[0]);
    f.rows = rows;
    await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundReceiverPresentUnverified/);
    assert.equal(f.creates, 0);
    assert.ok(f.updates.length <= 1 && f.updates.every((update: any) => update.data.chatwootMessageId === 9));
  }
  const f = await recoveredDocumentFixture();
  f.service.assertTaggedHistoryMediaStored = async () => {
    throw Error('actual object missing or SHA changed');
  };
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /object missing/);
  assert.equal(f.updates.length, 0);
});

test('destination rotation or lease loss cannot finish a cached document reconciliation', async () => {
  const f = await recoveredDocumentFixture();
  f.service.assertTaggedHistoryMediaStored = async () => {
    const rows = f.rows;
    rows[0].content = 'changed';
    f.rows = rows;
    return new Set(['WAID:A']);
  };
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /ChangedDuringConfirmation/);
  assert.equal(f.updates.length, 0);
  assert.equal(f.creates, 0);
  const next = await recoveredDocumentFixture();
  next.service.inboundStore.bindInbox = async () => false;
  await assert.rejects(next.service.deliverQueuedInbound(next.item), /DestinationChanged/);
  assert.equal(next.physical, 0);
  assert.equal(next.updates.length, 0);
});

test('existing document reaches only the official leased queue finish; lost finish lease remains pending', async () => {
  for (const finishAllowed of [true, false]) {
    const f = await recoveredDocumentFixture();
    let owner = '',
      finishCalls = 0,
      state = 'pending';
    const payloadHash = f.item.payloadHash;
    const store: any = {
      enqueue: async () => f.item,
      claim: async (_id: string, lease: string) => {
        owner = lease;
        return true;
      },
      renew: async () => true,
      finish: async (_id: string, lease: string, ack: any) => {
        assert.equal(lease, owner);
        assert.equal(f.physical, 1);
        assert.equal(ack.id, 9);
        finishCalls++;
        if (finishAllowed) state = 'confirmed';
        return finishAllowed;
      },
      defer: async (_id: string, lease: string) => {
        assert.equal(lease, owner);
        state = 'pending';
      },
      due: async () => [],
    };
    f.service.inboundStore.bindInbox = async (_id: string, lease: string) => lease === owner;
    const queue = new ChatwootInboundQueue(store, (item) => f.service.deliverQueuedInbound(item));
    const result = await queue.submit(f.item);
    await queue.stop();
    assert.equal(finishCalls, 1);
    assert.equal(state, finishAllowed ? 'confirmed' : 'pending');
    assert.equal(result?.id, finishAllowed ? 9 : undefined);
    assert.equal(f.item.payloadHash, payloadHash);
    assert.equal(f.creates, 0);
  }
});

 test('pre-upgrade stored group prefix is confirmed read-only without a duplicate POST or body rewrite', async () => {
  const f = fixture();
  f.rows = [{ ...f.owner(), content: '**sender:**\n\nsynthetic' }];
  await f.service.deliverQueuedInbound(f.item);
  assert.equal(f.creates, 0);
  assert.equal(f.updates.length, 1);
  assert.equal(f.rows[0].content, '**sender:**\n\nsynthetic');
});


test('native history capture keeps source-only records outside import window and ignored routes', async () => {
  const service = literalService();
  const native: any[] = [], intents: any[] = [];
  const provider = {id:'route',instanceId:'one',enabled:true,importMessages:true,accountId:'1',daysLimitImportMessages:1,ignoreJids:['@g.us','10000000001@s.whatsapp.net']};
  service.getProvider = async () => provider;
  service.configService = {get:() => ({ENABLED:true})};
  service.prismaRepository = {setting:{findUnique:async()=>({groupsIgnore:true})},$transaction:async (fn:any) => fn({message:{findMany:async()=>[],createMany:async({data}:any)=>native.push(...data)},chatwootInboundDelivery:{createMany:async({data}:any)=>intents.push(...data)}})};
  const row = (id:string,peer:string,age=0) => ({instanceId:'one',key:{id,remoteJid:peer,fromMe:false},message:{conversation:'Synthetic'},messageType:'conversation',messageTimestamp:Math.floor(Date.now()/1000)-age});
  const rows=[row('allowed','10000000002@s.whatsapp.net'),row('group','10000000000@g.us'),row('ignored','10000000001@s.whatsapp.net'),row('old','10000000002@s.whatsapp.net',172800),row('zero','0@s.whatsapp.net'),{...row('lid','90000000001@lid'),key:{id:'lid',remoteJid:'90000000001@lid',remoteJidAlt:'10000000001@s.whatsapp.net',fromMe:false}}];
  await service.persistReceivedHistory({instanceId:'one',instanceName:'synthetic'},rows);
  assert.equal(native.length,6); assert.equal(intents.length,1);
  assert.equal(intents[0].sourceId,'WAID:allowed'); assert.equal(intents[0].state,'history_pending');
  provider.importMessages=false;
  await service.persistReceivedHistory({instanceId:'one',instanceName:'synthetic'},[row('disabled','10000000002@s.whatsapp.net')]);
  assert.equal(native.length,7); assert.equal(intents.length,1);
});


for (const settings of [
  { importMessages: false, daysLimitImportMessages: 4500 },
  { importMessages: true, daysLimitImportMessages: 0 },
])
  test(`a number with ${JSON.stringify(settings)}: a late message is stored, gets its entry and is delivered; old history is not`, async () => {
    const f = fixture();
    const now = Math.floor(Date.now() / 1000);
    const hour = 3600;
    const native: any[] = [{ ...f.native, id: 'known', key: { ...f.native.key, id: 'KNOWN' } }];
    const entries: any[] = [];
    const warned: any[] = [];
    Object.assign(f.provider, settings, { ignoreJids: [] });
    f.service.logger = { info() {}, error() {}, warn: (line: string) => warned.push(JSON.parse(line)) };
    f.service.configService = { get: () => ({ ENABLED: true }) };
    f.service.getProvider = async () => f.provider;
    f.service.numberLinks = {
      get: async () => ({ firstAt: now - 900 * hour, resumeFrom: now - 3 * hour, lastAt: now, openedAt: now }),
    };
    f.service.prismaRepository.$transaction = async (run: any) =>
      run({
        message: { findMany: async () => native.map(({ key }) => ({ key })), createMany: async ({ data }: any) => native.push(...data) },
        chatwootInboundDelivery: { createMany: async ({ data }: any) => entries.push(...data) },
      });
    const row = (id: string, hours: number) => ({
      ...f.native,
      id: 'native-' + id,
      key: { ...f.native.key, id },
      messageTimestamp: now - hours * hour,
    });
    // LATE: during the break. KNOWN: EVO had it already. EDGE: long before the break. OLD: before the first connection.
    const all = [row('LATE', 2), row('KNOWN', 2), row('EDGE', 40), row('OLD', 901)];
    await f.service.persistReceivedHistory({ instanceId: 'one', instanceName: 'one' }, all);
    assert.equal(native.length, 4);
    assert.deepEqual(entries.map((item) => [item.sourceId, item.state]), [['WAID:LATE', 'history_pending']]);
    assert.deepEqual(warned.map(({ event, count }) => [event, count]), [['chatwoot_late_message_left_out', 1]]);
    assert.equal(await f.service.lateMessagesSince({ instanceId: 'one' }), now - 27 * hour);

    const stored = native.find(({ key }) => key.id === 'LATE');
    f.service.prismaRepository.message.findMany = async () => [stored];
    f.service.getStoredHistoryRecoveryInbox = async () => ({ id: 42 });
    f.service.syncStoredHistoryRecoveryBatch = async (_: any, batch: any, fromQueue: boolean) => {
      assert.equal(fromQueue, true);
      assert.equal(batch.messages[0].message.messageTimestamp, now - 2 * hour);
      return {
        skippedMessages: 0,
        placeholderMessages: 0,
        outcomes: [{ sourceId: 'WAID:LATE', status: 'imported' }],
        nativeBindings: [{ sourceId: 'WAID:LATE', status: 'bound', messageId: 9, conversationId: 77 }],
      };
    };
    f.service.verifyQueuedHistoryDestination = async () => undefined;
    f.service.prismaRepository.message.findUnique = async () => ({
      ...stored,
      chatwootMessageId: 9,
      chatwootInboxId: 42,
      chatwootConversationId: 77,
    });
    const item = { ...entries[0], instanceName: 'one', leaseOwner: 'lease' };
    f.service.prismaRepository.instance = { findUnique: async () => ({ name: 'one' }) };
    f.service.inboundStore.bindInbox = async () => true;
    assert.equal((await f.service.deliverQueuedInbound(item)).id, 9);
    if (!settings.importMessages) {
      f.service.numberLinks = { get: async () => null };
      await assert.rejects(f.service.deliverQueuedInbound(item), /InboundRouteNotReady/);
    }
  });

test('p-legal-312: no stored history comes in, neither without a Chatwoot connection nor when it gets one with the import off', async () => {
  const service = literalService();
  const native: any[] = [];
  const entries: any[] = [];
  const now = Math.floor(Date.now() / 1000);
  let provider: any = null;
  service.configService = { get: () => ({ ENABLED: true }) };
  service.getProvider = async () => provider;
  service.prismaRepository = {
    setting: { findUnique: async () => null },
    $transaction: async (run: any) =>
      run({
        message: { findMany: async () => native.map(({ key }) => ({ key })), createMany: async ({ data }: any) => native.push(...data) },
        chatwootInboundDelivery: { createMany: async ({ data }: any) => entries.push(...data) },
      }),
  };
  const row = (id: string, hours: number) => ({
    instanceId: 'one',
    key: { id, remoteJid: '10000000002@s.whatsapp.net', fromMe: false },
    messageType: 'conversation',
    message: { conversation: 'Synthetic' },
    messageTimestamp: now - hours * 3600,
  });
  const send = (rows: any[]) => service.persistReceivedHistory({ instanceId: 'one', instanceName: 'synthetic' }, rows);
  const history = [row('a', 1), row('b', 50), row('c', 5000)];
  await send(history);
  assert.deepEqual([native.length, entries.length], [3, 0]);
  // Connected to Chatwoot now: the phone sends its whole history once more, with messages EVO never had.
  provider = { id: 'route', instanceId: 'one', accountId: '1', enabled: true, importMessages: false, ignoreJids: [] };
  service.numberLinks = { get: async () => ({ firstAt: now - 60, resumeFrom: now - 60, lastAt: now, openedAt: now - 60 }) };
  await send([...history, row('d', 2), row('e', 4000)]);
  assert.deepEqual([native.length, entries.length], [5, 0]);
});

test('the entry of a live message whose first try failed waits for the live lane', async () => {
  const f = fixture();
  f.service.getProvider = async () => f.provider;
  const entry = await f.service.entryWithRow({ instanceId: 'one', instanceName: 'one' }, f.native, true);
  assert.deepEqual([entry.state, entry.sourceId, entry.attempts], ['pending', 'WAID:A', 0]);
  assert.equal(await f.service.entryWithRow({ instanceId: 'one', instanceName: 'one' }, { ...f.native, message: {}, messageType: 'unknown' }, true), null);
});

test('a message only the phone shows: from a client a normal entry, our own goes silently and opens no chat', async () => {
  const f = fixture();
  f.service.getProvider = async () => f.provider;
  const to = { instanceId: 'one', instanceName: 'one' };
  const now = Math.floor(Date.now() / 1000);
  const line = (fromMe: boolean, hours = 0) => ({
    ...f.native,
    key: { ...f.native.key, fromMe },
    messageType: 'placeholderMessage',
    message: { placeholderMessage: { type: 0 } },
    messageTimestamp: now - hours * 3600,
  });
  assert.equal(await f.service.entryWithRow(to, line(false), false), null);
  assert.equal((await f.service.entryWithRow(to, line(false), true)).state, 'pending');
  const own = await f.service.entryWithRow(to, line(true), false);
  assert.equal(own.state, 'history_pending');
  assert.equal(await f.service.entryWithRow(to, line(true, 25), false), null);
  assert.equal(await f.service.entryWithRow(to, line(false, 25), true), null);

  (f.provider as any).importMessages = true;
  f.service.prismaRepository.message.findMany = async () => [line(true)];
  f.service.prismaRepository.instance = { findUnique: async () => ({ name: 'one' }) };
  f.service.getStoredHistoryRecoveryInbox = async () => ({ id: 42 });
  f.service.inboundStore.bindInbox = async () => true;
  let asked: any[] = [];
  f.service.pgClient = { query: async (_: string, values: any[]) => ((asked = values), { rows: [] }) };
  f.service.syncStoredHistoryRecoveryBatch = async () => assert.fail('no chat, no write');
  await assert.rejects(f.service.deliverQueuedInbound({ ...own, instanceName: 'one', leaseOwner: 'lease' }), /InboundHistoryRouteIgnored/);
  assert.equal(asked[1], 42);
});

test('the message itself takes the place of the line, once; a file without a caption leaves it', async () => {
  const f = fixture();
  const edits: any[] = [];
  f.service.eventWhatsapp = async (event: string, _: any, body: any) => edits.push([event, body.key.id, body.text]);
  const to = { instanceId: 'one', instanceName: 'one' };
  await f.service.replacePhoneOnly(to, { key: f.native.key, message: { conversation: 'Synthetic *text*' } });
  await f.service.replacePhoneOnly(to, { key: f.native.key, message: { audioMessage: {} } });
  await f.service.replacePhoneOnly(to, { key: f.native.key, message: { placeholderMessage: { type: 0 } } });
  assert.deepEqual(edits, [['messages.edit', 'A', 'Synthetic **text**']]);
});

test('polls and company messages that arrive late get an entry, old ones from an import do not', async () => {
  const service = literalService();
  const intents: any[] = [];
  service.getProvider = async () => ({ id: 'route', instanceId: 'one', enabled: true, importMessages: true, accountId: '1', daysLimitImportMessages: 30, ignoreJids: [] });
  service.configService = { get: () => ({ ENABLED: true }) };
  service.prismaRepository = {
    setting: { findUnique: async () => null },
    $transaction: async (fn: any) =>
      fn({
        message: { findMany: async () => [], createMany: async () => undefined },
        chatwootInboundDelivery: { createMany: async ({ data }: any) => intents.push(...data) },
      }),
  };
  const row = (id: string, messageType: string, message: any, hours: number) => ({
    instanceId: 'one',
    key: { id, remoteJid: '10000000002@s.whatsapp.net', fromMe: false },
    messageType,
    message: { [messageType]: message },
    messageTimestamp: Math.floor(Date.now() / 1000) - hours * 3600,
  });
  await service.persistReceivedHistory({ instanceId: 'one', instanceName: 'synthetic' }, [
    row('poll', 'pollCreationMessageV3', { name: 'When?', options: [] }, 23),
    row('oldpoll', 'pollCreationMessageV3', { name: 'When?', options: [] }, 25),
    row('template', 'templateMessage', { hydratedTemplate: { hydratedContentText: 'Ready' } }, 1),
    row('oldtemplate', 'templateMessage', { hydratedTemplate: { hydratedContentText: 'Ready' } }, 25),
    row('invite', 'groupInviteMessage', { groupName: 'Trip' }, 1),
    row('line', 'placeholderMessage', { type: 0 }, 23),
    row('oldline', 'placeholderMessage', { type: 0 }, 25),
    { ...row('oldtext', 'conversation', '', 25), message: { conversation: 'text' } },
  ]);
  assert.deepEqual(
    intents.map((item) => [item.sourceId, item.state]),
    ['poll', 'template', 'invite', 'line', 'oldtext'].map((id) => ['WAID:' + id, 'history_pending']),
  );
});

test('a poll delivered by the history lane is confirmed by the text Chatwoot got', async () => {
  const f = fixture();
  (f.provider as any).importMessages = true;
  f.item.state = 'history_pending';
  f.item.providerFingerprint = f.service.inboundProviderFingerprint(f.provider);
  f.native.messageType = 'pollCreationMessageV3';
  f.native.message = { pollCreationMessageV3: { name: 'When?', options: [{ optionName: 'Monday' }] } };
  f.item.payload = structuredClone(f.native);
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  f.service.getStoredHistoryRecoveryInbox = async () => ({ id: 42 });
  f.service.syncStoredHistoryRecoveryBatch = async (_instance: any, _batch: any, fromQueue: boolean) => {
    assert.equal(fromQueue, true);
    return {
      skippedMessages: 0,
      placeholderMessages: 0,
      outcomes: [{ sourceId: f.item.sourceId, status: 'imported' }],
      nativeBindings: [{ sourceId: f.item.sourceId, status: 'bound', messageId: 9, conversationId: 77 }],
    };
  };
  f.service.prismaRepository.message.findUnique = async () => ({
    ...f.native,
    chatwootMessageId: 9,
    chatwootInboxId: 42,
    chatwootConversationId: 77,
  });
  const row = { ...f.owner(), display_id: 77, created_at_epoch: f.native.messageTimestamp };
  f.rows = [{ ...row, content: '**Poll**\nWhen?\n- Monday' }];
  assert.equal((await f.service.deliverQueuedInbound(f.item)).id, 9);
  f.rows = [{ ...row, content: 'something else' }];
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundHistoryDestinationUnconfirmed/);
});

test('history delivery refuses groupsIgnore and late resolved ignored LID aliases before importer writes', async()=>{
 for(const kind of ['group','exact','wildcard']) {
  const f=fixture();(f.provider as any).importMessages=true;f.item.state='history_pending';
  if(kind==='group') f.service.prismaRepository.setting.findUnique=async()=>({groupsIgnore:true});
  else {
   f.native.key.remoteJid='90000000001@lid';f.item.peer=f.native.key.remoteJid;f.item.payload=structuredClone(f.native);f.item.id=inboundDeliveryId('one',f.item.payload);f.item.payloadHash=inboundPayloadHash(f.item.payload);
   (f.provider as any).ignoreJids=[kind==='exact'?'10000000001@s.whatsapp.net':'@s.whatsapp.net'];
   f.service.resolvePhoneJidForLid=async()=> '10000000001@s.whatsapp.net';
  }
  f.item.providerFingerprint=f.service.inboundProviderFingerprint(f.provider);
  await assert.rejects(f.service.deliverQueuedInbound(f.item),/InboundHistoryRouteIgnored/);
  assert.equal(f.creates,0);assert.equal(f.queries.length,0);
 }
});

test('existing historical media requires actual bytes, preserves verified legacy attachment, and rejects wrong content/time',async()=>{
 const f=fixture(); const bytes=Buffer.from('synthetic-document');const digest=createHash('sha256').update(bytes).digest();
 const native={...f.native,messageType:'documentMessage',message:{documentMessage:{caption:'synthetic',mimetype:'application/pdf',fileLength:bytes.length,fileSha256:digest.toString('base64')}}};
 const binding={messageId:9,conversationId:77};const instance={instanceId:'one',instanceName:'one'};
 f.service.getConversationMessage=(msg:any)=>msg.documentMessage?.caption || msg.conversation;
 f.service.configService={get:()=>({TRUSTED_BASE_URL:'https://cw.synthetic',NATIVE_BRIDGE_TOKEN:'synthetic'})};
 const row={...f.owner(),display_id:77,created_at_epoch:native.messageTimestamp,content:'synthetic'};f.rows=[row];
 let downloads=0, corrupt=false;f.service.testAxios.request=async (request:any)=>{
  if(request.responseType==='arraybuffer'){downloads++;return {data:corrupt?Buffer.from('corrupt'):bytes}};
  return {data:{payload:[{...row,conversation_id:77,created_at:native.messageTimestamp,attachments:[{id:5,message_id:9,account_id:1,file_type:'file',content_type:'application/pdf',file_size:bytes.length,download_url:'https://cw.synthetic/rails/active_storage/blobs/proxy/synthetic/file.pdf'}]}]}};
 };
 await assert.rejects(f.service.verifyQueuedHistoryDestination(native,instance,f.provider,42,binding),/InboundReceiverMediaUnconfirmed/);assert.equal(downloads,0);
 f.rows=[{...row,attachment_id:5,blob_id:'8',byte_size:String(bytes.length),content_type:'application/pdf'}];
 await f.service.verifyQueuedHistoryDestination(native,instance,f.provider,42,binding);assert.equal(downloads,1);
 corrupt=true;
 await assert.rejects(f.service.verifyQueuedHistoryDestination(native,instance,f.provider,42,binding));
 for(const changed of [{content:'wrong'},{created_at_epoch:native.messageTimestamp+1}]) {
  f.rows=[{...row,...changed}];await assert.rejects(f.service.verifyQueuedHistoryDestination(native,instance,f.provider,42,binding),/InboundHistoryDestinationUnconfirmed/);
 }
 assert.equal(f.creates,0);
});

test('incoming image sender-key retransmission retains the exact original image and timestamp', async () => {
  const f = fixture();
  f.native.messageType = 'imageMessage';
  f.native.message = {
    imageMessage: { caption: 'synthetic passport', fileSha256: 'AQID', mediaKey: 'BAUG' },
    senderKeyDistributionMessage: { groupId: f.item.peer, axolotlSenderKeyDistributionMessage: 'AQID' },
  };
  f.item.payload = structuredClone(f.native);
  f.item.payload.message.imageMessage.fileSha256 = { 0: 1, 1: 2, 2: 3 };
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  const copy = structuredClone(f.native);
  copy.id = 'image-transport-copy';
  copy.messageTimestamp += 4;
  copy.message.senderKeyDistributionMessage.axolotlSenderKeyDistributionMessage = 'BAUG';
  f.service.prismaRepository.message.findMany = async () => [structuredClone(f.native), structuredClone(copy)];
  f.service.processWhatsappEvent = async (_event: string, _instance: any, body: any) => {
    assert.equal(body.messageTimestamp, f.item.payload.messageTimestamp);
    // Same image, delivered in the persisted base64 byte encoding Baileys can decrypt.
    assert.equal(JSON.stringify(body.message), JSON.stringify(canonicalInboundBody(f.item.payload).message));
    f.rows = [
      {
        ...f.owner(),
        attachments: 1,
        content_attributes: { we_digital_ingress: { source_payload_sha256: f.item.payloadHash } },
      },
    ];
    return { id: 9 };
  };
  f.service.isMediaMessage = () => true;
  assert.equal((await f.service.deliverQueuedInbound(f.item)).id, 9);
  assert.equal(f.updates.length, 2);
});

for (const change of [
  'caption',
  'mediaKey',
  'fileSha256',
  'participant',
  'edited',
  'outgoing',
  'missingAnchor',
  'overCopyLimit',
]) {
  test(`image transport reconciliation rejects ${change}`, () => {
    const original: any = {
      instanceId: 'one',
      key: { id: 'image', remoteJid: '120000000@g.us', fromMe: false, participant: '1@lid' },
      messageType: 'imageMessage',
      message: {
        imageMessage: { caption: 'original', fileSha256: 'AQID', mediaKey: 'BAUG' },
        senderKeyDistributionMessage: { axolotlSenderKeyDistributionMessage: 'AQID' },
      },
      messageTimestamp: 1700000000,
      status: 'READ',
    };
    const stored = structuredClone(original);
    const copy = structuredClone(original);
    copy.messageTimestamp += 4;
    copy.message.senderKeyDistributionMessage.axolotlSenderKeyDistributionMessage = 'BAUG';
    if (['caption', 'mediaKey', 'fileSha256'].includes(change)) copy.message.imageMessage[change] = 'changed';
    if (change === 'participant') copy.key.participant = '2@lid';
    if (change === 'edited') copy.status = 'EDITED';
    if (change === 'outgoing') {
      original.key.fromMe = true;
      stored.key.fromMe = true;
      copy.key.fromMe = true;
    }
    const other = structuredClone(copy);
    other.messageTimestamp += 1;
    const sources =
      change === 'missingAnchor'
        ? [copy, other]
        : change === 'overCopyLimit'
          ? [original, ...Array.from({ length: MAX_NATIVE_COPIES }, () => structuredClone(copy))]
          : [original, copy];
    assert.throws(() => resolveInboundNativeBody(sources, stored), /Ambiguous/);
  });
}

// Prod 2026-11-10: the persisted Message row keeps protobuf bytes as base64,
// the frozen ledger payload as numeric-key objects (JSON of a Uint8Array).
function numericBytes(base64: string) {
  return Object.fromEntries([...Buffer.from(base64, 'base64')].map((byte, i) => [String(i), byte]));
}
function encodedFixture() {
  const f = fixture();
  f.native.message = {
    conversation: 'synthetic',
    messageContextInfo: { messageSecret: Buffer.alloc(32, 7).toString('base64') },
  };
  f.item.payload = structuredClone(f.native);
  f.item.payload.message.messageContextInfo.messageSecret = numericBytes(f.native.message.messageContextInfo.messageSecret);
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  assert.notEqual(inboundPayloadHash(f.native), f.item.payloadHash);
  return f;
}

test('history delivery finds the base64 native row for a numeric-key frozen payload (was InboundNativeSourceAmbiguous)', async () => {
  const f = encodedFixture();
  (f.provider as any).importMessages = true;
  f.item.state = 'history_pending';
  f.service.getStoredHistoryRecoveryInbox = async () => ({ id: 42 });
  f.rows = [{ ...f.owner(), display_id: 77, created_at_epoch: f.native.messageTimestamp }];
  let imported: any = null;
  f.service.syncStoredHistoryRecoveryBatch = async (_instance: any, batch: any) => {
    imported = batch.messages[0].message;
    return {
      skippedMessages: 0,
      placeholderMessages: 0,
      outcomes: [{ sourceId: f.item.sourceId, status: 'imported' }],
      nativeBindings: [{ sourceId: f.item.sourceId, status: 'bound', messageId: 9, conversationId: 77 }],
    };
  };
  f.service.prismaRepository.message.findUnique = async () => ({
    ...f.native,
    chatwootMessageId: 9,
    chatwootInboxId: 42,
    chatwootConversationId: 77,
  });
  assert.deepEqual({ ...(await f.service.deliverQueuedInbound(f.item)) }, { id: 9, inbox_id: 42, conversation_id: 77 });
  // The importer receives the native row itself, not the frozen payload encoding.
  assert.equal(imported.id, 'native-A');
});

test('history delivery closes sender-key-only blank copies as transport, without importer writes', async () => {
  const f = fixture();
  (f.provider as any).importMessages = true;
  f.item.state = 'history_pending';
  f.native.message = { conversation: '', senderKeyDistributionMessage: { groupId: f.item.peer, axolotlSenderKeyDistributionMessage: 'AQID' } };
  f.item.payload = structuredClone(f.native);
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  f.service.syncStoredHistoryRecoveryBatch = async () => assert.fail('no importer write');
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundTransportOnly/);
  f.item.state = 'pending';
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundTransportOnly/);
  assert.equal(f.creates, 0);
});

test('history delivery closes blank reaction twins and blank native text as transport, not retries', async () => {
  const reactionRow = { messageType: 'reactionMessage', message: { reactionMessage: { text: '' } } };
  const f = fixture();
  (f.provider as any).importMessages = true;
  f.item.state = 'history_pending';
  f.item.payload = { ...f.item.payload, messageType: 'conversation', message: { conversation: '' } };
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  f.item.id = inboundDeliveryId(f.item.instanceId, f.item.payload);
  f.service.syncStoredHistoryRecoveryBatch = async () => assert.fail('no importer write');
  f.service.prismaRepository.message.findMany = async (args: any) => (args?.select ? [reactionRow] : []);
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundTransportOnly/);
  // Another row under the key still refuses as before.
  f.service.prismaRepository.message.findMany = async (args: any) =>
    args?.select ? [{ messageType: 'conversation', message: { conversation: 'other' } }] : [];
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundNativeSourceUnavailable/);
  // A stored native copy that is itself empty text has nothing to import either.
  const g = fixture();
  (g.provider as any).importMessages = true;
  g.item.state = 'history_pending';
  g.native.message = { conversation: '' };
  g.item.payload = structuredClone(g.native);
  g.item.payloadHash = inboundPayloadHash(g.item.payload);
  g.item.id = inboundDeliveryId(g.item.instanceId, g.item.payload);
  g.service.syncStoredHistoryRecoveryBatch = async () => assert.fail('no importer write');
  await assert.rejects(g.service.deliverQueuedInbound(g.item), /InboundTransportOnly/);
  assert.equal(f.creates + g.creates, 0);
});

test('existing receiver row stamped from the frozen payload encoding confirms without another POST (was ReceiverPayloadUnconfirmed)', async () => {
  const f = encodedFixture();
  f.rows = [
    {
      ...f.owner(),
      content_attributes: { we_digital_ingress: { source_payload_sha256: f.item.payloadHash } },
    },
  ];
  const ack = await f.service.deliverQueuedInbound(f.item);
  assert.equal(ack.id, 9);
  assert.equal(f.creates, 0);
  // A stamp from some other source still refuses.
  const g = encodedFixture();
  g.rows = [{ ...g.owner(), content_attributes: { we_digital_ingress: { source_payload_sha256: 'f'.repeat(64) } } }];
  await assert.rejects(g.service.deliverQueuedInbound(g.item), /InboundReceiverPresentUnverified/);
  assert.equal(g.creates, 0);
});

test('a native row never written after the ledger commit delivers from the frozen payload; another row under the key still refuses', async () => {
  const f = fixture();
  f.service.prismaRepository.message.findMany = async () => [];
  f.service.prismaRepository.message.count = async () => 0;
  assert.equal((await f.service.deliverQueuedInbound(f.item)).id, 9);
  assert.equal(f.creates, 1);
  const g = fixture();
  // The candidate query finds nothing; the by-id lookup (with `select`) finds another row.
  g.service.prismaRepository.message.findMany = async (args: any) =>
    args?.select ? [{ messageType: 'conversation', message: { conversation: 'other' } }] : [];
  await assert.rejects(g.service.deliverQueuedInbound(g.item), /InboundNativeSourceUnavailable/);
  assert.equal(g.creates, 0);
});

test('a blank text copy whose key holds only a reaction is transport-only, not a retry', async () => {
  const reactionRow = { messageType: 'reactionMessage', message: { reactionMessage: { text: '' } } };
  const f = fixture();
  f.item.payload = { ...f.item.payload, messageType: 'conversation', message: { conversation: '' } };
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  f.item.id = inboundDeliveryId(f.item.instanceId, f.item.payload);
  f.service.prismaRepository.message.findMany = async (args: any) => (args?.select ? [reactionRow] : []);
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundTransportOnly/);
  assert.equal(f.creates, 0);
  // Text under that key, or a non-reaction row, keeps the old behaviour.
  const g = fixture();
  g.item.attempts = 1;
  g.service.prismaRepository.message.findMany = async (args: any) => (args?.select ? [reactionRow] : []);
  await assert.rejects(g.service.deliverQueuedInbound(g.item), /InboundNativeSourceUnavailable/);
  assert.equal(g.creates, 0);
});

test('a reaction row stored under the same key is not a content source (was InboundNativeSourceAmbiguous)', async () => {
  const f = fixture();
  const reaction = {
    ...structuredClone(f.native),
    id: 'native-reaction',
    messageType: 'reactionMessage',
    message: { reactionMessage: { key: f.native.key, text: 'x' } },
  };
  f.service.prismaRepository.message.findMany = async () => [structuredClone(f.native), structuredClone(reaction)];
  assert.equal((await f.service.deliverQueuedInbound(f.item)).id, 9);
  assert.equal(f.creates, 1);
  assert.deepEqual(
    f.updates.map((update) => update.where.id),
    ['native-A'],
  );
});

function idempotentReceiver(f: ReturnType<typeof fixture>, advertised: unknown = '2026-11-10') {
  let capabilityReads = 0;
  f.service.configService = { get: () => ({ INBOUND_RECEIVER_IDEMPOTENCY: true }) };
  // The fast path is for first attempts only.
  f.item.attempts = 0;
  f.service.providerConversationRequest = async (_provider: any, method: string, data: any) => {
    assert.equal(method, 'GET');
    assert.equal(JSON.stringify(data), JSON.stringify({ inbox_id: 42 }));
    capabilityReads++;
    if (advertised instanceof Error) throw advertised;
    return { enabled: true, provider: 'whatsapp', message_source_idempotency_contract_version: advertised };
  };
  return () => capabilityReads;
}

test('idempotent receiver: POST without the pre-POST owner read, post-POST confirmation kept', async () => {
  const f = fixture();
  const reads = idempotentReceiver(f);
  const ack = await f.service.deliverQueuedInbound(f.item);
  assert.equal(ack.id, 9);
  assert.equal(ack.receiver_path, 'idempotent');
  assert.equal(f.creates, 1);
  assert.equal(f.queries.length, 1);
  assert.equal(f.updates.length, 1);
  // The capability is cached per inbox.
  await f.service.deliverQueuedInbound({ ...f.item });
  assert.equal(reads(), 1);
});

test('idempotent receiver replay: the receiver returns the existing message and the ack must match it', async () => {
  const f = fixture();
  idempotentReceiver(f);
  f.rows = [f.owner()];
  let posts = 0;
  f.service.processWhatsappEvent = async () => {
    posts++;
    return { id: 9 };
  };
  assert.equal((await f.service.deliverQueuedInbound(f.item)).id, 9);
  assert.equal(posts, 1);
  f.service.processWhatsappEvent = async () => ({ id: 10 });
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundReceiverAckMismatch/);
});

test('idempotent receiver falls back to the verified path when off, not advertised, unreachable, or after a receiver refusal', async () => {
  for (const setup of [
    (f: any) => f,
    (f: any) => idempotentReceiver(f, null),
    (f: any) => idempotentReceiver(f, new Error('502')),
    (f: any) => {
      idempotentReceiver(f);
      f.item.lastErrorClass = 'InboundReceiverOutcomeUnconfirmed';
    },
  ]) {
    const f = fixture();
    setup(f);
    const ack = await f.service.deliverQueuedInbound(f.item);
    assert.equal(ack.receiver_path, 'verified');
    assert.equal(f.queries.length, 2);
  }
});
// Prod 2026-11-10: expired or undecryptable media kept rows failing forever.
function mediaFixture(download: () => Promise<any>) {
  const f = fixture();
  f.native.messageType = 'imageMessage';
  f.native.message = {
    imageMessage: { mimetype: 'image/jpeg', mediaKey: Buffer.alloc(32, 1).toString('base64'), fileLength: 3 },
  };
  f.item.payload = structuredClone(f.native);
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  f.service.createConversation = async () => 77;
  f.service.clientCw = async () => ({ client: {}, provider: f.provider });
  f.service.processWhatsappEvent = f.literalProcess;
  f.service.isMediaMessage = (msg: any) => Boolean(msg?.imageMessage || msg?.documentMessage);
  f.service.getConversationMessage = (msg: any) => msg?.imageMessage?.caption ?? msg?.conversation;
  f.service.waMonitor.waInstances.one.getBase64FromMediaMessage = download;
  const calls = { texts: [] as string[], files: 0 };
  f.service.sendData = async () => {
    calls.files++;
    return { id: 9 };
  };
  f.service.createMessage = async (_instance: any, conversation: number, content: string, direction: string) => {
    assert.equal(conversation, 77);
    assert.equal(direction, 'incoming');
    calls.texts.push(content);
    f.rows = [{ ...f.owner(), content, attachments: 0 }];
    return { id: 9 };
  };
  return { f, calls };
}

test('media that cannot be obtained is delivered once as a text placeholder and acked media_unavailable', async () => {
  for (const reason of [
    'Error: error:1C800064:Provider routines::bad decrypt',
    'Error: native_media_refresh_deadline_unknown_no_retry',
    'Error: native_media_refresh_source_nonunique',
    'Error: Failed to re-upload media (2)',
    'Error: native_media_refresh_bytes_unqualified',
  ]) {
    const { f, calls } = mediaFixture(async () => {
      throw Object.assign(new Error(reason), { name: 'BadRequestException' });
    });
    const ack = await f.service.deliverQueuedInbound(f.item);
    assert.equal(ack.id, 9, reason);
    assert.equal(ack.media_unavailable, true);
    assert.deepEqual(calls.texts, ['[Photo — file no longer available]']);
    assert.equal(calls.files, 0);
    // A retry finds the placeholder owner and confirms it without another POST.
    const again = await f.service.deliverQueuedInbound(f.item);
    assert.equal(again.media_unavailable, true);
    assert.equal(calls.texts.length, 1);
  }
});

test('the caption is kept above the placeholder', async () => {
  const { f, calls } = mediaFixture(async () => {
    throw new Error('Failed to re-upload media (2)');
  });
  f.native.message.imageMessage.caption = 'passport scan';
  f.item.payload = structuredClone(f.native);
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  await f.service.deliverQueuedInbound(f.item);
  assert.deepEqual(calls.texts, ['passport scan\n\n[Photo — file no longer available]']);
});

test('transient download errors retry first; unknown errors fall back after a few attempts', async () => {
  const transient = mediaFixture(async () => {
    throw new Error('connect ETIMEDOUT');
  });
  await assert.rejects(transient.f.service.deliverQueuedInbound(transient.f.item), /ETIMEDOUT/);
  assert.equal(transient.calls.texts.length, 0);
  transient.f.item.attempts = 12;
  assert.equal((await transient.f.service.deliverQueuedInbound(transient.f.item)).media_unavailable, true);
  const unknown = mediaFixture(async () => {
    throw new Error('something new');
  });
  unknown.f.item.attempts = 2;
  await assert.rejects(unknown.f.service.deliverQueuedInbound(unknown.f.item), /something new/);
  unknown.f.item.attempts = 3;
  assert.equal((await unknown.f.service.deliverQueuedInbound(unknown.f.item)).media_unavailable, true);
});

test('a placeholder-looking owner with an attachment, or other text, is not taken for a media-unavailable delivery', async () => {
  const { f } = mediaFixture(async () => assert.fail('no download for an existing owner'));
  f.rows = [{ ...f.owner(), content: '[Photo — file no longer available]', attachments: 0 }];
  assert.equal((await f.service.deliverQueuedInbound(f.item)).media_unavailable, true);
  f.rows = [{ ...f.owner(), content: 'different', attachments: 0 }];
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundReceiverPresentUnverified/);
});

// Prod 2026-11-10: requeued rows looped on AxiosError (Chatwoot 422 RecordNotUnique)
// because the durable POST lacked the bridge credential and every retry skipped the owner read.
test('a retry reads receiver owners first and confirms an existing message without POSTing', async () => {
  for (const setup of [(f: any) => (f.item.attempts = 186), (f: any) => (f.item.lastErrorClass = 'AxiosError')]) {
    const f = fixture();
    f.service.configService = { get: () => ({ INBOUND_RECEIVER_IDEMPOTENCY: true }) };
    f.service.providerConversationRequest = async () => ({ message_source_idempotency_contract_version: '2026-11-10' });
    f.item.attempts = 0;
    setup(f);
    f.rows = [f.owner()];
    const ack = await f.service.deliverQueuedInbound(f.item);
    assert.equal(ack.id, 9);
    assert.equal(ack.receiver_path, 'verified');
    assert.equal(f.creates, 0);
  }
});

test('receiver POST failures become ledger classes with status-specific retry semantics', async () => {
  const axiosError = (status?: number, error?: string) =>
    Object.assign(new Error('Request failed'), {
      name: 'AxiosError',
      isAxiosError: true,
      ...(status
        ? { response: { status, data: { error, message: 'Jane +62 811 personal text' } } }
        : { code: 'ECONNRESET' }),
    });
  for (const [error, expected] of [
    [axiosError(409, 'whatsapp_source_conflict'), /InboundReceiverSourceConflict/],
    [axiosError(422, 'Validation failed'), /InboundReceiverRejected/],
    [axiosError(502), /InboundReceiverUnavailable/],
    [axiosError(), /InboundReceiverUnreachable/],
  ] as const) {
    const f = fixture();
    f.service.processWhatsappEvent = async () => {
      throw error;
    };
    await assert.rejects(f.service.deliverQueuedInbound(f.item), expected);
  }
  const fields = chatwootErrorFields(axiosError(409, 'whatsapp_source_conflict'));
  assert.deepEqual(fields, { errorClass: 'AxiosError', status: 409, code: 'whatsapp_source_conflict' });
  assert.deepEqual(chatwootErrorFields(axiosError(422, 'Validation failed: Jane')), {
    errorClass: 'AxiosError',
    status: 422,
  });
  assert.deepEqual(chatwootErrorFields(axiosError()), { errorClass: 'AxiosError', networkCode: 'ECONNRESET' });
  assert.equal(JSON.stringify(chatwootErrorFields(axiosError(422, 'x'))).includes('Jane'), false);
  assert.equal(inboundReceiverHttpError(new Error('plain')), null);
});

// Prod 2026-11-11: ~2,600 present-but-unverified rows never got their Chatwoot id,
// so replies, edits and reactions on them could not find the message.
test('an owner already present but unverifiable is reported as present, never POSTed, and linked', async () => {
  const f = fixture();
  f.rows = [{ ...f.owner(), content: 'edited later in Chatwoot' }];
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /InboundReceiverPresentUnverified/);
  assert.equal(f.creates, 0);
  assert.equal(f.updates.length, 1);
  assert.equal(f.updates[0].where.id, 'native-A');
  assert.deepEqual(JSON.parse(JSON.stringify(f.updates[0].data)), {
    chatwootMessageId: 9,
    chatwootInboxId: 42,
    chatwootConversationId: 77,
    chatwootContactInboxSourceId: 'source-ci',
  });
  // A native row already pointing elsewhere is never overwritten; the row still closes as present.
  const c = fixture();
  c.native.chatwootMessageId = 555;
  c.rows = [{ ...c.owner(), content: 'edited later in Chatwoot' }];
  await assert.rejects(c.service.deliverQueuedInbound(c.item), /InboundReceiverPresentUnverified/);
  assert.equal(c.updates.length, 0);
  assert.ok(inboundPresentUnverifiedClasses.has('InboundReceiverContentChanged'));
  // Identity mismatches are not "present": they still refuse as before.
  const g = fixture();
  g.rows = [{ ...g.owner(), private: true }];
  await assert.rejects(g.service.deliverQueuedInbound(g.item), /IdentityMismatch/);
});

// Prod 2026-11-11: the media download turned mediaKey/fileSha256/fileEncSha256 of the
// delivered body into Buffers before the receiver stamp was hashed, so every inbound
// media message failed its stamp check and closed unlinked as already_present.
test('a media download cannot change the delivered body, so the receiver stamp confirms', async () => {
  const bytes = Buffer.from('jpeg-bytes');
  const { f, calls } = mediaFixture(async () => ({ base64: bytes.toString('base64'), mimetype: 'image/jpeg' }));
  f.native.message.imageMessage.fileSha256 = createHash('sha256').update(bytes).digest('base64');
  f.native.message.imageMessage.fileEncSha256 = Buffer.alloc(32, 2).toString('base64');
  f.native.message.imageMessage.fileLength = bytes.length;
  f.item.payload = structuredClone(f.native);
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  f.service.waMonitor.waInstances.one.getBase64FromMediaMessage = async ({ message }: any) => {
    // What the Baileys download does to the object it is given.
    for (const field of ['mediaKey', 'fileSha256', 'fileEncSha256'])
      message.message.imageMessage[field] = Buffer.from(message.message.imageMessage[field], 'base64');
    return { base64: bytes.toString('base64'), mimetype: 'image/jpeg' };
  };
  f.service.sendData = async (...args: any[]) => {
    calls.files++;
    const body = args[6];
    f.rows = [
      {
        ...f.owner(),
        content: '',
        attachments: 1,
        content_attributes: { we_digital_ingress: { source_payload_sha256: inboundPayloadHash(body) } },
      },
    ];
    return { id: 9 };
  };
  f.item.attempts = 0;
  const ack = await f.service.deliverQueuedInbound(f.item);
  assert.equal(ack.id, 9);
  assert.equal(calls.files, 1);
  assert.equal(f.updates.length, 1);
});

test('media rows stamped by the old in-place download confirm on a retry (recovery of already_present rows)', async () => {
  const { f } = mediaFixture(async () => assert.fail('an existing owner is never downloaded again'));
  f.native.message.imageMessage.fileSha256 = Buffer.alloc(32, 3).toString('base64');
  f.native.message.imageMessage.fileEncSha256 = Buffer.alloc(32, 4).toString('base64');
  f.item.payload = structuredClone(f.native);
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  const legacy = structuredClone(f.native);
  for (const field of ['mediaKey', 'fileSha256', 'fileEncSha256'])
    legacy.message.imageMessage[field] = Buffer.from(legacy.message.imageMessage[field], 'base64');
  f.rows = [
    {
      ...f.owner(),
      content: '',
      attachments: 1,
      content_attributes: { we_digital_ingress: { source_payload_sha256: inboundPayloadHash(legacy) } },
    },
  ];
  const ack = await f.service.deliverQueuedInbound(f.item);
  assert.equal(ack.id, 9);
  assert.equal(f.creates, 0);
  assert.equal(f.updates.length, 1);
});

// Prod 2026-11-02..11: album child photos arrive as associatedChildMessage with
// Uint8Array byte fields. They failed durable admission (persisted-shape validator),
// went to the non-durable path, which saw no media and dropped them: none of ~250
// reached Chatwoot.
function albumChild(bytes: Buffer) {
  const jpegThumbnail = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 0xff, 0xd9]).toString('base64');
  const image = {
    url: 'https://mmg.whatsapp.net/synthetic',
    mimetype: 'image/jpeg',
    fileSha256: createHash('sha256').update(bytes).digest('base64'),
    fileLength: { low: bytes.length, high: 0, unsigned: true },
    height: 10,
    width: 10,
    mediaKey: Buffer.alloc(32, 1).toString('base64'),
    fileEncSha256: Buffer.alloc(32, 2).toString('base64'),
    directPath: '/v/synthetic',
    mediaKeyTimestamp: { low: 1794355300, high: 0, unsigned: false },
    jpegThumbnail,
    caption: 'album caption',
    contextInfo: { pairedMediaType: 1 },
    annotations: [],
    scanLengths: [],
  };
  return {
    associatedChildMessage: { message: { imageMessage: image } },
    messageContextInfo: {
      messageAssociation: { associationType: 1, parentMessageKey: { id: 'P', remoteJid: 'x@g.us', fromMe: false } },
    },
  };
}

test('a live poll and a company template are durable and delivered as text once', async () => {
  for (const [type, value, content] of [
    ['pollCreationMessageV3', { name: 'When?', options: [{ optionName: 'Monday' }] }, '**Poll**\nWhen?\n- Monday'],
    ['templateMessage', { hydratedTemplate: { hydratedContentText: 'Ready', unknownField: 1 } }, 'Ready'],
  ] as const) {
    const f = fixture();
    f.native.messageType = type;
    f.native.message = { [type]: value };
    f.item.payload = structuredClone(f.native);
    f.item.payloadHash = inboundPayloadHash(f.item.payload);
    assert.equal(f.service.isDurableLiveBody(f.native), true);
    // History still decides by its own strict shapes.
    if (type !== 'templateMessage') assert.equal(f.service.isDurableInboundBody(f.native), false);
    const owner = f.owner;
    (f as any).owner = () => ({ ...owner(), content });
    f.service.createConversation = async () => 77;
    f.service.clientCw = async () => ({ client: {}, provider: f.provider });
    f.service.processWhatsappEvent = f.literalProcess;
    let writes = 0;
    f.service.createMessage = async (_i: any, _c: number, text: string) => {
      assert.equal(text, content);
      writes++;
      f.rows = [f.owner()];
      return { id: 9 };
    };
    assert.equal((await f.service.deliverQueuedInbound(f.item)).id, 9);
    assert.equal(writes, 1);
  }
});

test('a poll Chatwoot refuses fails with the real reason, not with an unconfirmed outcome', async () => {
  const f = fixture();
  f.native.messageType = 'pollCreationMessageV3';
  f.native.message = { pollCreationMessageV3: { name: 'When?', options: [{ optionName: 'Monday' }] } };
  f.item.payload = structuredClone(f.native);
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  f.service.createConversation = async () => 77;
  f.service.clientCw = async () => ({ client: {}, provider: f.provider });
  f.service.processWhatsappEvent = f.literalProcess;
  f.service.createMessage = async () => {
    throw new Error('ChatwootRefused');
  };
  await assert.rejects(f.service.deliverQueuedInbound(f.item), /ChatwootRefused/);
});

test('a live album child photo (Uint8Array bytes) is durable', () => {
  const service = literalService();
  const persisted: any = {
    key: { id: 'A', remoteJid: '120363000000000000@g.us', fromMe: false },
    messageType: 'associatedChildMessage',
    messageTimestamp: 1794355300,
    status: 'READ',
    message: albumChild(Buffer.from('album-bytes')),
  };
  const live = structuredClone(persisted);
  const image = live.message.associatedChildMessage.message.imageMessage;
  for (const field of ['fileSha256', 'mediaKey', 'fileEncSha256', 'jpegThumbnail'])
    image[field] = new Uint8Array(Buffer.from(image[field], 'base64'));
  assert.throws(() => classifyCachedHistoryRecord(live, false));
  assert.equal(service.isDurableInboundBody(persisted), true);
  assert.equal(service.isDurableInboundBody(live), true);
});

test('a queued album child is delivered as its own image with caption and confirmed', async () => {
  const bytes = Buffer.from('album-bytes');
  const f = fixture();
  f.native.messageType = 'associatedChildMessage';
  f.native.message = albumChild(bytes);
  f.item.payload = structuredClone(f.native);
  f.item.payloadHash = inboundPayloadHash(f.item.payload);
  f.service.processWhatsappEvent = f.literalProcess;
  f.service.clientCw = async () => ({ client: {}, provider: f.provider });
  f.service.isMediaMessage = (msg: any) => Boolean(msg?.imageMessage || msg?.documentMessage);
  f.service.getConversationMessage = (msg: any) => msg?.imageMessage?.caption ?? msg?.conversation;
  let delivered: any = null;
  f.service.waMonitor.waInstances.one.getBase64FromMediaMessage = async ({ message }: any) => {
    assert.ok(message.message.imageMessage);
    return { base64: bytes.toString('base64'), mimetype: 'image/jpeg' };
  };
  f.service.sendData = async (...args: any[]) => {
    delivered = { content: args[4], body: args[6] };
    f.rows = [
      {
        ...f.owner(),
        content: args[4],
        attachments: 1,
        content_attributes: { we_digital_ingress: { source_payload_sha256: inboundPayloadHash(args[6]) } },
      },
    ];
    return { id: 9 };
  };
  const ack = await f.service.deliverQueuedInbound(f.item);
  assert.equal(ack.id, 9);
  assert.equal(delivered.content, 'album caption');
  assert.equal(delivered.body.messageType, 'imageMessage');
  assert.equal(f.updates.length, 1);
  assert.equal(f.updates[0].where.messageType, 'associatedChildMessage');
});

test('the recovery tool computes the same provider fingerprint as the service', () => {
  const service = literalService();
  const provider = {
    id: 'provider',
    instanceId: 'one',
    accountId: '1',
    url: 'https://chatwoot.invalid',
    nameInbox: 'WA - One',
    number: null,
    ignoreJids: ['@g.us'],
  };
  assert.equal(inboundProviderFingerprint(provider), service.inboundProviderFingerprint(provider));
});

test('a row live delivery already created is confirmed by identity: arrival time and live format may differ', async () => {
  const f = fixture();
  const binding = { messageId: 9, conversationId: 77 };
  const instance = { instanceId: 'one', instanceName: 'one' };
  f.service.getConversationMessage = (msg: any) => msg.conversation;
  const row = {
    ...f.owner(),
    display_id: 77,
    created_at_epoch: f.native.messageTimestamp + 12,
    content: '**Synthetic sender:** live formatted text',
  };
  f.rows = [row];
  // Imported by history: the exact timestamp and content are still required.
  await assert.rejects(
    f.service.verifyQueuedHistoryDestination(f.native, instance, f.provider, 42, binding),
    /InboundHistoryDestinationUnconfirmed/,
  );
  // Already present (importer outcome "existing"): identity is enough.
  await f.service.verifyQueuedHistoryDestination(f.native, instance, f.provider, 42, binding, true);
  // Identity still decides: another conversation, a private note, another direction or a deletion never pass.
  for (const changed of [{ display_id: 78 }, { private: true }, { message_type: 1 }, { content_attributes: { deleted: true } }, { id: 10 }]) {
    f.rows = [{ ...row, ...changed }];
    await assert.rejects(
      f.service.verifyQueuedHistoryDestination(f.native, instance, f.provider, 42, binding, true),
      /InboundHistoryDestinationUnconfirmed/,
    );
  }
  assert.equal(f.creates, 0);
});
