import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { BufferJSON } from 'baileys';

import {
  MESSAGE_SECRET_SWEEP_LIMITS,
  messageSecretRetentionDays,
  MessageSecretSweeper,
  messageSecretSweeper,
  messageSecretVerdict,
  sweepMessageSecrets,
} from '../src/utils/auth-state-message-secret-sweep';

const DAY_S = 24 * 60 * 60;
const NOW_MS = Date.parse('2026-12-28T12:00:00Z');
const NOW_S = NOW_MS / 1000;
const now = () => NOW_MS;
const noSleep = async () => undefined;
const secret = (fill: number) => Buffer.alloc(32, fill);
const record = (ageDays: number | null, extra: Record<string, unknown> = {}) => ({
  secret: secret(7),
  ...(ageDays === null ? {} : { timestampS: NOW_S - ageDays * DAY_S }),
  ...extra,
});

/**
 * The hashes as RedisCache keeps them: every value is JSON of what it was given, fields keep their
 * place while a scan runs (a deleted field leaves a gap), and a scan page covers `count` places.
 */
class FakeRedisHashes {
  readonly hashes = new Map<string, { slots: (string | null)[]; values: Map<string, string> }>();
  scanCalls: { cursor: number; prefix: string; count: number }[] = [];
  deleteCalls: string[][] = [];
  ignorePrefix = false;
  failDeletes = false;
  active = 0;
  maxActive = 0;

  private hash(key: string) {
    let hash = this.hashes.get(key);
    if (!hash) this.hashes.set(key, (hash = { slots: [], values: new Map() }));
    return hash;
  }
  fields(key: string) {
    return [...this.hash(key).values.keys()].sort();
  }
  async hSet(key: string, field: string, value: any) {
    const hash = this.hash(key);
    if (!hash.values.has(field)) hash.slots.push(field);
    hash.values.set(field, JSON.stringify(value, BufferJSON.replacer));
  }
  async hGet(key: string, field: string) {
    const data = this.hash(key).values.get(field);
    return data ? JSON.parse(data, BufferJSON.reviver) : null;
  }
  async hDelete(key: string, field: string) {
    return this.hDeleteFields(key, [field]);
  }
  async hFields(key: string, prefix: string) {
    return this.fields(key).filter((field) => field.startsWith(prefix));
  }
  async hScan(key: string, cursor: number, prefix: string, count: number) {
    this.scanCalls.push({ cursor, prefix, count });
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    await new Promise((resolve) => setImmediate(resolve));
    this.active -= 1;
    const hash = this.hash(key);
    const end = Math.min(cursor + count, hash.slots.length);
    const entries: [string, string][] = [];
    for (const field of hash.slots.slice(cursor, end)) {
      if (field === null || !hash.values.has(field)) continue;
      if (this.ignorePrefix || field.startsWith(prefix)) entries.push([field, hash.values.get(field)]);
    }
    return { cursor: end >= hash.slots.length ? 0 : end, entries };
  }
  async hDeleteFields(key: string, fields: string[]) {
    if (this.failDeletes) throw new Error('redis down');
    this.deleteCalls.push(fields);
    const hash = this.hash(key);
    let deleted = 0;
    for (const field of fields) {
      if (!hash.values.delete(field)) continue;
      hash.slots[hash.slots.indexOf(field)] = null;
      deleted += 1;
    }
    return deleted;
  }
  async delete(key: string) {
    return this.hashes.delete(key) ? 1 : 0;
  }
}

/** A value as CacheService over RedisCache stores it: JSON of JSON. */
const stored = (value: unknown) => JSON.stringify(JSON.stringify(value, BufferJSON.replacer));
const put = (hashes: FakeRedisHashes, key: string, field: string, value: unknown) =>
  hashes.hSet(key, field, JSON.stringify(value, BufferJSON.replacer));

const logger = () => {
  const lines: string[] = [];
  return { lines, info: (l: string) => lines.push(l), warn: (l: string) => lines.push(l) };
};

const OTHER_TYPES = {
  creds: { me: { id: '1@s.whatsapp.net' } },
  'session-628111.0': { _sessions: {}, timestampS: 1 },
  'sender-key-120363@g.us::628111::0': { timestampS: 1 },
  'sender-key-memory-120363@g.us': { '628111@s.whatsapp.net': true, timestampS: 1 },
  'pre-key-17': { private: secret(1), public: secret(2), timestampS: 1 },
  'app-state-sync-key-AAAA': { keyData: secret(3), timestampS: 1 },
  'app-state-sync-version-regular': { version: 4, timestampS: 1 },
  'lid-mapping-628111': '99@lid',
  'device-list-628111': ['0', '3'],
  'tctoken-628111@s.whatsapp.net': { token: secret(4), timestampS: 1 },
  'identity-key-628111.0': secret(5),
  // not a key type of Baileys, but close enough to be worth the check
  'message-secrets-1@s.whatsapp.net_A': record(400),
  'message-secret': record(400),
};

test('retention days default to 30, accept 0 (off) and ignore junk', () => {
  assert.equal(messageSecretRetentionDays(undefined), 30);
  assert.equal(messageSecretRetentionDays(''), 30);
  assert.equal(messageSecretRetentionDays('60'), 60);
  assert.equal(messageSecretRetentionDays('0'), 0);
  assert.equal(messageSecretRetentionDays('-1'), 30);
  assert.equal(messageSecretRetentionDays('1.5'), 30);
  assert.equal(messageSecretRetentionDays('soon'), 30);
});

test('a record is judged by its send time; expired ones go, undated and unreadable ones stay', () => {
  const cutoff = NOW_S - 30 * DAY_S;
  assert.equal(messageSecretVerdict(stored(record(31)), NOW_S, cutoff), 'delete');
  assert.equal(messageSecretVerdict(stored(record(29)), NOW_S, cutoff), 'keep');
  assert.equal(messageSecretVerdict(stored(record(0)), NOW_S, cutoff), 'keep');
  // a clock ahead of ours is not old
  assert.equal(messageSecretVerdict(stored(record(-2)), NOW_S, cutoff), 'keep');
  // once JSON (LocalCache, or a store that already parsed it) and a plain object read the same
  assert.equal(messageSecretVerdict(JSON.stringify(record(31), BufferJSON.replacer), NOW_S, cutoff), 'delete');
  assert.equal(messageSecretVerdict(record(31), NOW_S, cutoff), 'delete');
  // Baileys no longer answers from a record whose message expired on WhatsApp
  assert.equal(messageSecretVerdict(stored(record(1, { expiresAtS: NOW_S - 1 })), NOW_S, cutoff), 'delete');
  assert.equal(messageSecretVerdict(stored(record(1, { expiresAtS: NOW_S + 60 })), NOW_S, cutoff), 'keep');
  assert.equal(messageSecretVerdict(stored(record(null)), NOW_S, cutoff), 'undated');
  assert.equal(messageSecretVerdict(stored(record(null, { timestampS: 0 })), NOW_S, cutoff), 'undated');
  assert.equal(messageSecretVerdict(stored(record(null, { timestampS: 'x' })), NOW_S, cutoff), 'undated');
  assert.equal(messageSecretVerdict('{not json', NOW_S, cutoff), 'unreadable');
  assert.equal(messageSecretVerdict(stored('just a string'), NOW_S, cutoff), 'unreadable');
  assert.equal(messageSecretVerdict(stored([1, 2]), NOW_S, cutoff), 'unreadable');
  assert.equal(messageSecretVerdict(null, NOW_S, cutoff), 'unreadable');
});

test('old secrets go, fresh ones stay, and no other key type is touched', async () => {
  for (const ignorePrefix of [false, true]) {
    const hashes = new FakeRedisHashes();
    // even a store that answers with every field of the hash must not lose another type
    hashes.ignorePrefix = ignorePrefix;
    for (const [field, value] of Object.entries(OTHER_TYPES)) await put(hashes, 'inst', field, value);
    await put(hashes, 'inst', 'message-secret-1@s.whatsapp.net_1@s.whatsapp.net_OLD', record(31));
    await put(hashes, 'inst', 'message-secret-120363@g.us_2@lid_OLDER', record(400));
    await put(hashes, 'inst', 'message-secret-1@s.whatsapp.net_1@s.whatsapp.net_FRESH', record(29));
    await put(hashes, 'inst', 'message-secret-1@s.whatsapp.net_9@s.whatsapp.net_NOW', record(0));
    await put(hashes, 'inst', 'message-secret-status@broadcast_1@s.whatsapp.net_GONE', record(2, { expiresAtS: NOW_S - DAY_S }));
    await put(hashes, 'inst', 'message-secret-1@s.whatsapp.net_1@s.whatsapp.net_UNDATED', record(null));
    await hashes.hSet('inst', 'message-secret-1@s.whatsapp.net_1@s.whatsapp.net_BROKEN', '{oops');
    await put(hashes, 'other', 'message-secret-1@s.whatsapp.net_1@s.whatsapp.net_OLD', record(400));

    const result = await sweepMessageSecrets(hashes, 'inst', 30, 0, MESSAGE_SECRET_SWEEP_LIMITS, now, noSleep);

    assert.deepEqual(result, { seen: 7, deleted: 3, kept: 4, undated: 1, unreadable: 1, cursor: 0 });
    assert.deepEqual(
      hashes.fields('inst'),
      [
        ...Object.keys(OTHER_TYPES),
        'message-secret-1@s.whatsapp.net_1@s.whatsapp.net_FRESH',
        'message-secret-1@s.whatsapp.net_9@s.whatsapp.net_NOW',
        'message-secret-1@s.whatsapp.net_1@s.whatsapp.net_UNDATED',
        'message-secret-1@s.whatsapp.net_1@s.whatsapp.net_BROKEN',
      ].sort(),
    );
    // another instance's hash is not this sweep's business
    assert.deepEqual(hashes.fields('other'), ['message-secret-1@s.whatsapp.net_1@s.whatsapp.net_OLD']);
    assert.ok(hashes.scanCalls.every((call) => call.prefix === 'message-secret-' && call.count === 200));
    assert.ok(hashes.deleteCalls.flat().every((field) => field.startsWith('message-secret-')));
  }
});

test('0 days keeps everything and does not read the hash', async () => {
  const hashes = new FakeRedisHashes();
  await put(hashes, 'inst', 'message-secret-a_b_OLD', record(4000));
  const result = await sweepMessageSecrets(hashes, 'inst', 0, 0, MESSAGE_SECRET_SWEEP_LIMITS, now, noSleep);
  assert.equal(result.deleted, 0);
  assert.equal(hashes.scanCalls.length, 0);
  assert.deepEqual(hashes.fields('inst'), ['message-secret-a_b_OLD']);
});

test('a run is bounded: small pages and batches, a pause between pages, a stop at the delete limit, then it goes on', async () => {
  const hashes = new FakeRedisHashes();
  for (let i = 0; i < 1000; i += 1) {
    await put(hashes, 'inst', `message-secret-a_b_OLD${i}`, record(40));
    if (i % 10 === 0) await put(hashes, 'inst', `message-secret-a_b_FRESH${i}`, record(1));
    if (i % 10 === 5) await put(hashes, 'inst', `session-${i}.0`, { timestampS: 1 });
  }
  const limits = { scanCount: 50, deleteBatch: 20, maxDeletes: 100, maxMs: 60_000, pauseMs: 20 };
  const sleeps: number[] = [];
  const sleep = async (ms: number) => void sleeps.push(ms);

  const first = await sweepMessageSecrets(hashes, 'inst', 30, 0, limits, now, sleep);
  // the limit is checked after each page, so a run can pass it by less than one page
  assert.ok(first.deleted >= 100 && first.deleted < 150, `deleted ${first.deleted}`);
  assert.notEqual(first.cursor, 0);
  assert.ok(hashes.scanCalls.length <= 3);
  assert.ok(hashes.deleteCalls.every((fields) => fields.length <= 20));
  assert.deepEqual([...new Set(sleeps)], [20]);
  assert.equal(sleeps.length, hashes.scanCalls.length - 1);

  let cursor = first.cursor;
  let deleted = first.deleted;
  let runs = 1;
  while (cursor !== 0) {
    const next = await sweepMessageSecrets(hashes, 'inst', 30, cursor, limits, now, sleep);
    assert.ok(next.deleted < 150);
    cursor = next.cursor;
    deleted += next.deleted;
    runs += 1;
    assert.ok(runs < 20);
  }
  assert.equal(deleted, 1000);
  assert.equal(hashes.fields('inst').filter((field) => field.includes('OLD')).length, 0);
  assert.equal(hashes.fields('inst').filter((field) => field.includes('FRESH')).length, 100);
  assert.equal(hashes.fields('inst').filter((field) => field.startsWith('session-')).length, 100);
});

test('a run stops when its time is up', async () => {
  const hashes = new FakeRedisHashes();
  for (let i = 0; i < 500; i += 1) await put(hashes, 'inst', `message-secret-a_b_FRESH${i}`, record(1));
  let clock = NOW_MS;
  const ticking = () => (clock += 10_000);
  const limits = { ...MESSAGE_SECRET_SWEEP_LIMITS, scanCount: 50, maxMs: 25_000 };
  const result = await sweepMessageSecrets(hashes, 'inst', 30, 0, limits, ticking, noSleep);
  assert.equal(hashes.scanCalls.length, 3);
  assert.equal(result.cursor, 150);
  assert.equal(result.deleted, 0);
});

test('a failed delete is thrown and the same page is met again', async () => {
  const hashes = new FakeRedisHashes();
  for (let i = 0; i < 10; i += 1) await put(hashes, 'inst', `message-secret-a_b_OLD${i}`, record(40));
  hashes.failDeletes = true;
  await assert.rejects(sweepMessageSecrets(hashes, 'inst', 30, 0, MESSAGE_SECRET_SWEEP_LIMITS, now, noSleep), /redis down/);
  assert.equal(hashes.fields('inst').length, 10);

  const log = logger();
  const sweeper = new MessageSecretSweeper(() => 30, { firstDelayMs: () => 60_000, intervalMs: 60_000 }, undefined, now, noSleep);
  assert.equal(await sweeper.runOnce('inst', hashes, log), null);
  assert.match(log.lines[0], /"event":"message_secret_sweep_failed","instance":"inst"/);
  hashes.failDeletes = false;
  assert.equal((await sweeper.runOnce('inst', hashes, log)).deleted, 10);
});

test('the sweeper logs one line per run, keeps its place between runs and sweeps one hash at a time', async () => {
  const hashes = new FakeRedisHashes();
  for (const key of ['inst-a', 'inst-b']) {
    for (let i = 0; i < 300; i += 1) await put(hashes, key, `message-secret-a_b_OLD${i}`, record(40));
    await put(hashes, key, 'message-secret-a_b_FRESH', record(1));
  }
  const limits = { scanCount: 50, deleteBatch: 50, maxDeletes: 100, maxMs: 60_000, pauseMs: 0 };
  const sweeper = new MessageSecretSweeper(() => 30, { firstDelayMs: () => 3_600_000, intervalMs: 3_600_000 }, limits, now, noSleep);
  const log = logger();
  sweeper.schedule('inst-a', hashes, log);
  sweeper.schedule('inst-a', hashes, log);
  sweeper.schedule('inst-b', hashes, log);
  assert.ok(sweeper.isScheduled('inst-a') && sweeper.isScheduled('inst-b'));

  const [a, b] = await Promise.all([sweeper.runOnce('inst-a', hashes, log), sweeper.runOnce('inst-b', hashes, log)]);
  assert.equal(hashes.maxActive, 1);
  assert.equal(a.deleted, 100);
  assert.equal(b.deleted, 100);
  assert.equal(log.lines.length, 2);
  assert.deepEqual(JSON.parse(log.lines[0]), {
    event: 'message_secret_sweep', instance: 'inst-a', seen: 100, deleted: 100, kept: 0, undated: 0, unreadable: 0,
    days: 30, complete: false, ms: 0,
  });

  // the next runs go on where the last one stopped, until the hash is covered
  assert.equal((await sweeper.runOnce('inst-a', hashes, log)).deleted, 100);
  const third = await sweeper.runOnce('inst-a', hashes, log);
  assert.deepEqual([third.deleted, third.cursor], [100, 300]);
  const last = await sweeper.runOnce('inst-a', hashes, log);
  assert.deepEqual([last.deleted, last.kept, last.cursor], [0, 1, 0]);
  assert.match(log.lines.at(-1), /"complete":true/);
  assert.deepEqual(hashes.fields('inst-a'), ['message-secret-a_b_FRESH']);
  assert.equal(hashes.fields('inst-b').length, 201);

  sweeper.cancel('inst-a');
  sweeper.cancel('inst-b');
  assert.ok(!sweeper.isScheduled('inst-a') && !sweeper.isScheduled('inst-b'));
});

test('a scheduled hash is swept on its timer, again after the interval, and not after a cancel', async () => {
  const hashes = new FakeRedisHashes();
  await put(hashes, 'inst', 'message-secret-a_b_OLD', record(40));
  const log = logger();
  const sweeper = new MessageSecretSweeper(() => 30, { firstDelayMs: () => 5, intervalMs: 5 }, undefined, now, noSleep);
  sweeper.schedule('inst', hashes, log);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(log.lines.length >= 2, `runs ${log.lines.length}`);
  assert.match(log.lines[0], /"deleted":1/);
  sweeper.cancel('inst');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const runs = log.lines.length;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(log.lines.length, runs);

  const off = new MessageSecretSweeper(() => 0, { firstDelayMs: () => 1, intervalMs: 1 }, undefined, now, noSleep);
  off.schedule('inst', hashes, log);
  assert.equal(off.isScheduled('inst'), false);
});

// The auth states themselves, over CacheService and the fake hashes. The database of the Prisma one is a stub.
const sessions = new Map<string, { sessionId: string; creds: string }>();
const serverModulePath = require.resolve('../src/api/server.module.ts');
require.cache[serverModulePath] = {
  id: serverModulePath, filename: serverModulePath, loaded: true,
  exports: {
    prismaRepository: {
      session: {
        findUnique: async ({ where }: any) => sessions.get(where.sessionId) ?? null,
        create: async ({ data }: any) => void sessions.set(data.sessionId, data),
        update: async ({ where, data }: any) => void sessions.set(where.sessionId, { ...sessions.get(where.sessionId), ...data }),
        delete: async ({ where }: any) => void sessions.delete(where.sessionId),
      },
    },
  },
  children: [], paths: [],
} as NodeModule;
const { CacheService } = require('../src/api/services/cache.service.ts');
const { configService } = require('../src/config/env.config.ts');
const { INSTANCE_DIR } = require('../src/config/path.config.ts');
const { useMultiFileAuthStateRedisDb } = require('../src/utils/use-multi-file-auth-state-redis-db.ts');
const useMultiFileAuthStatePrisma = require('../src/utils/use-multi-file-auth-state-prisma.ts').default;

const authStates = {
  'redis-db': (id: string, cache: unknown) => useMultiFileAuthStateRedisDb(id, cache),
  prisma: (id: string, cache: unknown) => useMultiFileAuthStatePrisma(id, cache),
};

for (const [name, open] of Object.entries(authStates)) {
  test(`${name} auth state: what Baileys stored is swept by age, other keys and fresh secrets read back, removeCreds stops it`, async (t) => {
    const redis = configService.get('CACHE').REDIS;
    const wasEnabled = redis.ENABLED;
    redis.ENABLED = true;
    const id = `sweep-test-${name}`;
    t.after(() => {
      redis.ENABLED = wasEnabled;
      messageSecretSweeper.cancel(id);
      fs.rmSync(path.join(INSTANCE_DIR, id), { recursive: true, force: true });
    });
    const hashes = new FakeRedisHashes();
    const cache = new CacheService(hashes);
    const { state, removeCreds } = await open(id, cache);
    assert.equal(messageSecretSweeper.isScheduled(id), true);

    const nowS = Math.floor(Date.now() / 1000);
    const old = '628111@s.whatsapp.net_628111@s.whatsapp.net_3EB0OLD';
    const fresh = '120363@g.us_99@lid_3EB0FRESH';
    await state.keys.set({
      'message-secret': {
        [old]: { secret: secret(1), timestampS: nowS - 31 * DAY_S },
        [fresh]: { secret: secret(2), timestampS: nowS - 60 },
      },
      session: { '628111.0': { _sessions: { a: 1 } } },
      'sender-key': { '120363@g.us::628111::0': { chain: 1 } },
      'pre-key': { '17': { private: secret(3), public: secret(4) } },
    });
    assert.equal(hashes.fields(id).length, 5);

    const log = logger();
    const result = await messageSecretSweeper.runOnce(id, cache, log);
    assert.deepEqual([result.seen, result.deleted, result.kept, result.cursor], [2, 1, 1, 0]);
    assert.match(log.lines[0], /"event":"message_secret_sweep".*"deleted":1,"kept":1/);

    const secrets = await state.keys.get('message-secret', [old, fresh]);
    assert.ok(!secrets[old]);
    assert.deepEqual(Buffer.from(secrets[fresh].secret), secret(2));
    assert.equal(secrets[fresh].timestampS, nowS - 60);
    const ids: string[] = [];
    for await (const listed of state.keys.listIds('message-secret')) ids.push(listed);
    assert.deepEqual(ids, [fresh]);
    assert.deepEqual((await state.keys.get('session', ['628111.0']))['628111.0'], { _sessions: { a: 1 } });
    assert.deepEqual((await state.keys.get('sender-key', ['120363@g.us::628111::0']))['120363@g.us::628111::0'], { chain: 1 });
    assert.deepEqual(Buffer.from((await state.keys.get('pre-key', ['17']))['17'].public), secret(4));

    await removeCreds();
    assert.equal(messageSecretSweeper.isScheduled(id), false);
  });
}
