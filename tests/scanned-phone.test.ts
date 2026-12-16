import makeWASocket, { Curve, hmacSign, initAuthCreds, proto } from 'baileys';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { WebSocketServer } from 'ws';

import { compareScannedPhone } from '../src/api/integrations/channel/whatsapp/scanned-phone';
import { BaileysStartupService } from '../src/api/integrations/channel/whatsapp/whatsapp.baileys.service';

// Invented numbers.
const OURS = '6281200000615';
const OTHER = '6281300000999';
const saved = { ownerJid: `${OURS}@s.whatsapp.net`, number: OURS };
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

test('the right phone is the same in every spelling, and only a clearly different one is wrong', () => {
  const cases: [any, any, string][] = [
    [{ id: `${OURS}:12@s.whatsapp.net` }, saved, 'same'],
    [{ id: `${OURS}_1:12@s.whatsapp.net` }, saved, 'same'],
    [{ id: `${OURS}@c.us` }, saved, 'same'],
    [{ id: `${OURS}:12@s.whatsapp.net` }, { ownerJid: `${OURS}:3@s.whatsapp.net` }, 'same'],
    [{ id: `${OURS}:12@s.whatsapp.net` }, { ownerJid: '+62 812-0000-0615' }, 'same'],
    [{ id: `${OTHER}:12@s.whatsapp.net` }, saved, 'wrong'],
    // the same phone written in another way: never refused
    [{ id: `${OURS}:1@s.whatsapp.net` }, { ownerJid: '081200000615@s.whatsapp.net' }, 'unverified'],
    [{ id: `${OURS}:1@s.whatsapp.net` }, { ownerJid: '62081200000615@s.whatsapp.net' }, 'unverified'],
    [{ id: '5511900000001:1@s.whatsapp.net' }, { ownerJid: '551100000001@s.whatsapp.net' }, 'unverified'],
    // a LID is not a phone number
    [{ id: '123456789012345:1@lid' }, saved, 'unverified'],
    [{ id: `${OURS}:1@s.whatsapp.net`, lid: '123456789012345:1@lid' }, { ownerJid: '123456789012345@lid' }, 'same'],
    [{ id: `${OURS}:1@s.whatsapp.net`, lid: '99999999999:1@lid' }, { ownerJid: '123456789012345@lid' }, 'unverified'],
    [{ id: `${OURS}:1@s.whatsapp.net` }, { ownerJid: '123456789012345@lid' }, 'unverified'],
    [{ id: `${OTHER}:99@hosted` }, saved, 'unverified'],
    [{ id: 'nonsense' }, saved, 'unverified'],
    [{ id: `${OTHER}:1@s.whatsapp.net` }, { ownerJid: '12@s.whatsapp.net' }, 'unverified'],
    // never connected: a number typed by hand is only a hint
    [{ id: `${OURS}:1@s.whatsapp.net` }, { ownerJid: null, number: null }, 'first'],
    [{ id: `${OURS}:1@s.whatsapp.net` }, { ownerJid: null, number: '0812 0000 0615' }, 'first'],
    [{ id: `${OTHER}:1@s.whatsapp.net` }, { ownerJid: null, number: '0812 0000 0615' }, 'unverified'],
    [{ id: `${OTHER}:1@s.whatsapp.net` }, null, 'unverified'],
  ];
  for (const [scanned, before, expected] of cases)
    assert.equal(compareScannedPhone(scanned, before), expected, JSON.stringify([scanned, before]));
});

/** What WhatsApp sends when a phone has scanned the code, signed as Baileys checks it. */
function pairSuccess(creds: any, jid: string) {
  const account = Curve.generateKeyPair();
  const details = proto.ADVDeviceIdentity.encode({ rawId: 1, timestamp: 1, keyIndex: 1 }).finish();
  const message = Buffer.concat([Buffer.from([6, 0]), details, creds.signedIdentityKey.public]);
  const identity = proto.ADVSignedDeviceIdentity.encode({
    details,
    accountSignatureKey: account.public,
    accountSignature: Curve.sign(account.private, message),
  }).finish();
  const hmac = hmacSign(identity, Buffer.from(creds.advSecretKey, 'base64'));
  const node = (tag: string, attrs: any, content?: any) => ({ tag, attrs, content });
  return node('iq', { id: '1', t: String(Math.floor(Date.now() / 1000)) }, [
    node('pair-success', {}, [
      node('device-identity', {}, proto.ADVSignedDeviceIdentityHMAC.encode({ details: identity, hmac }).finish()),
      node('device', { jid, lid: '123456789012345:1@lid' }),
      node('platform', { name: 'test' }),
    ]),
  ]);
}

/** The real Baileys socket on a silent local server, and the real event handler of EVO around it. */
async function scan(options: { jid: string; saved?: any; allow?: boolean; account?: any }) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let received = 0;
  server.on('connection', (socket) => socket.on('message', () => received++));
  await new Promise((resolve) => server.once('listening', resolve));
  const creds: any = { ...initAuthCreds(), ...(options.account ? { account: options.account } : {}) };
  const client = makeWASocket({
    waWebSocketUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    auth: { creds, keys: { get: async () => ({}), set: async () => undefined } as any },
    logger: { level: 'silent', child: () => silent, ...silentCalls } as any,
  });

  const calls: string[] = [];
  const webhooks: any[] = [];
  const logs: string[] = [];
  const log = (line: any) => logs.push(String(line));
  const wa: any = Object.create(BaileysStartupService.prototype);
  wa.instance = {
    id: 'synthetic',
    name: 'synthetic',
    qrcode: { count: 1, base64: 'old' },
    ownerJid: options.saved?.ownerJid,
    authState: {
      state: { creds },
      saveCreds: () => calls.push('saveCreds'),
      removeCreds: async () => calls.push('removeCreds'),
    },
  };
  Object.defineProperty(wa, 'instanceId', { value: 'synthetic' });
  wa.logger = { info: log, warn: log, error: log, debug: log, log };
  wa.stateConnection = { state: 'connecting' };
  wa.endSession = false;
  wa.client = client;
  wa.awaitingScan = !creds.account;
  wa.savedPhone = options.saved ?? null;
  wa.phoneChangeAllowedUntil = 0;
  wa.scannedPhone = null;
  wa.configService = { get: () => ({ ENABLED: false }) };
  wa.findSettings = async () => ({});
  wa.sendDataWebhook = (event: string, data: any) => webhooks.push([event, data]);
  wa.prismaRepository = {
    session: { deleteMany: async () => calls.push('session deleted') },
    instance: { update: async ({ data }: any) => calls.push(`instance ${JSON.stringify(data)}`) },
  };
  wa.connectionUpdate = async (update: any) => calls.push(`connection ${update.connection ?? 'new login'}`);
  const handled = (name: string) => async () => calls.push(name);
  wa.messageHandle = { 'messages.upsert': handled('messages'), 'messaging-history.set': handled('history') };
  wa.contactHandle = { 'contacts.upsert': handled('contacts') };
  wa.chatHandle = { 'chats.upsert': handled('chats') };
  if (options.allow) wa.allowPhoneChange();
  wa.eventHandler(1);

  await (client as any).waitForSocketOpen();
  await tick();
  const before = received;
  calls.length = 0;
  (client.ws as any).emit('CB:iq,,pair-success', pairSuccess(creds, options.jid));
  await tick();
  const answered = received - before;
  // What would follow if the socket were still listened to.
  for (const [name, data] of [
    ['messaging-history.set', { messages: [], chats: [], contacts: [] }],
    ['contacts.upsert', [{ id: '1@s.whatsapp.net' }]],
    ['chats.upsert', [{ id: '1@s.whatsapp.net' }]],
    ['messages.upsert', { messages: [{ key: { id: 'X' } }], type: 'notify' }],
  ] as const)
    client.ev.emit(name as any, data as any);
  await tick();
  void Promise.resolve(client.end(undefined)).catch(() => undefined);
  server.close();
  for (const socket of server.clients) socket.terminate();
  return { wa, calls, webhooks, logs, answered };
}
const silentCalls = Object.fromEntries(
  ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].map((name) => [name, () => undefined]),
);
const silent: any = { level: 'silent', ...silentCalls, child: () => silent };

test('the right phone connects as before', async () => {
  const { wa, calls, webhooks, answered } = await scan({ jid: `${OURS}:12@s.whatsapp.net`, saved });
  assert.ok(answered, 'Baileys answers the phone');
  for (const name of ['saveCreds', 'connection new login', 'history', 'contacts', 'chats', 'messages'])
    assert.ok(calls.includes(name), name);
  assert.equal(wa.scannedPhone, null);
  assert.deepEqual(webhooks, []);
});

test('a wrong phone gets no answer, and nothing of it is saved or sent on', async () => {
  const { wa, calls, webhooks, logs, answered } = await scan({ jid: `${OTHER}:12@s.whatsapp.net`, saved });
  assert.equal(answered, 0, 'the pairing stays unfinished');
  assert.deepEqual(calls, ['removeCreds', 'session deleted', 'instance {"connectionStatus":"close"}']);
  assert.deepEqual(webhooks, [
    ['connection.update', { instance: 'synthetic', state: 'close', statusReason: 409, scannedPhone: 'wrong' }],
  ]);
  assert.equal(wa.instance.ownerJid, saved.ownerJid);
  assert.equal(wa.instance.wuid, undefined);
  assert.deepEqual(wa.instance.qrcode, { count: 0 });
  assert.doesNotMatch(JSON.stringify([logs, webhooks, calls]), /\d{8}/, 'no number is printed');
});

test('a wrong phone connects when an Admin allowed it, once', async () => {
  const { wa, calls, answered } = await scan({ jid: `${OTHER}:12@s.whatsapp.net`, saved, allow: true });
  assert.ok(answered);
  assert.ok(calls.includes('saveCreds') && calls.includes('history'));
  assert.equal(wa.scannedPhone, 'changed');
  wa.client = { end: () => undefined };
  assert.equal(wa.acceptsScannedPhone({ id: `${OTHER}:1@s.whatsapp.net` }), false, 'the next scan is checked again');
});

test('the permission ends after 10 minutes', () => {
  const wa: any = Object.create(BaileysStartupService.prototype);
  const real = Date.now;
  try {
    wa.allowPhoneChange();
    Date.now = () => real() + 10 * 60_000 + 1;
    Object.assign(wa, {
      savedPhone: saved,
      logger: { info() {}, warn() {}, error() {} },
      client: { end: () => undefined },
    });
    wa.forgetWrongPhone = async () => undefined;
    assert.equal(wa.acceptsScannedPhone({ id: `${OTHER}:1@s.whatsapp.net` }), false);
  } finally {
    Date.now = real;
  }
});

test('first and unverified phones connect and say so', async () => {
  assert.equal(
    (await scan({ jid: `${OURS}:1@s.whatsapp.net`, saved: { ownerJid: null, number: null } })).wa.scannedPhone,
    'first',
  );
  assert.equal((await scan({ jid: `${OURS}:1@s.whatsapp.net` })).wa.scannedPhone, 'unverified');
});

test('a session that is already paired is never checked', async () => {
  const { calls, answered } = await scan({
    jid: `${OTHER}:1@s.whatsapp.net`,
    saved,
    account: { details: Buffer.alloc(1) },
  });
  assert.ok(answered);
  assert.ok(calls.includes('saveCreds'));
});

test('the Admin switch is refused for a connected or unknown number', async () => {
  const instance: any = { connectionStatus: { state: 'open' }, allowPhoneChange: () => ({ allowedUntil: 'later' }) };
  const { InstanceController } = await import('../src/api/controllers/instance.controller');
  const controller: any = Object.create(InstanceController.prototype);
  controller.waMonitor = { waInstances: { synthetic: instance } };
  const allow = (instanceName: string) => controller.allowPhoneChange({ instanceName });
  await assert.rejects(allow('synthetic'));
  await assert.rejects(allow('nobody'));
  instance.connectionStatus.state = 'close';
  assert.deepEqual(await allow('synthetic'), { instanceName: 'synthetic', allowedUntil: 'later' });
});
