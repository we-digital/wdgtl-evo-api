import assert from 'node:assert/strict';
import test from 'node:test';

import { storeWithEntry } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-history-ingress';
import {
  importDays,
  lateSince,
  lateVerdict,
  mayGoHistoryWay,
  NumberLink,
  NumberLinks,
  tryAgain,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-late-message';

const H = 3600;
const NOW = 1_797_230_000;
const link: NumberLink = { firstAt: NOW - 500 * H, lastAt: NOW, openedAt: NOW, resumeFrom: NOW - 2 * H };
const off = { importMessages: false, daysLimitImportMessages: 4500 };

test('import with days decides as before, without a look at the connection', () => {
  const on = { importMessages: true, daysLimitImportMessages: 30 };
  assert.equal(lateVerdict(on, null, NOW - 700 * H, NOW, false), 'import');
  assert.equal(lateVerdict(on, null, NOW - 800 * H, NOW), 'edge');
  for (const none of [off, { importMessages: true, daysLimitImportMessages: 0 }, { importMessages: true }, { importMessages: null }])
    assert.equal(importDays(none), 0);
});

test('import off or 0: after the first connection, at most 24 h before the break, stored for the first time', () => {
  const verdict = (hours: number, firstTime = true) => lateVerdict(off, link, NOW - hours * H, NOW, firstTime);
  assert.deepEqual([verdict(1), verdict(26), verdict(26.01), verdict(501)], ['late', 'late', 'edge', 'before_first_connection']);
  assert.equal(verdict(1, false), 'stored_before');
  assert.equal(lateVerdict(off, null, NOW, NOW), 'edge');
  assert.equal(lateSince(null), Infinity);
  assert.equal(lateSince({ ...link, firstAt: NOW - 10 * H }), NOW - 10 * H);
  assert.equal(mayGoHistoryWay(off, link, NOW - 499 * H), true);
  assert.equal(mayGoHistoryWay(off, link, NOW - 501 * H), false);
  assert.equal(mayGoHistoryWay(off, null, NOW), false);
});

function world(seed: any = null) {
  const saved = new Map<string, NumberLink>();
  const clock = { now: NOW };
  const store = { get: async (id: string) => saved.get(id), set: async (id: string, l: NumberLink) => saved.set(id, l), seed: async () => seed };
  return { clock, saved, start: () => new NumberLinks(store, () => clock.now) };
}

test('a new number: only what comes after its first connection', async () => {
  const w = world();
  const links = w.start();
  assert.equal(await links.get('a'), null);
  await links.opened('a');
  assert.equal(lateSince(await links.get('a')), NOW);
});

test('a break, also over a restart of EVO, and a connection that flaps after it', async () => {
  const w = world();
  let links = w.start();
  await links.opened('a');
  w.clock.now += 100 * H;
  await links.beat('a');
  const last = w.clock.now;
  w.clock.now += 50 * H; // EVO was down
  links = w.start();
  assert.equal((await links.get('a'))!.resumeFrom, last); // a message before the connection is noted
  await links.opened('a');
  for (let n = 0; n < 3; n++) {
    w.clock.now += 60;
    await links.beat('a');
    await links.opened('a');
  }
  assert.equal((await links.get('a'))!.resumeFrom, last);
  w.clock.now += 7 * H;
  await links.beat('a');
  await links.opened('a');
  assert.equal((await links.get('a'))!.resumeFrom, w.clock.now);
  assert.equal((await links.get('a'))!.firstAt, NOW);
});

test('a number from before this was recorded: what the tables of EVO say', async () => {
  const links = world({ firstAt: NOW - 900 * H, lastAt: NOW - 30 * H }).start();
  await links.beat('a');
  assert.equal(lateSince(await links.get('a')), NOW - 54 * H);
});

test('a cache that never answers holds nothing up', async () => {
  const never = () => new Promise<any>(() => undefined);
  const links = new NumberLinks({ get: never, set: never, seed: never }, () => NOW, 20);
  await assert.rejects(links.opened('a'), /NumberLinkTimeout/);
  await assert.rejects(links.get('a'), /NumberLinkTimeout/);
  // Only writing hangs: the connection is known all the same.
  const half = new NumberLinks({ get: async () => null, set: never, seed: async () => null }, () => NOW, 20);
  await assert.rejects(half.opened('a'), /NumberLinkTimeout/);
  assert.equal(lateSince(await half.get('a')), NOW);
});

test('a failed write is tried again, the last error is not hidden', async () => {
  let n = 0;
  assert.equal(await tryAgain(async () => (++n < 3 ? Promise.reject(new Error('busy')) : n), [0, 0]), 3);
  await assert.rejects(tryAgain(async () => Promise.reject(new Error('gone')), [0]), /gone/);
});

test('a live message and its entry: both or none, and never a second copy', async () => {
  let rows: any[] = [];
  let entries: any[] = [];
  let fail = true;
  const repository = {
    $transaction: async (run: any) => {
      const before = [[...rows], [...entries]];
      try {
        return await run({
          message: {
            findFirst: async () => rows[0] ?? null,
            create: async ({ data }: any) => (rows.push({ id: 'row', ...data }), rows.at(-1)),
          },
          chatwootInboundDelivery: {
            createMany: async ({ data }: any) => {
              if (fail) throw new Error('busy');
              entries.push(...data);
            },
          },
        });
      } catch (error) {
        [rows, entries] = before;
        throw error;
      }
    },
  };
  const data = { instanceId: 'i', key: { id: 'A', remoteJid: 'x', fromMe: false } };
  await assert.rejects(storeWithEntry(repository, data, { id: 'e' } as any), /busy/);
  assert.deepEqual([rows.length, entries.length], [0, 0]);
  fail = false;
  await storeWithEntry(repository, data, { id: 'e' } as any);
  assert.equal((await storeWithEntry(repository, data, { id: 'e' } as any)).id, 'row');
  assert.equal(rows.length, 1);
});
