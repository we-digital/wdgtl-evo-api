import assert from 'node:assert/strict';
import test, { after } from 'node:test';

import { PrismaClient } from '@prisma/client';
import EventEmitter2 from 'eventemitter2';

// A receipt from another device of our own number can come without a chat address:
// Baileys then emits `{ id, fromMe: true }`. Runs the real messages.update handler.
// With MESSAGE_UPDATE_TEST_DATABASE_URI (an empty, migrated, throwaway PostgreSQL)
// every test runs a second time against the real Prisma client.

const ALICE = '10000000001@s.whatsapp.net';
const BOB = '10000000002@s.whatsapp.net';
const CAROL = '10000000003@s.whatsapp.net';
const DELIVERY_ACK = 3;
const databaseUri = process.env.MESSAGE_UPDATE_TEST_DATABASE_URI;

process.env.DATABASE_PROVIDER ??= 'postgresql';
process.env.DATABASE_CONNECTION_URI ??= 'postgresql://x:x@127.0.0.1:1/x';

const prismaError = (name: string, code?: string) => Object.assign(new Error('synthetic'), { name, code });

/** The four calls the handler makes, with Prisma's own rules for a missing value. */
function memoryDatabase() {
  const messages: any[] = [];
  const chats: any[] = [];
  const updates: any[] = [];
  return {
    messages,
    chats,
    updates,
    $queryRaw: async (_sql: TemplateStringsArray, instanceId: string, id: string) =>
      messages.filter((row) => row.instanceId === instanceId && row.key.id === id).slice(0, 5),
    messageUpdate: {
      create: async ({ data }: any) => insert([data]),
      createMany: async ({ data }: any) => insert(data),
    },
    chat: {
      // An undefined filter value is no filter at all.
      findFirst: async ({ where }: any) =>
        chats.find((row) =>
          Object.entries(where).every(([field, value]) => value === undefined || row[field] === value),
        ) ?? null,
      update: async ({ where, data }: any) =>
        Object.assign(
          chats.find((row) => row.id === where.id),
          data,
        ),
    },
  };

  // One statement: every row or none.
  async function insert(rows: any[]) {
    for (const row of rows) {
      if ([row.keyId, row.remoteJid, row.fromMe, row.status, row.messageId, row.instanceId].includes(undefined))
        throw prismaError('PrismaClientValidationError');
      if (!messages.some((message) => message.id === row.messageId))
        throw prismaError('PrismaClientKnownRequestError', 'P2003');
    }
    updates.push(...rows);
    return { count: rows.length };
  }
}

let real: PrismaClient | undefined;
after(() => real?.$disconnect());

async function harness(kind: 'memory' | 'postgres') {
  const { BaileysStartupService } = await import('../src/api/integrations/channel/whatsapp/whatsapp.baileys.service');
  const memory = memoryDatabase();
  const instanceId = `synthetic-${Math.random().toString(36).slice(2)}`;
  if (kind === 'postgres') {
    real ??= new PrismaClient({ datasources: { db: { url: databaseUri } }, log: [] });
    await real.instance.create({ data: { id: instanceId, name: instanceId } });
  }
  const prisma: any = kind === 'postgres' ? real : memory;

  const cached = new Map<string, any>();
  const cache: any = {
    get: async (key: string) => cached.get(key),
    set: async (key: string, value: any) => void cached.set(key, value),
    delete: async (key: string) => void cached.delete(key),
  };
  const settings: any = {
    CHATWOOT: { ENABLED: false },
    DATABASE: { SAVE_DATA: { NEW_MESSAGE: true, HISTORIC: true, MESSAGE_UPDATE: true, CHATS: true } },
    LOG: { LEVEL: [], COLOR: false, BAILEYS: 'error' },
  };
  const config: any = { get: (name: string) => settings[name] ?? {} };
  // The handler gets a view of the client, so that a test can replace one call.
  const database: any = {
    $queryRaw: prisma.$queryRaw.bind(prisma),
    messageUpdate: {
      create: (args: any) => prisma.messageUpdate.create(args),
      createMany: (args: any) => prisma.messageUpdate.createMany(args),
    },
    chat: { findFirst: (args: any) => prisma.chat.findFirst(args), update: (args: any) => prisma.chat.update(args) },
  };
  const wa: any = new BaileysStartupService(config, new EventEmitter2(), database, cache, cache, cache, {} as any);
  wa.instance.id = instanceId;
  wa.instance.name = 'synthetic';
  const warnings: string[] = [];
  const webhooks: { event: string; data: any }[] = [];
  const quiet = () => undefined;
  Object.defineProperty(wa, 'logger', {
    value: {
      log: quiet,
      info: quiet,
      error: quiet,
      verbose: quiet,
      debug: quiet,
      warn: (text: string) => warnings.push(text),
    },
  });
  wa.sendDataWebhook = (event: string, data: any) => webhooks.push(structuredClone({ event, data }));

  const row = (id: string) => `${instanceId}-${id}`;
  return {
    wa,
    database,
    warnings,
    webhooks,
    cached,
    row,
    instanceId,
    async message(id: string, remoteJid: string, options: { fromMe?: boolean; row?: string } = {}) {
      const data: any = {
        id: row(options.row ?? id),
        instanceId,
        key: { id, remoteJid, fromMe: options.fromMe ?? true },
        messageType: 'conversation',
        message: { conversation: 'SECRET TEXT' },
        source: 'web',
        messageTimestamp: 1,
        status: 'SERVER_ACK',
      };
      if (kind === 'postgres') await real!.message.create({ data });
      else memory.messages.push(data);
    },
    async chat(remoteJid: string, unreadMessages: number) {
      const data = { id: row(`chat-${remoteJid}`), instanceId, remoteJid, unreadMessages };
      if (kind === 'postgres') await real!.chat.create({ data });
      else memory.chats.push(data);
    },
    async unread(remoteJid: string): Promise<number> {
      const where = { instanceId, remoteJid };
      const chat: any = await prisma.chat.findFirst({ where });
      return chat.unreadMessages;
    },
    async history(): Promise<any[]> {
      const rows =
        kind === 'postgres' ? await real!.messageUpdate.findMany({ where: { instanceId } }) : [...memory.updates];
      return rows
        .map(({ keyId, remoteJid, fromMe, messageId }: any) => ({ keyId, remoteJid, fromMe, messageId }))
        .sort((a, b) => a.keyId.localeCompare(b.keyId));
    },
    events: () => warnings.filter((text) => text.startsWith('{')).map((text) => JSON.parse(text)),
    emit: (updates: any[]) => wa.messageHandle['messages.update'](updates, {}),
    receipts: (keys: any[], update: any = { status: DELIVERY_ACK, messageTimestamp: 2 }) =>
      wa.messageHandle['messages.update'](
        keys.map((key) => ({ key, update })),
        {},
      ),
  };
}

for (const kind of ['memory', 'postgres'] as const) {
  const check = (name: string, run: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>) =>
    test(`${kind}: ${name}`, { skip: kind === 'postgres' && !databaseUri }, async () => run(await harness(kind)));

  check('a receipt without a chat address is saved with the chat of its message', async (h) => {
    await h.message('A', ALICE);
    await h.receipts([{ id: 'A', fromMe: true }]);
    assert.deepEqual(await h.history(), [{ keyId: 'A', remoteJid: ALICE, fromMe: true, messageId: h.row('A') }]);
    assert.deepEqual(h.warnings, []);
  });

  check('without an address the direction is the message’s too: Baileys calls every such receipt ours', async (h) => {
    await h.message('A', ALICE, { fromMe: false });
    await h.receipts([{ id: 'A', fromMe: true }]);
    assert.deepEqual(await h.history(), [{ keyId: 'A', remoteJid: ALICE, fromMe: false, messageId: h.row('A') }]);
  });

  check('a batch with a receipt without an address keeps every row', async (h) => {
    await h.message('A', ALICE);
    await h.message('B', BOB);
    await h.message('C', CAROL);
    await h.receipts([
      { id: 'A', fromMe: true, remoteJid: ALICE },
      { id: 'B', fromMe: true },
      { id: 'C', fromMe: true, remoteJid: CAROL },
    ]);
    assert.deepEqual(
      (await h.history()).map((row) => [row.keyId, row.remoteJid]),
      [
        ['A', ALICE],
        ['B', BOB],
        ['C', CAROL],
      ],
    );
  });

  check('only the chat of the message has its unread counter reset', async (h) => {
    await h.message('B', BOB);
    await h.chat(ALICE, 5); // the first chat of the number: what a lookup without an address finds
    await h.chat(BOB, 2);
    await h.receipts([{ id: 'B', fromMe: true }]);
    assert.equal(await h.unread(ALICE), 5);
    assert.equal(await h.unread(BOB), 0);
  });

  check('an address given by the receipt is kept as it is', async (h) => {
    await h.message('A', ALICE);
    await h.chat(ALICE, 5);
    await h.chat('20000000000001@lid', 2);
    await h.receipts([{ id: 'A', fromMe: true, remoteJid: '20000000000001@lid' }]);
    assert.equal((await h.history())[0].remoteJid, '20000000000001@lid');
    assert.equal(await h.unread(ALICE), 5);
    assert.equal(await h.unread('20000000000001@lid'), 0);
  });

  check('one id stored in two chats and no address: nothing is guessed, the others are saved', async (h) => {
    await h.message('TWICE', ALICE, { row: 'twice-1' });
    await h.message('TWICE', BOB, { row: 'twice-2' });
    await h.message('C', CAROL);
    await h.chat(ALICE, 5);
    await h.chat(BOB, 2);
    await h.receipts([
      { id: 'TWICE', fromMe: true },
      { id: 'C', fromMe: true, remoteJid: CAROL },
    ]);
    assert.deepEqual(
      (await h.history()).map((row) => row.keyId),
      ['C'],
    );
    assert.equal(await h.unread(ALICE), 5);
    assert.equal(await h.unread(BOB), 2);
    assert.deepEqual(h.events(), [
      { event: 'message_update_without_chat', instanceId: h.instanceId, providerMessageId: 'TWICE' },
    ]);
  });

  check('a status post is still left out when its receipt has no address', async (h) => {
    await h.message('STORY', 'status@broadcast');
    await h.chat('status@broadcast', 3);
    await h.receipts([{ id: 'STORY', fromMe: true }]);
    assert.deepEqual(await h.history(), []);
    assert.equal(await h.unread('status@broadcast'), 3);
  });

  check('a row the database refuses does not lose the others, and is logged with ids only', async (h) => {
    await h.message('A', ALICE);
    await h.message('B', BOB);
    await h.message('C', CAROL);
    const { createMany } = h.database.messageUpdate;
    // The message of B is gone by the time of the write.
    h.database.messageUpdate.createMany = ({ data }: any) =>
      createMany({ data: data.map((row: any) => (row.keyId === 'B' ? { ...row, messageId: 'gone' } : row)) });
    await h.receipts([
      { id: 'A', fromMe: true, remoteJid: ALICE },
      { id: 'B', fromMe: true, remoteJid: BOB },
      { id: 'C', fromMe: true, remoteJid: CAROL },
    ]);
    assert.deepEqual(
      (await h.history()).map((row) => row.keyId),
      ['A', 'C'],
    );
    assert.deepEqual(h.events(), [
      {
        event: 'message_update_row_failed',
        instanceId: h.instanceId,
        providerMessageId: 'B',
        messageId: h.row('B'),
        errorClass: 'PrismaClientKnownRequestError',
        errorCode: 'P2003',
      },
    ]);
    assert(!/SECRET|1000000000\d/.test(h.warnings.join()));
  });

  check('a deleted message without an address does not stop the rest of its batch', async (h) => {
    await h.message('A', ALICE);
    await h.message('B', BOB);
    await h.emit([
      { key: { id: 'A', fromMe: true }, update: { message: null } },
      { key: { id: 'B', fromMe: true, remoteJid: BOB }, update: { status: DELIVERY_ACK, messageTimestamp: 2 } },
    ]);
    assert.deepEqual(
      (await h.history()).map((row) => [row.keyId, row.remoteJid]),
      [
        ['A', ALICE],
        ['B', BOB],
      ],
    );
  });

  check('a deleted message is in the history even when a later update of the event fails', async (h) => {
    await h.message('A', ALICE);
    h.wa.applyNativeWhatsappEdit = async () => {
      throw new Error('synthetic');
    };
    await assert.rejects(
      h.emit([
        { key: { id: 'A', fromMe: true, remoteJid: ALICE }, update: { message: null } },
        { key: { id: 'B', fromMe: true, remoteJid: BOB }, update: { message: { editedMessage: {} } } },
      ]),
    );
    assert.deepEqual(
      (await h.history()).map((row) => row.keyId),
      ['A'],
    );
  });

  check('the webhook keeps the key of the receipt', async (h) => {
    await h.message('A', ALICE);
    await h.receipts([{ id: 'A', fromMe: true }]);
    const { data } = h.webhooks.find(({ event }) => event === 'messages.update')!;
    assert.equal(data.keyId, 'A');
    assert.equal(data.remoteJid, undefined);
  });
}

test('a database that does not answer is asked once, not once per row', async () => {
  const h = await harness('memory');
  await h.message('A', ALICE);
  await h.message('B', BOB);
  let calls = 0;
  h.database.messageUpdate.createMany = async () => {
    calls += 1;
    throw prismaError('PrismaClientKnownRequestError', 'P2024');
  };
  await h.receipts([
    { id: 'A', fromMe: true, remoteJid: ALICE },
    { id: 'B', fromMe: true, remoteJid: BOB },
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(h.events(), [
    {
      event: 'message_update_batch_failed',
      instanceId: h.instanceId,
      rows: 2,
      errorClass: 'PrismaClientKnownRequestError',
    },
  ]);
});
