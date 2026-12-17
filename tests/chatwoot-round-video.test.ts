import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';

const serverPath = require.resolve('../src/api/server.module.ts');
require.cache[serverPath] = {
  id: serverPath,
  filename: serverPath,
  loaded: true,
  exports: new Proxy({}, { get: () => ({}) }),
  children: [],
  paths: [],
} as NodeModule;
const { ChatwootService } = require('../src/api/integrations/chatbot/chatwoot/services/chatwoot.service.ts');
const {
  cachedHistoryMediaType,
  nativeCachedMediaPayload,
  readRetainedRecoveryMedia,
} = require('../src/api/integrations/chatbot/chatwoot/utils/chatwoot-cached-media.ts');

const bytes = Buffer.from('synthetic round video');
const digest = createHash('sha256').update(bytes).digest();
const direct = '10000000001@s.whatsapp.net';
const group = '120363000000000001@g.us';

/** The shape WhatsApp sends: no text anywhere, bytes as Uint8Array. */
const roundVideo = (remoteJid: string, fromMe: boolean) => ({
  key: { id: 'SYNROUND', remoteJid, fromMe },
  pushName: 'Synthetic',
  messageTimestamp: 1765000000,
  messageType: 'ptvMessage',
  message: {
    ptvMessage: {
      url: 'https://mmg.whatsapp.net/synthetic',
      mimetype: 'video/mp4',
      seconds: 4,
      width: 400,
      height: 400,
      fileLength: { low: bytes.length, high: 0, unsigned: true },
      fileSha256: new Uint8Array(digest),
      fileEncSha256: new Uint8Array(32).fill(2),
      mediaKey: new Uint8Array(32).fill(1),
    },
    messageContextInfo: { deviceListMetadataVersion: 2 },
  } as Record<string, any>,
});

function live() {
  const service = Object.create(ChatwootService.prototype) as any;
  const sent: any[][] = [];
  const texts: any[][] = [];
  service.logger = { info() {}, warn() {}, error() {}, verbose() {} };
  service.durableInboundBodies = new WeakSet();
  service.inboundMediaFallbacks = new WeakMap();
  service.mediaPrefetch = new Map();
  service.waMonitor = {
    waInstances: {
      synthetic: {
        getBase64FromMediaMessage: async () => ({ base64: bytes.toString('base64'), mimetype: 'video/mp4' }),
      },
    },
  };
  service.prismaRepository = { message: { findFirst: async () => null }, chatwootOutboundOperation: { findMany: async () => [] } };
  service.clientCw = async () => ({ client: {}, provider: { ignoreJids: [] } });
  service.createConversation = async () => 123;
  service.sendData = async (...args: any[]) => (sent.push(args), { id: 456 });
  service.createMessage = async (...args: any[]) => (texts.push(args), { id: 457 });
  const deliver = (body: any) =>
    service.processWhatsappEvent(
      'messages.upsert',
      { instanceName: 'synthetic', instanceId: 'synthetic-instance' },
      body,
    );
  return { service, sent, texts, deliver };
}

for (const [where, jid] of [
  ['one person', direct],
  ['a group', group],
])
  for (const fromMe of [false, true])
    test(`a round video ${fromMe ? 'from our phone' : 'from a client'} to ${where} reaches Chatwoot as an MP4`, async () => {
      const { service, sent, texts, deliver } = live();
      const body = roundVideo(jid, fromMe);
      service.durableInboundBodies.add(body); // proves the bytes against the message's own digest too
      assert.deepEqual(await deliver(body), { id: 456 });
      assert.equal(texts.length, 0);
      assert.equal(sent.length, 1);
      const [conversation, stream, name, direction, content, , , sourceId] = sent[0];
      assert.equal(conversation, 123);
      assert.match(name, /\.mp4$/);
      assert.equal(direction, fromMe ? 'outgoing' : 'incoming');
      assert.ok(!content);
      assert.equal(sourceId, 'WAID:SYNROUND');
      assert.equal(sent[0].at(-1), 'video/mp4');
      const chunks: Buffer[] = [];
      for await (const chunk of stream as Readable) chunks.push(Buffer.from(chunk));
      assert.ok(Buffer.concat(chunks).equals(bytes));
    });

test('a round video is kept in the ledger, so a failed delivery is tried again', () => {
  const { service } = live();
  for (const jid of [direct, group]) assert.equal(service.isDurableInboundBody(roundVideo(jid, false)), true);
  const withSenderKey = roundVideo(group, false);
  withSenderKey.message.senderKeyDistributionMessage = {
    groupId: group,
    axolotlSenderKeyDistributionMessage: Buffer.from('synthetic').toString('base64'),
  };
  assert.equal(service.isDurableInboundBody(withSenderKey), true);
  const empty = roundVideo(direct, false);
  empty.message.ptvMessage = {};
  assert.equal(service.isDurableInboundBody(empty), false);
});

test('a reply that quotes a round video stays a text', async () => {
  const { sent, texts, deliver } = live();
  await deliver({
    key: { id: 'SYNREPLY', remoteJid: direct, fromMe: false },
    pushName: 'Synthetic',
    messageType: 'extendedTextMessage',
    message: {
      extendedTextMessage: {
        text: 'synthetic reply',
        contextInfo: { stanzaId: 'SYNROUND', quotedMessage: roundVideo(direct, false).message },
      },
    },
  });
  assert.equal(sent.length, 0);
  assert.equal(texts[0][2], 'synthetic reply');
});

test('history recovery reads a round video with the keys of a video and the digest of the message', async () => {
  const body: any = roundVideo(direct, false);
  for (const field of ['fileSha256', 'fileEncSha256', 'mediaKey'])
    body.message.ptvMessage[field] = Buffer.from(body.message.ptvMessage[field]).toString('base64');
  const record = { ...body, id: 'native', instanceId: 'synthetic' };
  assert.equal(cachedHistoryMediaType(record), 'video');
  assert.deepEqual(nativeCachedMediaPayload(record), { size: bytes.length, digest });
  const download = async (_source: any, kind: string) => {
    assert.equal(kind, 'video');
    return Readable.from(bytes) as any;
  };
  assert.ok((await readRetainedRecoveryMedia(record, download)).equals(bytes));
  await assert.rejects(readRetainedRecoveryMedia(record, async () => Readable.from('other') as any), /bytes_mismatch/);
});
