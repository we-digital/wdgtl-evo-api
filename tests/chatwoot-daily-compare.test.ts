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
import { NumberLink } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-late-message';
import {
  NativeGapRoute,
  NativeGapRow,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-native-gaps';
import {
  inboundDeliveryId,
  inboundLedgerHash,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-queue';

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
    daysLimitImportMessages: 30,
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
  link?: NumberLink | null;
  notConnected?: string[];
  until?: number | null;
  carried?: string[];
  chatFails?: boolean;
  requeueFails?: boolean;
  inbox?: number | null;
  limits?: typeof DAILY_COMPARE;
  busyTimes?: number;
  waiting?: number;
  readMs?: number;
}
async function run(world: World) {
  let clock = NOW;
  let busy = world.busyTimes ?? 0;
  const rows = world.rows ?? [];
  const ledger = new Map<string, any>((world.ledger ?? []).map((row) => [row.id, row]));
  const calls = {
    ranges: [] as number[][],
    saved: null as number | null,
    carried: [] as string[],
    chats: 0,
    sources: [] as string[][],
    reads: 0,
  };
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
    state: async () => (world.until ? { until: world.until, waiting: world.carried ?? [] } : null),
    saveState: async ({ until, waiting }) => {
      calls.saved = until;
      calls.carried = waiting;
    },
    busy: async () => busy-- > 0,
    routes: () => read(world.routes ?? [route()]),
    notConnected: () => read(world.notConnected ?? []),
    linkOf: async () => world.link ?? null,
    inboxOf: () => read(world.inbox === undefined ? 7 : world.inbox),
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
    indexOf: (ids) => read(rows.filter((row) => ids.includes(row.id)) as CompareIndexRow[]),
    bodies: (ids) => read(rows.filter((row) => ids.includes(row.id))),
    ledger: (ids) => read(ids.flatMap((id) => (ledger.has(id) ? [ledger.get(id)] : []))),
    waitingHistory: () => read(world.waiting ?? 0),
    outboundIds: (_, ids) => read(ids.filter((id) => world.outbound?.includes(id))),
    chatwootMessageIds: (ids) => read(new Set(ids.filter((id) => !world.gone?.includes(id)))),
    chatwootSources: (_, ids) => {
      calls.sources.push(ids);
      return read(new Set(ids.filter((id) => world.inChatwoot?.includes(id))));
    },
    chatOf: () => {
      calls.chats++;
      if (world.chatFails) clock += HOUR;
      return read(4321);
    },
    gaps: {
      enqueue: async (items) => {
        for (const item of items) ledger.set(item.id, { ...item, state: 'confirmed', was: item });
        return items.length;
      },
    },
    recovery: {
      requeue: async (row, state) => {
        if (world.requeueFails) return false;
        ledger.set(row.id, { ...row, state: 'confirmed', was: { state } });
        return true;
      },
      skip: async () => assert.fail('never closes an entry'),
    },
    report: (event, data) => void events.push([event, data]),
  };
  const result = await runDailyCompare(deps, world.limits);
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

test('a quiet number without any linked message: the inbox is found by its name', async () => {
  const found = await run({ rows: [missing('LOST')] });
  assert.deepEqual([found.numbers[0].inboxId, found.numbers[0].missing, found.written.length], [7, 1, 1]);
  const there = await run({ rows: [missing('THERE')], inChatwoot: ['THERE'] });
  assert.deepEqual([there.numbers[0].missing, there.written.length], [0, 0]);
  const none = await run({ rows: [missing('LOST')], inbox: null });
  assert.deepEqual([none.numbers[0].items[0].reason, none.written.length], ['inbox_unknown', 0]);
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
    mode: () => (++asked > 28 ? 'off' : 'repair'),
    routes: [route(1), route(2)],
    rows: [...full(3), ...full(3, { instanceId: 'inst-2' })],
  });
  assert.deepEqual([result.stopped, numbers.length, calls.saved], ['switched_off', 1, null]);
});

test('switched off while it waits for a busy database, and between the decision and the write', async () => {
  let asked = 0;
  const waits = await run({ mode: () => (++asked > 5 ? 'off' : 'repair'), rows: full(3), busyTimes: 1e9 });
  assert.deepEqual([waits.result.stopped, waits.calls.reads], ['switched_off', 0]);
  const rows = [...full(50), missing('LOST')];
  asked = 0;
  await run({ mode: () => (asked++, 'report'), rows });
  const before = asked; // the last ones are the write and the chat number
  asked = 0;
  const { result, written, calls, numbers } = await run({
    mode: () => (++asked >= before - 1 ? 'off' : 'repair'),
    rows,
  });
  assert.deepEqual([result.stopped, written.length, calls.saved], ['switched_off', 0, null]);
  assert.equal(numbers[0].missing, 1);
});

test('waiting tonight, failed tomorrow: looked at again tomorrow', async () => {
  const late = missing('LATE', { arrived: NOW - 30 * HOUR });
  const tonight = await run({ rows: [...full(50), missing('NEW')], mode: 'report' });
  assert.deepEqual(tonight.calls.carried, []);
  const wait = await run({ rows: [late], ledger: [entry(late, 'pending')], until: NOW - 40 * HOUR });
  assert.deepEqual(wait.calls.carried, [late.id]);
  const failed = entry(late, 'failed', { terminal: 'failed', lane: 'live' });
  const next = { rows: [...full(50), late], ledger: [failed], until: NOW - 26 * HOUR };
  assert.equal((await run(next)).numbers[0].missing, 0);
  const again = await run({ ...next, carried: [late.id] });
  assert.deepEqual([again.numbers[0].missing, again.written.length], [1, 1]);
  assert.deepEqual(again.calls.carried, [late.id]); // put back: did it arrive?
  const refused = { ...failed, result: { terminal: 'failed', lane: 'history' } };
  const last = await run({ ...next, ledger: [refused], carried: [late.id] });
  assert.deepEqual([last.written.length, last.numbers[0].unusual, last.calls.carried], [0, 1, []]);
});

test('a message that waits since yesterday is named', async () => {
  const stuck = missing('STUCK', { arrived: NOW - 30 * HOUR });
  const world = { mode: 'report' as const, rows: [...full(50), stuck], ledger: [entry(stuck, 'pending')] };
  const first = await run({ ...world, until: NOW - 40 * HOUR });
  assert.deepEqual([first.result.waiting, first.numbers[0].unusual], [1, 0]);
  const { numbers, calls } = await run({ ...world, until: NOW - 26 * HOUR, carried: first.calls.carried });
  assert.deepEqual(
    numbers[0].items.map((item: any) => [item.reason, item.from]),
    [['still_waiting', 'client']],
  );
  assert.deepEqual([numbers[0].missing, calls.carried], [0, [stuck.id]]);
  const importing = await run({
    ...world,
    until: NOW - 26 * HOUR,
    carried: [stuck.id],
    rows: [...world.rows, missing('LOST')],
    waiting: DAILY_COMPARE.importRows,
  });
  assert.deepEqual(
    importing.numbers[0].items.map((item: any) => item.reason),
    ['import_running'],
  );
});

test('held only by an import, or changed before the write: looked at again', async () => {
  const lost = missing('LOST', { arrived: NOW - 10 * HOUR });
  const held = await run({ rows: [...full(50), lost], waiting: DAILY_COMPARE.importRows });
  assert.deepEqual([held.written.length, held.calls.carried], [0, [lost.id]]);
  const changed = await run({
    rows: [...full(50), lost],
    ledger: [entry(lost, 'failed', { terminal: 'failed', lane: 'live' })],
    requeueFails: true,
  });
  assert.deepEqual([changed.numbers[0].handedOver, changed.calls.carried], [0, [lost.id]]);
  const many = Array.from({ length: 21 }, (_, i) => missing('M' + i));
  assert.deepEqual((await run({ rows: [...full(2000), ...many] })).calls.carried, []);
});

test('a message that waits for more than 8 days is dropped', async () => {
  const old = missing('OLD', { arrived: NOW - 9 * 24 * HOUR });
  const { calls, numbers } = await run({
    rows: [old],
    ledger: [entry(old, 'pending')],
    until: NOW - 26 * HOUR,
    carried: [old.id],
  });
  assert.deepEqual([numbers[0].waiting, calls.carried], [1, []]);
});

test('what was written is reported also when the time ends while the chats are read', async () => {
  const rows = full(50);
  const other = { ...rows[0].key, remoteJid: '10000000002@s.whatsapp.net' };
  rows[1].key = { ...other, id: 'L1' };
  const { events, numbers, calls, result } = await run({
    rows: [...rows, missing('LOST')],
    gone: [rows[0].chatwootMessageId!, rows[1].chatwootMessageId!, rows[2].chatwootMessageId!],
    chatFails: true,
  });
  assert.deepEqual([numbers[0].handedOver, numbers[0].items.length, result.stopped], [1, 3, null]);
  assert.equal(calls.chats, 1);
  assert.equal(calls.saved, NOW - 2 * HOUR);
  const names = events.map(([event]) => event);
  assert.ok(names.indexOf('chatwoot_daily_compare_handed_over') < names.indexOf('chatwoot_daily_compare'));
});

test('one chat is asked for once', async () => {
  const rows = [...full(600), ...Array.from({ length: 6 }, (_, i) => missing('S' + i))];
  assert.equal((await run({ mode: 'report', rows })).calls.chats, 1);
});

test('too many on all numbers together: nothing is put back anywhere', async () => {
  const world = (count: number) => {
    const ids = [1, 2, 3];
    return {
      routes: ids.map((n) => route(n)),
      rows: ids.flatMap((n) => {
        const change = { instanceId: 'inst-' + n };
        return [...full(1000, change), ...Array.from({ length: count }, (_, i) => missing('A' + i, change))];
      }),
    };
  };
  assert.equal((await run(world(16))).written.length, 48);
  const { written, numbers } = await run(world(17));
  assert.deepEqual([written.length, ...numbers.map(({ held }) => held)], [0, ...Array(3).fill('too_many_in_all')]);
});

test('too many messages in one run: it ends before they fill the memory', async () => {
  const { result, calls } = await run({ rows: full(50), limits: { ...DAILY_COMPARE, maxRows: 40 } as any });
  assert.deepEqual([result.stopped, calls.saved], ['too_many_messages', null]);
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
  assert.deepEqual(
    first.written.map((row) => row.was.state),
    ['history_pending'],
  );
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

const poll = { messageType: 'pollCreationMessageV3', message: { pollCreationMessageV3: { name: 'x' } } };
test('a poll that arrived in time is missing like any other message and goes the silent way', async () => {
  const { written, numbers } = await run({ rows: [...full(50), missing('POLL', poll)] });
  assert.deepEqual(written.map((item: any) => item.sourceId), ['WAID:POLL']);
  assert.equal(numbers[0].missing, 1);
});

test('settled and waiting entries, reactions, kinds not shown and messages from Chatwoot are no gaps', async () => {
  const rows = [
    missing('DONE'),
    missing('WAIT'),
    missing('REACT', { messageType: 'reactionMessage' }),
    missing('OLDPOLL', { ...poll, messageTimestamp: Math.floor((NOW - 40 * HOUR) / 1000) }),
    missing('LINE', { messageType: 'placeholderMessage', message: { placeholderMessage: {} }, messageTimestamp: Math.floor((NOW - 40 * HOUR) / 1000) }),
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

for (const [title, settings] of Object.entries({
  off: { importMessages: false, daysLimitImportMessages: 4500 },
  'at 0 days': { importMessages: true, daysLimitImportMessages: 0 },
}))
  test(`import ${title}: compared from the first connection on, the edge is named and nothing is silently left out`, async () => {
    const off = route();
    Object.assign(off.provider, settings);
    const at = (hours: number) => Math.floor((NOW - hours * HOUR) / 1000);
    const link = { firstAt: at(100), lastAt: at(0), openedAt: at(9), resumeFrom: at(20) };
    const sent = (id: string, hours: number) => missing(id, { messageTimestamp: at(hours) });
    const rows = [...full(50), sent('LATE', 21), sent('EDGE', 60), sent('OLD', 101)];
    const { written, numbers } = await run({ rows, routes: [off], link });
    assert.deepEqual(written.map((row) => row.sourceId), ['WAID:LATE']);
    assert.deepEqual(numbers[0].items.map((item: any) => item.reason), ['older_than_the_break']);
    assert.deepEqual([numbers[0].missing, numbers[0].beforeFirstConnection, numbers[0].old], [2, 1, 0]);
    const unknown = await run({ rows: [...full(50), sent('LATE', 21)], routes: [off], link: null });
    assert.equal(unknown.written.length, 0);
    assert.equal(unknown.numbers[0].items[0].reason, 'first_connection_unknown');
  });

test('a number that is not compared is named with the reason', async () => {
  const off = route(2);
  off.provider.enabled = false;
  const { events, result } = await run({ rows: full(3), routes: [route(), off], notConnected: ['p-synthetic-3'] });
  assert.equal(result.numbers, 1);
  assert.deepEqual(events.at(-1)![1].skipped, [
    { number: 'p-synthetic-2', reason: 'chatwoot_off' },
    { number: 'p-synthetic-3', reason: 'no_chatwoot' },
  ]);
});
