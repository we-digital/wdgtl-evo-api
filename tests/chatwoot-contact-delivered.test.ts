import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import ts from 'typescript';

import {
  buildContactDeliveredRequest,
  buildProviderAckTimeoutRequest,
  chunkMessageIds,
  ContactDeliveredCoalescer,
  groupAckTimeouts,
  normalizeWhatsappMessageId,
  PROVIDER_ACK_TIMEOUT_DEFAULT_MS,
  ProviderAckWatchdog,
  providerAckTimeoutMs,
  RecentKeys,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-contact-delivered';
import { CHATWOOT_READ_STATE_HEADER } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-read-state';

test('builds contact_delivered and provider_ack_timeout requests with the read-state token', () => {
  const params = { baseUrl: 'https://cw.example//', accountId: 1, conversationId: 42, messageIds: [7, 9], token: 't' };
  const delivered = buildContactDeliveredRequest(params);
  assert.equal(delivered.url, 'https://cw.example/api/v1/accounts/1/conversations/42/contact_delivered');
  assert.deepEqual(delivered.headers, { [CHATWOOT_READ_STATE_HEADER]: 't' });
  assert.deepEqual(delivered.data, { message_ids: [7, 9] });

  const timeout = buildProviderAckTimeoutRequest(params);
  assert.equal(timeout.url, 'https://cw.example/api/v1/accounts/1/conversations/42/provider_ack_timeout');
  assert.deepEqual(timeout.data, { message_ids: [7, 9] });
});

test('splits message ids into Chatwoot-sized requests', () => {
  assert.deepEqual(chunkMessageIds([3, 1, 3, 2]), [[1, 2, 3]]);
  const chunks = chunkMessageIds(Array.from({ length: 250 }, (_, i) => i + 1));
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [100, 100, 50],
  );
});

test('delivery acks of one conversation become one batch that keeps every message id', async () => {
  const flushed: any[] = [];
  const timers: (() => void)[] = [];
  const coalescer = new ContactDeliveredCoalescer<string>(
    async (batch) => {
      flushed.push(batch);
    },
    1_000,
    (fn) => timers.push(fn),
  );

  coalescer.add('inst-a', 42, [7], 0, 'ctx1');
  coalescer.add('inst-a', 42, [9], 2, 'ctx2');
  coalescer.add('inst-a', 42, [7], 1, 'ctx3');
  coalescer.add('inst-b', 42, [11], 0, 'other');
  coalescer.add('inst-a', 43, [12], 0, 'third');

  assert.equal(timers.length, 3);
  timers.forEach((fn) => fn());
  await Promise.resolve();

  const batch = flushed.find((item) => item.conversationId === 42 && item.context !== 'other');
  assert.deepEqual([...batch.messageIds].sort(), [7, 9]);
  assert.equal(batch.attempt, 0);
  assert.equal(batch.receipts, 3);
  assert.equal(batch.context, 'ctx3');
  assert.equal(flushed.length, 3);
  assert.equal(coalescer.size, 0);
});

test('a message acked by several recipient devices is looked up once', () => {
  let now = 0;
  const seen = new RecentKeys(10_000, 100, () => now);
  assert.equal(seen.claim('i:WD1'), true);
  assert.equal(seen.claim('i:WD1'), false);
  now = 10_001;
  assert.equal(seen.claim('i:WD1'), true);
  seen.release('i:WD1');
  assert.equal(seen.claim('i:WD1'), true);
});

test('the no-ack timeout defaults to 5 minutes and only accepts sane overrides', () => {
  assert.equal(PROVIDER_ACK_TIMEOUT_DEFAULT_MS, 5 * 60_000);
  assert.equal(providerAckTimeoutMs(undefined), 5 * 60_000);
  assert.equal(providerAckTimeoutMs(''), 5 * 60_000);
  assert.equal(providerAckTimeoutMs('0'), 0);
  assert.equal(providerAckTimeoutMs('120000'), 120_000);
  for (const bad of ['abc', '1000', String(2 * 60 * 60_000), '-5']) assert.equal(providerAckTimeoutMs(bad), 5 * 60_000);
});

test('normalizes Chatwoot WAID source ids to Baileys message ids', () => {
  assert.equal(normalizeWhatsappMessageId('WAID:3EB0ABC'), '3EB0ABC');
  assert.equal(normalizeWhatsappMessageId('WD4801123CADF74A08C9'), 'WD4801123CADF74A08C9');
  assert.equal(normalizeWhatsappMessageId(''), null);
  assert.equal(normalizeWhatsappMessageId(42), null);
});

function watchdog(timeoutMs = 300_000) {
  const clock = { now: 1_000_000 };
  return { clock, dog: new ProviderAckWatchdog<string>(timeoutMs, () => clock.now, 5) };
}

test('a send without any ack expires after the timeout, once', () => {
  const { clock, dog } = watchdog();
  assert.equal(dog.watch('inst', 'WD1', { conversationId: 4, messageId: 40 }, 'ctx'), true);
  clock.now += 299_999;
  assert.deepEqual(dog.sweep(), []);
  clock.now += 1;
  const expired = dog.sweep();
  assert.equal(expired.length, 1);
  assert.equal(expired[0].whatsappMessageId, 'WD1');
  assert.deepEqual(expired[0].target, { conversationId: 4, messageId: 40 });
  assert.deepEqual(dog.sweep(), []);
});

test('an ack before or after the send registration ends the watch', () => {
  const { clock, dog } = watchdog();
  dog.ack('inst', 'WD-early');
  assert.equal(dog.watch('inst', 'WAID:WD-early', { conversationId: 1, messageId: 1 }, 'ctx'), false);

  dog.watch('inst', 'WAID:WD-late', { conversationId: 1, messageId: 2 }, 'ctx');
  dog.ack('inst', 'WD-late');
  // Same id on another WhatsApp number is a different message.
  dog.watch('other', 'WD-late', { conversationId: 9, messageId: 3 }, 'ctx');
  clock.now += 600_000;
  assert.deepEqual(
    dog.sweep().map((watch) => watch.scope),
    ['other'],
  );
});

test('the watch is bounded and can be turned off', () => {
  const { dog } = watchdog();
  for (let i = 0; i < 5; i += 1)
    assert.equal(dog.watch('inst', `WD${i}`, { conversationId: 1, messageId: i + 1 }, 'c'), true);
  assert.equal(dog.watch('inst', 'WD-over', { conversationId: 1, messageId: 99 }, 'c'), false);
  assert.equal(dog.size, 5);

  const off = new ProviderAckWatchdog<string>(0);
  assert.equal(off.enabled, false);
  assert.equal(off.watch('inst', 'WD1', { conversationId: 1, messageId: 1 }, 'c'), false);
});

test('expired sends are grouped per number and conversation', () => {
  const groups = groupAckTimeouts([
    { scope: 'a', whatsappMessageId: 'WD1', target: { conversationId: 4, messageId: 41 }, context: 'x', sentAt: 0 },
    { scope: 'a', whatsappMessageId: 'WD2', target: { conversationId: 4, messageId: 40 }, context: 'x', sentAt: 0 },
    { scope: 'a', whatsappMessageId: 'WD3', target: { conversationId: 4, messageId: 40 }, context: 'x', sentAt: 0 },
    { scope: 'a', whatsappMessageId: 'WD4', target: { conversationId: 5, messageId: 50 }, context: 'x', sentAt: 0 },
  ]);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].messageIds, [40, 41]);
  assert.deepEqual(groups[0].whatsappMessageIds, ['WD1', 'WD2', 'WD3']);
  assert.deepEqual(groups[1].messageIds, [50]);
});

// The production messages.update handler, run without a socket (same harness as
// whatsapp-delivery-error.test.ts): which receipts reach the Chatwoot service.
const text = fs.readFileSync('src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts', 'utf8');
const ast = ts.createSourceFile('service.ts', text, ts.ScriptTarget.Latest, true);
let handler: ts.Expression;
function visit(node: ts.Node) {
  if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && node.name.text === 'messages.update')
    handler = node.initializer;
  ts.forEachChild(node, visit);
}
visit(ast);
const code = ts.transpileModule(`const update = ${handler.getText(ast)};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function receiptHarness() {
  const calls: { kind: string; id: string; remoteJid?: string }[] = [];
  const cache = new Map();
  const context = {
    instance: { id: 'synthetic-instance', name: 'synthetic' },
    instanceId: 'synthetic-instance',
    localChatwoot: { enabled: true },
    logger: { verbose() {}, info() {}, warn() {} },
    baileysCache: { get: async (k: string) => cache.get(k), set: async (k: string, v: any) => cache.set(k, v) },
    configService: { get: () => ({ ENABLED: true, SAVE_DATA: { NEW_MESSAGE: false, MESSAGE_UPDATE: false } }) },
    chatwootService: {
      eventWhatsapp: (event: string, _instance: any, body: any) => calls.push({ kind: event, id: body.key.id }),
      noteWhatsappProviderAck: (instance: any, id: string) => {
        assert.equal(instance.instanceId, 'synthetic-instance');
        calls.push({ kind: 'ack', id });
      },
      noteWhatsappDelivered: (_instance: any, key: any) =>
        calls.push({ kind: 'delivered', id: key.id, remoteJid: key.remoteJid }),
    },
    prismaRepository: { chat: { findFirst: async () => null }, messageUpdate: { createMany: async () => undefined } },
    sendDataWebhook: () => undefined,
    updateChatUnreadMessages: async () => undefined,
  };
  const update = new Function('status', 'Events', 'isJidGroup', `${code}; return update;`).call(
    context,
    { 0: 'ERROR', 1: 'PENDING', 2: 'SERVER_ACK', 3: 'DELIVERY_ACK', 4: 'READ', 5: 'PLAYED' },
    { MESSAGES_UPDATE: 'messages.update', MESSAGES_DELETE: 'messages.delete' },
    (jid: string) => jid.endsWith('@g.us'),
  );
  return { calls, update };
}

test('a DELIVERY_ACK for our message in a direct chat is forwarded by id, LID or phone JID alike', async () => {
  const { calls, update } = receiptHarness();
  await update(
    [
      { key: { id: 'WD-LID', fromMe: true, remoteJid: '123456789@lid' }, update: { status: 3, messageTimestamp: 1 } },
      {
        key: { id: 'WD-PN', fromMe: true, remoteJid: '628100000@s.whatsapp.net' },
        update: { status: 3, messageTimestamp: 1 },
      },
    ],
    {},
  );
  assert.deepEqual(
    calls.filter((call) => call.kind === 'delivered').map((call) => call.id),
    ['WD-LID', 'WD-PN'],
  );
  assert.deepEqual(
    calls.filter((call) => call.kind === 'ack').map((call) => call.id),
    ['WD-LID', 'WD-PN'],
  );
});

test('server acks and reads end the watch; incoming, error and group receipts are not deliveries', async () => {
  const { calls, update } = receiptHarness();
  await update(
    [
      { key: { id: 'WD-S', fromMe: true, remoteJid: '1@s.whatsapp.net' }, update: { status: 2, messageTimestamp: 1 } },
      { key: { id: 'WD-R', fromMe: true, remoteJid: '1@s.whatsapp.net' }, update: { status: 4, messageTimestamp: 1 } },
      { key: { id: 'WD-E', fromMe: true, remoteJid: '1@s.whatsapp.net' }, update: { status: 0, messageTimestamp: 1 } },
      { key: { id: 'IN-1', fromMe: false, remoteJid: '1@s.whatsapp.net' }, update: { status: 3, messageTimestamp: 1 } },
      { key: { id: 'WD-G', fromMe: true, remoteJid: '1203@g.us' }, update: { status: 3, messageTimestamp: 1 } },
    ],
    {},
  );
  assert.deepEqual(
    calls.filter((call) => call.kind === 'delivered'),
    [],
  );
  assert.deepEqual(
    calls.filter((call) => call.kind === 'ack').map((call) => call.id),
    ['WD-S', 'WD-R', 'WD-G'],
  );
  assert.deepEqual(
    calls.filter((call) => call.kind === 'messages.read').map((call) => call.id),
    ['WD-R'],
  );
});
