import assert from 'node:assert/strict';
import test from 'node:test';

import {
  arrivalBound,
  CompareIndexRow,
  DAILY_COMPARE,
  DailyCompareDeps,
  DailyCompareMode,
  msUntil,
  runDailyCompare,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-daily-compare';
import { NativeGapRoute, NativeGapRow } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-native-gaps';
import { inboundDeliveryId, inboundLedgerHash } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-queue';

const NOW = Date.UTC(2026, 11, 18, 18);
const HOUR = 3_600_000;
const PEER = '10000000001@s.whatsapp.net';
const route = (n = 1): NativeGapRoute => ({
  instanceId: 'inst-' + n,
  instanceName: 'p-synthetic-' + n,
  groupsIgnore: false,
  provider: {
    id: 'cw-' + n,
    instanceId: 'inst-' + n,
    accountId: '1',
    url: 'https://chatwoot.invalid',
    nameInbox: 'Synthetic',
    number: null,
    ignoreJids: [],
    enabled: true,
    importMessages: true,
  },
});
type Stored = NativeGapRow & { instanceId: string; chatwootInboxId: number | null; arrived: number };
let seq = 0;
/** A message in EVO; linked to Chatwoot unless told otherwise. */
function message(id: string, change: Partial<Stored> = {}): Stored {
  const arrived = change.arrived ?? NOW - 10 * HOUR;
  const linked = change.chatwootMessageId === undefined ? 1000 + seq : change.chatwootMessageId;
  return {
    id: arrivalBound(arrived) + 'x' + seq++,
    instanceId: 'inst-1',
    key: { id, remoteJid: PEER, fromMe: false },
    messageType: 'conversation',
    message: { conversation: 'secret text' },
    messageTimestamp: Math.floor(arrived / 1000),
    contextInfo: null,
    participant: null,
    pushName: 'Private Name',
    status: 'READ',
    ...change,
    chatwootMessageId: linked,
    chatwootInboxId: linked === null ? null : 7,
    arrived,
  };
}
const missing = (id: string, change: Partial<Stored> = {}) => message(id, { chatwootMessageId: null, ...change });
function entry(of: Stored, state: string, result: any = null, lastErrorClass: string | null = null): any {
  const payload = JSON.parse(
    JSON.stringify({
      key: of.key,
      pushName: of.pushName,
      participant: of.participant,
      messageType: of.messageType,
      message: of.message,
      contextInfo: of.contextInfo,
      messageTimestamp: of.messageTimestamp,
    }),
  );
  return {
    id: inboundDeliveryId(of.instanceId, of),
    instanceId: of.instanceId,
    payload,
    payloadHash: inboundLedgerHash(payload),
    state,
    result,
    lastErrorClass,
    attempts: 1,
    createdAt: new Date(of.arrived),
  };
}

interface World {
  mode?: DailyCompareMode | (() => DailyCompareMode);
  rows?: Stored[];
  ledger?: any[];
  gone?: number[]; // linked messages Chatwoot no longer has
  inChatwoot?: string[]; // WhatsApp ids that are there though EVO has no link
  outbound?: string[];
  routes?: NativeGapRoute[];
  until?: number | null;
  busyTimes?: number;
  waiting?: number;
  readMs?: number;
}
async function run(world: World) {
  let clock = NOW;
  let busy = world.busyTimes ?? 0;
  const rows = world.rows ?? [];
  const ledger = new Map<string, any>((world.ledger ?? []).map((row) => [row.id, row]));
  const calls = { ranges: [] as number[][], saved: null as number | null, sources: [] as string[][], reads: 0 };
  const events: [string, any][] = [];
  const read = <T>(value: T) => {
    calls.reads++;
    clock += world.readMs ?? 1;
    return Promise.resolve(value);
  };
  const deps: DailyCompareDeps = {
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    mode: async () => (typeof world.mode === 'function' ? world.mode() : (world.mode ?? 'repair')),
    checkpoint: async () => world.until ?? null,
    saveCheckpoint: async (until) => void (calls.saved = until),
    busy: async () => busy-- > 0,
    routes: () => read(world.routes ?? [route()]),
    index: (from, until) => {
      calls.ranges.push([from, until]);
      const light = rows
        .filter((row) => row.id >= arrivalBound(from) && row.id < arrivalBound(until))
        .map(({ id, instanceId, key, messageType, messageTimestamp, chatwootMessageId, chatwootInboxId }) => ({
          id,
          instanceId,
          key,
          messageType,
          messageTimestamp,
          chatwootMessageId,
          chatwootInboxId,
        }));
      return read(light as CompareIndexRow[]);
    },
    bodies: (ids) => read(rows.filter((row) => ids.includes(row.id))),
    ledger: (ids) => read(ids.flatMap((id) => (ledger.has(id) ? [ledger.get(id)] : []))),
    waitingHistory: () => read(world.waiting ?? 0),
    outboundIds: (_, ids) => read(ids.filter((id) => world.outbound?.includes(id))),
    chatwootMessageIds: (ids) => read(new Set(ids.filter((id) => !world.gone?.includes(id)))),
    chatwootSources: (_, ids) => {
      calls.sources.push(ids);
      return read(new Set(ids.filter((id) => world.inChatwoot?.includes(id))));
    },
    chatOf: () => read(4321),
    gaps: {
      enqueue: async (items) => {
        for (const item of items) ledger.set(item.id, { ...item, state: 'confirmed', was: item });
        return items.length;
      },
    },
    recovery: {
      requeue: async (row, state) => {
        ledger.set(row.id, { ...row, state: 'confirmed', was: { state } });
        return true;
      },
      skip: async () => assert.fail('never closes an entry'),
    },
    report: (event, data) => void events.push([event, data]),
  };
  const result = await runDailyCompare(deps);
  const numbers = events.filter(([event]) => event === 'chatwoot_daily_compare').map(([, data]) => data);
  return { result, numbers, events, calls, written: [...ledger.values()].filter((row) => row.was), clock };
}
const full = (count: number, change: Partial<Stored> = {}) =>
  Array.from({ length: count }, (_, i) => message('L' + i, change));

test('everything is there: nothing is written, the next night starts where this one ended', async () => {
  const { result, numbers, written, calls } = await run({ rows: full(50) });
  assert.deepEqual([result.checked, result.missing, result.unusual, result.stopped], [50, 0, 0, null]);
  assert.equal(numbers[0].inboxId, 7);
  assert.equal(written.length, 0);
  assert.equal(calls.saved, NOW - 2 * HOUR);
  assert.deepEqual([calls.ranges[0][0], calls.ranges.at(-1)![1]], [NOW - 28 * HOUR, NOW - 2 * HOUR]);
  assert.ok(calls.ranges.every(([from, until]) => until - from <= HOUR));
});

test('a missed night is caught up, at most three days', async () => {
  assert.equal((await run({ until: NOW - 50 * HOUR })).calls.ranges[0][0], NOW - 50 * HOUR);
  assert.equal((await run({ until: NOW - 900 * HOUR })).calls.ranges[0][0], NOW - 74 * HOUR);
});

test('a message without an entry goes the silent way and is confirmed', async () => {
  const lost = missing('LOST');
  const { result, written, numbers } = await run({ rows: [...full(50), lost] });
  assert.equal(written.length, 1);
  assert.equal(written[0].was.state, 'history_pending');
  assert.equal(written[0].id, inboundDeliveryId('inst-1', lost));
  assert.deepEqual([result.missing, result.handedOver, result.putBack, result.unusual], [1, 1, 1, 0]);
  assert.equal(numbers[0].missingFromClients, 1);
});

test('report only: the same message is named and nothing is written', async () => {
  const { written, numbers } = await run({ mode: 'report', rows: [...full(50), missing('LOST')] });
  assert.equal(written.length, 0);
  assert.deepEqual(numbers[0].items, [
    { chat: 4321, at: '2026-12-18T08:00Z', from: 'client', type: 'conversation', reason: 'missing' },
  ]);
});

test('off: no read at all; switched off during the run: it stops and starts again from the old place', async () => {
  assert.equal((await run({ mode: 'off', rows: full(3) })).calls.reads, 0);
  let asked = 0;
  const { result, numbers, calls } = await run({
    mode: () => (++asked > 2 ? 'off' : 'repair'),
    routes: [route(1), route(2)],
    rows: full(3),
  });
  assert.deepEqual([result.stopped, numbers.length, calls.saved], ['switched_off', 1, null]);
});

test('never twice: a message that is in Chatwoot without a link is left alone', async () => {
  const { written, numbers } = await run({ rows: [...full(50), missing('THERE')], inChatwoot: ['THERE'] });
  assert.equal(written.length, 0);
  assert.deepEqual([numbers[0].missing, numbers[0].onlyLinkMissing], [0, 1]);
});

test('a message that was in Chatwoot and is gone is reported, never put back', async () => {
  const rows = full(50);
  const { written, numbers } = await run({ rows, gone: [rows[0].chatwootMessageId!] });
  assert.equal(written.length, 0);
  assert.equal(numbers[0].items[0].reason, 'gone_in_chatwoot');
});

test('a failed entry gets one try on the silent way; after that it is only reported', async () => {
  const lost = missing('FAILED');
  const live = { terminal: 'failed', lane: 'live' };
  const first = await run({ rows: [...full(50), lost], ledger: [entry(lost, 'failed', live, 'Error')] });
  assert.deepEqual(first.written.map((row) => row.was.state), ['history_pending']);
  const again = await run({
    rows: [...full(50), lost],
    ledger: [entry(lost, 'failed', { ...live, lane: 'history' }, 'InboundNativeSourceAmbiguous')],
  });
  assert.equal(again.written.length, 0);
  assert.equal(again.numbers[0].items[0].reason, 'InboundNativeSourceAmbiguous');
  const changed = entry(lost, 'failed', live);
  changed.payloadHash = 'other';
  const refused = await run({ rows: [...full(50), lost], ledger: [changed] });
  assert.equal(refused.written.length, 0);
  assert.equal(refused.numbers[0].items[0].reason, 'blocked_source_changed');
});

test('settled and waiting entries, reactions, kinds not shown and messages from Chatwoot are no gaps', async () => {
  const rows = [
    missing('DONE'),
    missing('WAIT'),
    missing('REACT', { messageType: 'reactionMessage' }),
    missing('POLL', { messageType: 'pollCreationMessageV3', message: { pollCreationMessageV3: { name: 'x' } } }),
    missing('SENT', { key: { id: 'SENT', remoteJid: PEER, fromMe: true } }),
  ];
  const { written, numbers } = await run({
    rows: [...full(50), ...rows],
    ledger: [entry(rows[0], 'confirmed'), entry(rows[1], 'pending')],
    outbound: ['SENT'],
  });
  assert.equal(written.length, 0);
  assert.deepEqual([numbers[0].missing, numbers[0].waiting, numbers[0].unusual], [0, 1, 0]);
});

test('too many missing on one number: reported, nothing put back there, the other number goes on', async () => {
  const many = Array.from({ length: 21 }, (_, i) => missing('M' + i));
  const other = { instanceId: 'inst-2' };
  const { written, numbers } = await run({
    routes: [route(1), route(2)],
    rows: [...full(2000), ...many, ...full(50, other), missing('OTHER', other)],
  });
  assert.deepEqual([numbers[0].held, numbers[0].handedOver, numbers[0].unusual], ['too_many_missing', 0, 21]);
  assert.deepEqual([numbers[1].held, numbers[1].handedOver], [null, 1]);
  assert.equal(written.length, 1);
});

test('the share counts only from six missing messages on', async () => {
  const some = (count: number) => Array.from({ length: count }, (_, i) => missing('S' + i));
  assert.equal((await run({ rows: [...full(20), ...some(5)] })).numbers[0].held, null);
  assert.equal((await run({ rows: [...full(20), ...some(6)] })).numbers[0].held, 'too_many_missing');
  assert.equal((await run({ rows: [...full(600), ...some(6)] })).numbers[0].held, null);
});

test('an import of old messages: the number is left out', async () => {
  const old = Array.from({ length: DAILY_COMPARE.importRows }, (_, i) =>
    missing('O' + i, { messageTimestamp: Math.floor(NOW / 1000) - 90 * 86_400 }),
  );
  const imported = await run({ rows: [...full(50), ...old, missing('LOST')] });
  assert.deepEqual([imported.numbers[0].held, imported.numbers[0].old], ['import_running', old.length]);
  assert.equal(imported.written.length, 0);
  const waiting = await run({ rows: [...full(50), missing('LOST')], waiting: DAILY_COMPARE.importRows });
  assert.equal(waiting.numbers[0].held, 'import_running');
});

test('a busy database: waits without reading; busy for too long: ends and keeps the old place', async () => {
  const calm = await run({ rows: full(3), busyTimes: 4 });
  assert.equal(calm.result.stopped, null);
  const { result, calls } = await run({ rows: full(3), busyTimes: 1e9 });
  assert.deepEqual([result.stopped, calls.reads, calls.saved], ['time_limit', 0, null]);
});

test('two slow reads end the run', async () => {
  const { result, calls } = await run({ rows: full(3), readMs: 1_500 });
  assert.deepEqual([result.stopped, calls.reads, calls.saved], ['database_slow', 2, null]);
});

test('no text, name, phone number or WhatsApp id in the report', async () => {
  const { events } = await run({ mode: 'report', rows: [...full(50), missing('SECRETID')] });
  const text = JSON.stringify(events);
  for (const word of ['secret', 'Private', '10000000001', 'SECRETID']) assert.ok(!text.includes(word), word);
});

test('the time of the next run', () => {
  assert.equal(msUntil('18:00', Date.UTC(2026, 11, 18, 17, 30)), 30 * 60_000);
  assert.equal(msUntil('18:00', Date.UTC(2026, 11, 18, 18)), 24 * HOUR);
  assert.equal(msUntil('nonsense', Date.UTC(2026, 11, 18, 17)), HOUR);
  assert.ok(arrivalBound(1_000_000_000_000) < arrivalBound(1_900_000_000_000));
});
