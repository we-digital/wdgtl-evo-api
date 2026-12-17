import assert from 'node:assert/strict';
import test from 'node:test';

import { generateWAMessage, proto } from 'baileys';
import EventEmitter2 from 'eventemitter2';

// What WhatsApp gets for a reply with a quote: the real sendMessage of the service and
// the real message builder of Baileys. Only the socket and the LID mapping are fakes.
process.env.DATABASE_PROVIDER ??= 'postgresql';
process.env.DATABASE_CONNECTION_URI ??= 'postgresql://x:x@127.0.0.1:1/x';

const US = '10000000009@s.whatsapp.net';
const PHONE = '10000000001@s.whatsapp.net';
const LID = '20000000000001@lid';
const OTHER = '10000000002@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';
const TEXT = { conversation: 'quoted text' };
const PICTURE = {
  imageMessage: { url: 'https://example.invalid/x', mimetype: 'image/jpeg', caption: 'quoted caption' },
};

const build = (chat: string, content: any, options: any) =>
  generateWAMessage(chat, content, {
    ...options,
    userJid: US,
    messageId: 'SYNTHETIC',
    upload: async () => {
      throw new Error('no upload in this test');
    },
  } as any);

async function reply(chat: string, quoted: any, mapping: Record<string, string> = {}) {
  const { BaileysStartupService } = await import('../src/api/integrations/channel/whatsapp/whatsapp.baileys.service');
  const settings: any = { LOG: { LEVEL: [], COLOR: false, BAILEYS: 'error' } };
  const wa: any = new BaileysStartupService(
    { get: (name: string) => settings[name] ?? {} } as any,
    new EventEmitter2(),
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  wa.groupTransportOptions = async () => ({});
  const sent: any[] = [];
  wa.client = {
    signalRepository: { lidMapping: { getPNForLID: async (lid: string) => mapping[lid] ?? null } },
    sendMessage: async (...args: any[]) => sent.push(args),
  };
  const before = structuredClone(quoted);
  await wa.sendMessage(chat, { conversation: 'reply' }, { quoted });
  assert.deepEqual(quoted, before, 'the stored row is not changed');
  const [to, content, options] = sent[0];
  const context = async (with_: any) => {
    const { message } = await build(to, content, { ...options, quoted: with_ });
    return proto.ContextInfo.toObject(proto.ContextInfo.fromObject(message!.extendedTextMessage!.contextInfo as any));
  };
  return { old: await context(structuredClone(quoted)), now: await context(options.quoted) };
}
const row = (remoteJid: string, message: any = TEXT, key: any = {}) => ({
  key: { id: 'QUOTED', remoteJid, fromMe: false, ...key },
  message,
});

for (const [name, content] of [
  ['text', TEXT],
  ['picture', PICTURE],
] as const) {
  test(`quote of a ${name} stored under the LID, reply to the phone number: only the mark of another chat goes`, async () => {
    const { old, now } = await reply(PHONE, row(LID, content, { remoteJidAlt: PHONE }));
    assert.equal(old.remoteJid, LID);
    assert.equal(now.remoteJid, undefined);
    const { remoteJid, ...rest } = old;
    assert.deepEqual(now, rest); // same quoted message, same id, same author
    assert.equal(now.participant, LID);
    assert.equal(now.stanzaId, 'QUOTED');
  });
}

test('the LID-phone mapping is enough when the row names no second address, also with a device part', async () => {
  const { now } = await reply(PHONE, row(LID), { [LID]: PHONE.replace('@', ':0@') });
  assert.equal(now.remoteJid, undefined);
});

test('reply to the LID, quote stored under the phone number', async () => {
  const { old, now } = await reply(LID, row(PHONE), { [LID]: PHONE });
  assert.equal(old.remoteJid, PHONE);
  assert.equal(now.remoteJid, undefined);
  assert.equal(now.participant, PHONE);
});

test('quote of our own message keeps us as the author', async () => {
  const { old, now } = await reply(PHONE, row(LID, TEXT, { fromMe: true, remoteJidAlt: PHONE }));
  assert.equal(old.remoteJid, LID);
  assert.equal(now.remoteJid, undefined);
  assert.equal(now.participant, US);
});

test('a quote from another client, an unknown LID or a group keeps its mark', async () => {
  assert.equal((await reply(PHONE, row(OTHER))).now.remoteJid, OTHER);
  assert.equal((await reply(PHONE, row(LID))).now.remoteJid, LID);
  assert.equal((await reply(PHONE, row(LID), { [LID]: OTHER })).now.remoteJid, LID);
  const group = await reply(PHONE, row(GROUP, TEXT, { participant: PHONE }));
  assert.equal(group.now.remoteJid, GROUP);
  assert.deepEqual(group.now, group.old);
});

test('a reply in a group and a reply in the same chat stay exactly as they were', async () => {
  for (const [chat, quoted] of [
    [GROUP, row(GROUP, TEXT, { participant: LID })],
    [PHONE, row(PHONE)],
  ] as const) {
    const { old, now } = await reply(chat, quoted);
    assert.deepEqual(now, old);
    assert.equal(now.remoteJid, undefined);
  }
});
