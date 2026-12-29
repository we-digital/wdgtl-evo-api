import assert from 'node:assert/strict';
import test from 'node:test';

// The sweep against a real Redis or Valkey, through RedisCache and the redis-db auth state.
// Runs only when MESSAGE_SECRET_SWEEP_TEST_REDIS_URI names a throwaway server.
const redisUri = process.env.MESSAGE_SECRET_SWEEP_TEST_REDIS_URI;

test('on a real Redis: old secrets go in bounded runs, fresh ones and other key types stay', { skip: !redisUri }, async (t) => {
  process.env.CACHE_REDIS_ENABLED = 'true';
  process.env.CACHE_REDIS_URI = redisUri;
  process.env.CACHE_REDIS_PREFIX_KEY = `sweep-test-${process.pid}`;
  const { configService } = require('../src/config/env.config.ts');
  const { CacheService } = require('../src/api/services/cache.service.ts');
  const { RedisCache } = require('../src/cache/rediscache.ts');
  const { redisClient } = require('../src/cache/rediscache.client.ts');
  const { useMultiFileAuthStateRedisDb } = require('../src/utils/use-multi-file-auth-state-redis-db.ts');
  const { MessageSecretSweeper, messageSecretSweeper } = require('../src/utils/auth-state-message-secret-sweep.ts');

  const id = 'sweep-test-instance';
  const cache = new CacheService(new RedisCache(configService, 'instance'));
  const client = redisClient.getConnection();
  t.after(async () => {
    messageSecretSweeper.cancel(id);
    await cache.delete(id);
    await client.quit();
  });
  await cache.delete(id);

  const { state } = await useMultiFileAuthStateRedisDb(id, cache);
  const nowS = Math.floor(Date.now() / 1000);
  const day = 24 * 60 * 60;
  const secret = (fill: number) => Buffer.alloc(32, fill);
  const secrets: Record<string, unknown> = {};
  for (let i = 0; i < 1500; i += 1) secrets[`628111@s.whatsapp.net_628111@s.whatsapp.net_OLD${i}`] = { secret: secret(1), timestampS: nowS - 40 * day };
  for (let i = 0; i < 300; i += 1) secrets[`120363@g.us_99@lid_FRESH${i}`] = { secret: secret(2), timestampS: nowS - i * 60 };
  // glob characters in an id are data, not a pattern
  secrets['628111@s.whatsapp.net_628111@s.whatsapp.net_OLD[*]?'] = { secret: secret(1), timestampS: nowS - 40 * day };
  secrets['status@broadcast_628111@s.whatsapp.net_GONE'] = { secret: secret(3), timestampS: nowS - day, expiresAtS: nowS - 60 };
  secrets['628111@s.whatsapp.net_628111@s.whatsapp.net_UNDATED'] = { secret: secret(4) };
  const others: Record<string, Record<string, unknown>> = { session: {}, 'sender-key': {}, 'pre-key': {}, 'sender-key-memory': {} };
  for (let i = 0; i < 400; i += 1) {
    others.session[`62811${i}.0`] = { _sessions: { n: i }, timestampS: 1 };
    others['sender-key'][`120363${i}@g.us::628111::0`] = { chain: i, timestampS: 1 };
    others['pre-key'][String(i)] = { private: secret(5), public: secret(6), timestampS: 1 };
  }
  others['sender-key-memory']['120363@g.us'] = { '628111@s.whatsapp.net': true };
  await state.keys.set({ 'message-secret': secrets, ...others });
  assert.equal(await client.hLen(cache['cache'].buildKey(id)), 1503 + 300 + 1201);

  const lines: string[] = [];
  const log = { info: (l: string) => lines.push(l), warn: (l: string) => lines.push(l) };
  const limits = { scanCount: 100, deleteBatch: 50, maxDeletes: 400, maxMs: 60_000, pauseMs: 1 };
  const sweeper = new MessageSecretSweeper(() => 30, { firstDelayMs: () => 3_600_000, intervalMs: 3_600_000 }, limits);
  sweeper.schedule(id, cache, log);
  let deleted = 0;
  let runs = 0;
  for (;;) {
    const result = await sweeper.runOnce(id, cache, log);
    assert.ok(result, lines.at(-1));
    // a real scan page can hold more than COUNT fields, but not many more
    assert.ok(result.deleted < 400 + 300, `deleted ${result.deleted} in one run`);
    deleted += result.deleted;
    runs += 1;
    if (result.cursor === 0) break;
    assert.ok(runs < 20);
  }
  sweeper.cancel(id);
  assert.ok(runs >= 3, `runs ${runs}`);
  assert.equal(deleted, 1502);
  assert.equal(lines.length, runs);
  assert.match(lines.at(-1), /"event":"message_secret_sweep".*"complete":true/);

  const left: string[] = [];
  for await (const listed of state.keys.listIds('message-secret')) left.push(listed);
  assert.equal(left.length, 301);
  assert.ok(left.every((listed) => listed.includes('FRESH') || listed.endsWith('UNDATED')));
  assert.equal(await client.hLen(cache['cache'].buildKey(id)), 301 + 1201);
  const fresh = await state.keys.get('message-secret', ['120363@g.us_99@lid_FRESH7']);
  assert.deepEqual(Buffer.from(fresh['120363@g.us_99@lid_FRESH7'].secret), secret(2));
  assert.deepEqual((await state.keys.get('session', ['628117.0']))['628117.0'], { _sessions: { n: 7 }, timestampS: 1 });
  assert.deepEqual((await state.keys.get('sender-key', ['1203637@g.us::628111::0']))['1203637@g.us::628111::0'], { chain: 7, timestampS: 1 });
  assert.deepEqual(Buffer.from((await state.keys.get('pre-key', ['7']))['7'].public), secret(6));
  assert.deepEqual((await state.keys.get('sender-key-memory', ['120363@g.us']))['120363@g.us'], { '628111@s.whatsapp.net': true });

  // a second pass finds nothing to delete
  const again = await new MessageSecretSweeper(() => 30).runOnce(id, cache, log);
  assert.deepEqual([again.deleted, again.kept, again.undated, again.cursor], [0, 301, 1, 0]);
});
