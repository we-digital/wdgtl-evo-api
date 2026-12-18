import {
  applyNativeGaps,
  NativeGapCandidate,
  NativeGapRoute,
  NativeGapRow,
  nativeGapSource,
  NativeGapWriter,
  predictNativeGap,
} from './chatwoot-inbound-native-gaps';
import { inboundDeliveryId } from './chatwoot-inbound-queue';
import { predictRecovery, RecoveryRow, RecoveryWriter } from './chatwoot-inbound-recovery';
import { importDays, lateVerdict, NumberLink } from './chatwoot-late-message';

// Once a night: are the messages that EVO stored also in Chatwoot? What is missing
// goes to the history lane (silent, original time; it reads Chatwoot's owner of the
// WhatsApp id first, so nothing is written twice). Reports counts and, for what needs
// a person, number, chat and time. Never texts, names, phone numbers or WhatsApp ids.
//
// Not put back on purpose: a message that had a Chatwoot id and is gone there (somebody
// may have deleted the chat), and everything of a number with too many missing messages.
// A number without history import (off or 0 days) is compared from its first connection on; a message outside the lines of
// chatwoot-late-message.ts is named, not put back. Numbers that are not compared are named with the reason.

export type DailyCompareMode = 'off' | 'report' | 'repair';
// Its own cache name: the one of ChatwootService is the class name, which minify changes with every build.
export const DAILY_COMPARE_CACHE = 'dailyCompare';
export const DAILY_COMPARE_KEY = 'chatwoot';

const HOUR = 3_600_000;
export const DAILY_COMPARE = {
  settleMs: 2 * HOUR, // younger messages are still on their way
  windowMs: 26 * HOUR,
  catchUpMs: 72 * HOUR,
  partMs: HOUR,
  maxRunMs: 20 * 60_000,
  pauseMs: 1_000,
  busyPauseMs: 10_000,
  slowMs: 1_000,
  maxMissing: 20,
  maxShare: 0.02,
  minForShare: 5, // below this the share says nothing (one of ten messages is 10%)
  importRows: 200, // so many old messages or waiting history entries: an import is running
  idsPerQuery: 200,
  partRows: 20_000,
  maxItems: 30,
  maxRows: 150_000, // of the whole run, they are held in memory
  maxMissingInAll: 50, // above this, on all numbers together, something general is wrong
  maxWaiting: 2_000,
  waitingMs: 8 * 24 * HOUR, // the live lane gives up after 7 days
  confirmMs: 5 * 60_000,
} as const;

export interface CompareState {
  until: number; // arrival time up to which the last complete run looked
  waiting: string[]; // messages to look at again: on their way then, put back, or held by an import
}
export interface CompareIndexRow {
  id: string;
  instanceId: string;
  key: any;
  messageType: string;
  messageTimestamp: number;
  chatwootMessageId: number | null;
  chatwootInboxId: number | null;
}
export interface DailyCompareDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  mode(): Promise<DailyCompareMode>;
  state(): Promise<CompareState | null>;
  saveState(state: CompareState): Promise<void>;
  busy(): Promise<boolean>;
  routes(): Promise<NativeGapRoute[]>;
  notConnected(): Promise<string[]>; // numbers without Chatwoot
  linkOf(instanceId: string): Promise<NumberLink | null>;
  inboxOf(provider: NativeGapRoute['provider']): Promise<number | null>; // by its name, as everywhere in EVO
  /** Light rows by arrival: no message contents. */
  index(from: number, until: number, limit: number): Promise<CompareIndexRow[]>;
  indexOf(ids: string[]): Promise<CompareIndexRow[]>;
  bodies(ids: string[]): Promise<NativeGapRow[]>;
  ledger(ids: string[]): Promise<RecoveryRow[]>;
  waitingHistory(instanceId: string): Promise<number>;
  outboundIds(instanceId: string, whatsappIds: string[]): Promise<string[]>;
  chatwootMessageIds(ids: number[]): Promise<Set<number>>;
  chatwootSources(inboxId: number, whatsappIds: string[]): Promise<Set<string>>; // the ids that are there, without WAID:
  chatOf(instanceId: string, peer: string): Promise<number | null>;
  gaps: NativeGapWriter;
  recovery: RecoveryWriter;
  report(event: string, data: Record<string, unknown>): void;
}

interface Found {
  identity: string;
  rows: CompareIndexRow[];
  peer: string;
  fromMe: boolean;
  timestampMs: number;
}
interface Item {
  found: Found;
  reason: string;
}
class Stop extends Error {}
/** What the comparison of one number found; nothing is written yet. */
interface Plan {
  route: NativeGapRoute;
  inboxId: number | null;
  checked: number;
  old: number;
  before: number; // sent before the first connection of a number without import
  notShown: number;
  onlyLinkMissing: number;
  waiting: string[];
  again: string[]; // looked at again the next night, with the waiting ones
  missing: Found[];
  unusual: Item[];
  gaps: NativeGapCandidate[];
  retries: RecoveryRow[];
  held: string | null;
  handedOver: string[];
}

const rowIds = (list: Found[]) => list.flatMap((found) => found.rows.map((row) => row.id));
const keyOk = (key: any) =>
  typeof key?.id === 'string' && typeof key?.remoteJid === 'string' && typeof key?.fromMe === 'boolean';

export async function runDailyCompare(deps: DailyCompareDeps, limits: typeof DAILY_COMPARE = DAILY_COMPARE) {
  const started = deps.now();
  const until = started - limits.settleMs;
  let slow = 0;
  let queries = 0;
  const mode = async () => {
    const now = await deps.mode();
    if (now === 'off') throw new Stop('switched_off');
    return now;
  };
  // One read at a time, with a pause; gives way while the database is busy.
  const ask = async <R>(read: () => Promise<R>): Promise<R> => {
    for (;;) {
      await mode();
      if (deps.now() - started > limits.maxRunMs) throw new Stop('time_limit');
      if (!(await deps.busy())) break;
      await deps.sleep(limits.busyPauseMs);
    }
    const from = deps.now();
    const result = await read();
    queries++;
    if (deps.now() - from > limits.slowMs && ++slow > 1) throw new Stop('database_slow');
    await deps.sleep(limits.pauseMs);
    return result;
  };
  const slices = async <K, R>(list: K[], read: (part: K[]) => Promise<Iterable<R>>): Promise<R[]> => {
    const out: R[] = [];
    for (let i = 0; i < list.length; i += limits.idsPerQuery)
      for (const value of await ask(() => read(list.slice(i, i + limits.idsPerQuery)))) out.push(value);
    return out;
  };

  const plans: Plan[] = [];
  const totals = { numbers: 0, checked: 0, missing: 0, waiting: 0, notShown: 0, handedOver: 0, putBack: 0, unusual: 0 };
  let stopped: string | null = null;
  let complete = false;
  let dropped = 0; // waiting, but too many to look at again
  const skipped: { number: string; reason: string }[] = [];
  try {
    const last = await deps.state();
    const since = Math.max(
      until - limits.catchUpMs,
      last === null ? until - limits.windowMs : Math.min(last.until, until),
    );
    const carried = new Set(last?.waiting ?? []);
    const byInstance = new Map<string, CompareIndexRow[]>();
    const seen = new Set<string>();
    const add = (rows: CompareIndexRow[]) => {
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        const list = byInstance.get(row.instanceId);
        if (list) list.push(row);
        else byInstance.set(row.instanceId, [row]);
      }
      if (seen.size > limits.maxRows) throw new Stop('too_many_messages');
    };
    for (let from = since; from < until; from += limits.partMs) {
      const rows = await ask(() => deps.index(from, Math.min(from + limits.partMs, until), limits.partRows));
      if (rows.length >= limits.partRows) throw new Stop('too_many_messages');
      add(rows);
    }
    add(await slices([...carried], (part) => deps.indexOf(part)));
    for (const route of await ask(() => deps.routes())) {
      if (!route.provider.enabled) {
        skipped.push({ number: route.instanceName, reason: 'chatwoot_off' });
        continue;
      }
      const rows = byInstance.get(route.instanceId) ?? [];
      plans.push(await compareNumber(deps, limits, route, rows, since, carried, ask, slices));
    }
    for (const number of await ask(() => deps.notConnected())) skipped.push({ number, reason: 'no_chatwoot' });

    // Only now, with all numbers compared, is it clear whether something general is wrong.
    const toWrite = (plan: Plan) => (plan.held ? 0 : plan.gaps.length + plan.retries.length);
    if (plans.reduce((sum, plan) => sum + toWrite(plan), 0) > limits.maxMissingInAll)
      for (const plan of plans) if (toWrite(plan)) plan.held = 'too_many_in_all';
    for (const plan of plans) if (toWrite(plan) && (await mode()) === 'repair') await handOver(deps, plan);
    complete = true;
  } catch (error) {
    if (!(error instanceof Stop)) {
      deps.report('chatwoot_daily_compare_failed', { errorClass: (error as Error)?.name || 'Error', queries });
      return { ...totals, stopped: 'failed' };
    }
    stopped = error.message;
  }

  // The chat numbers are a help for the reader: when the time is over, the report goes out without them.
  let canAsk = stopped === null;
  const chatOf = async (route: NativeGapRoute, peer: string) => {
    if (!canAsk) return null;
    try {
      return await ask(() => deps.chatOf(route.instanceId, peer));
    } catch {
      canAsk = false;
      return null;
    }
  };
  for (const plan of plans) {
    const unusual = await reportNumber(deps, limits, plan, chatOf);
    totals.numbers++;
    totals.checked += plan.checked;
    totals.missing += plan.missing.length;
    totals.waiting += plan.waiting.length;
    totals.notShown += plan.notShown;
    totals.handedOver += plan.handedOver.length;
    totals.unusual += unusual;
  }
  const handed = plans.flatMap((plan) => plan.handedOver);
  try {
    if (handed.length) totals.putBack = await confirmHandedOver(deps, limits, handed);
    if (complete) {
      // On its way: it may fail after tonight, so the next run looks at it again.
      const young = arrivalBound(started - limits.waitingMs);
      const waiting = plans.flatMap((plan) => [...plan.waiting, ...plan.again]).filter((id) => id >= young);
      await deps.saveState({ until, waiting: waiting.sort().slice(-limits.maxWaiting) });
      dropped = Math.max(0, waiting.length - limits.maxWaiting);
    }
  } catch (error) {
    deps.report('chatwoot_daily_compare_failed', { errorClass: (error as Error)?.name || 'Error', queries });
    return { ...totals, stopped: 'failed' };
  }
  deps.report('chatwoot_daily_compare_done', {
    ...totals,
    skipped,
    stopped,
    dropped,
    queries,
    ms: deps.now() - started,
  });
  return { ...totals, stopped };
}

async function handOver(deps: DailyCompareDeps, plan: Plan) {
  const at = new Date(deps.now());
  try {
    if (plan.gaps.length) {
      await applyNativeGaps({ selected: plan.gaps, skip: [] } as any, deps.gaps, at);
      plan.handedOver.push(...plan.gaps.map((gap) => gap.identity));
    }
    for (const [index, row] of plan.retries.entries())
      if (await deps.recovery.requeue(row, 'history_pending', new Date(at.getTime() + index * 10), at))
        plan.handedOver.push(row.id);
  } finally {
    // At once, so that a run that breaks off later still says what it wrote.
    const { instanceName: number } = plan.route;
    deps.report('chatwoot_daily_compare_handed_over', { number, count: plan.handedOver.length });
  }
  // All of them, also an entry that changed meanwhile and so was not taken.
  const tried = new Set([...plan.gaps.map((gap) => gap.identity), ...plan.retries.map((row) => row.id)]);
  plan.again.push(...rowIds(plan.missing.filter((found) => tried.has(found.identity))));
}

async function compareNumber(
  deps: DailyCompareDeps,
  limits: typeof DAILY_COMPARE,
  route: NativeGapRoute,
  rows: CompareIndexRow[],
  since: number,
  carried: Set<string>,
  ask: <R>(read: () => Promise<R>) => Promise<R>,
  slices: <K, R>(list: K[], read: (part: K[]) => Promise<Iterable<R>>) => Promise<R[]>,
): Promise<Plan> {
  const groups = new Map<string, Found>();
  // Without the import only what came after the first connection counts; with it, as before, everything of these days.
  const imports = importDays(route.provider) > 0;
  const link = imports ? null : await deps.linkOf(route.instanceId);
  const verdict = (row: CompareIndexRow) =>
    imports ? 'import' : lateVerdict(route.provider, link, row.messageTimestamp, deps.now() / 1000);
  let old = 0;
  let before = 0;
  let inbox: { id: number; at: number } | null = null;
  for (const row of rows) {
    if (row.chatwootInboxId && (!inbox || row.messageTimestamp > inbox.at))
      inbox = { id: row.chatwootInboxId, at: row.messageTimestamp };
    if (!keyOk(row.key)) continue;
    if (verdict(row) === 'before_first_connection') {
      before++;
      continue;
    }
    // Stored now, sent long ago: the phone's old history, not a message of this day.
    if (row.messageTimestamp * 1000 < since - limits.windowMs && !carried.has(row.id) && verdict(row) === 'import') {
      old++;
      continue;
    }
    const identity = inboundDeliveryId(route.instanceId, row);
    const found = groups.get(identity);
    if (found) {
      found.rows.push(row);
      found.timestampMs = Math.min(found.timestampMs, row.messageTimestamp * 1000);
    } else
      groups.set(identity, {
        identity,
        rows: [row],
        peer: row.key.remoteJid,
        fromMe: row.key.fromMe,
        timestampMs: row.messageTimestamp * 1000,
      });
  }
  const all = [...groups.values()];
  const linked = all.filter((found) => found.rows.some((row) => row.chatwootMessageId !== null));
  const open = all.filter(
    (found) =>
      found.rows.every((row) => row.chatwootMessageId === null) &&
      found.rows.some((row) => row.messageType !== 'reactionMessage'),
  );
  const unusual: Item[] = [];

  // EVO knows a Chatwoot message: is it still there? Report only, see above.
  const idOf = (found: Found) => found.rows.find((row) => row.chatwootMessageId !== null)!.chatwootMessageId!;
  const there = new Set(await slices(linked.map(idOf), (part) => deps.chatwootMessageIds(part)));
  for (const found of linked) if (!there.has(idOf(found))) unusual.push({ found, reason: 'gone_in_chatwoot' });

  const ledger = new Map(
    (
      await slices(
        open.map((found) => found.identity),
        (part) => deps.ledger(part),
      )
    ).map((row) => [row.id, row]),
  );
  const isFailed = (found: Found) => ledger.get(found.identity)?.state === 'failed';
  const isWaiting = (found: Found) => ['pending', 'history_pending'].includes(ledger.get(found.identity)?.state ?? '');
  const waiting = open.filter(isWaiting);
  const unknown = open.filter((found) => !ledger.has(found.identity) || isFailed(found));
  const bodies = new Map(
    (
      await slices(
        unknown.flatMap((found) => found.rows.map((row) => row.id)),
        (part) => deps.bodies(part),
      )
    ).map((row) => [row.id, row]),
  );
  const ours = unknown.filter((found) => found.fromMe).map((found) => found.rows[0].key.id as string);
  const outbound = new Set(await slices(ours, (part) => deps.outboundIds(route.instanceId, part)));

  let notShown = 0;
  let candidates: { found: Found; native: NativeGapRow[]; blocked?: string }[] = [];
  for (const found of unknown) {
    const native = found.rows.map((row) => bodies.get(row.id)).filter((row): row is NativeGapRow => !!row);
    // Changed since the first read, or a message written in Chatwoot: its sender looks after it.
    if (native.length !== found.rows.length || outbound.has(found.rows[0].key.id)) continue;
    const prediction = predictNativeGap(native, route);
    if (prediction === 'enqueue_history') candidates.push({ found, native });
    else if (prediction === 'blocked_ambiguous') candidates.push({ found, native, blocked: 'several_copies' });
    else notShown++;
  }
  // A quiet number: none of its messages in this time has a link to read the inbox from.
  if (candidates.length && !inbox) {
    const id = await ask(() => deps.inboxOf(route.provider));
    if (id !== null) inbox = { id, at: 0 };
  }
  if (candidates.length && !inbox) {
    unusual.push(...candidates.map(({ found }) => ({ found, reason: 'inbox_unknown' })));
    candidates = [];
  }
  const sources = new Set(
    await slices(
      candidates.map(({ found }) => found.rows[0].key.id as string),
      (part) => deps.chatwootSources(inbox!.id, part),
    ),
  );
  // Only the link is missing in EVO; the message itself is in Chatwoot.
  const missing = candidates.filter(({ found }) => !sources.has(found.rows[0].key.id));
  const present = candidates.length - missing.length;

  const importing =
    old >= limits.importRows ||
    (missing.length > 0 && (await ask(() => deps.waitingHistory(route.instanceId))) >= limits.importRows);
  const tooMany =
    missing.length > limits.maxMissing ||
    (missing.length > limits.minForShare && missing.length > all.length * limits.maxShare);
  const held = importing ? 'import_running' : tooMany ? 'too_many_missing' : null;

  // A day later and still on its way: it may be stuck. During an import waiting is normal.
  if (!importing)
    for (const found of waiting)
      if (found.rows.some((row) => carried.has(row.id))) unusual.push({ found, reason: 'still_waiting' });

  const gaps: NativeGapCandidate[] = [];
  const retries: RecoveryRow[] = [];
  for (const { found, native, blocked } of missing) {
    const row = ledger.get(found.identity);
    if (blocked) unusual.push({ found, reason: blocked });
    else if (found.rows.every((item) => verdict(item) === 'edge'))
      unusual.push({ found, reason: link ? 'older_than_the_break' : 'first_connection_unknown' });
    else if (!row) {
      const source = nativeGapSource(native)!;
      gaps.push({
        route,
        identity: found.identity,
        peer: found.peer,
        fromMe: found.fromMe,
        messageType: source.messageType,
        timestampMs: found.timestampMs,
        prediction: 'enqueue_history',
        source,
      });
    }
    // The silent way had its turn already: one more try would end the same.
    else if (row.result?.lane === 'history') unusual.push({ found, reason: row.lastErrorClass || 'failed' });
    else {
      const prediction = predictRecovery(row, 'history', native, native.length);
      if (prediction === 'deliver') retries.push(row);
      else unusual.push({ found, reason: prediction });
    }
  }

  gaps.sort((a, b) => a.timestampMs - b.timestampMs || a.identity.localeCompare(b.identity));
  return {
    route,
    inboxId: inbox?.id ?? null,
    checked: all.length,
    old,
    before,
    notShown,
    onlyLinkMissing: present,
    waiting: rowIds(waiting),
    again: importing ? rowIds(missing.map(({ found }) => found)) : [], // not put back only because of the import
    missing: missing.map(({ found }) => found),
    unusual,
    gaps,
    retries,
    held,
    handedOver: [],
  };
}

/** What a person should look at: number, chat and time are enough to find it. */
async function reportNumber(
  deps: DailyCompareDeps,
  limits: typeof DAILY_COMPARE,
  plan: Plan,
  chatOf: (route: NativeGapRoute, peer: string) => Promise<number | null>,
) {
  const named = new Set([...plan.unusual.map((item) => item.found.identity), ...plan.handedOver]);
  const items: Item[] = [
    ...plan.unusual,
    ...plan.missing
      .filter((found) => !named.has(found.identity))
      .map((found) => ({ found, reason: plan.held ?? 'missing' })),
  ];
  const chats = new Map<string, number | null>();
  const shown = [];
  for (const { found, reason } of items.slice(0, limits.maxItems)) {
    if (!chats.has(found.peer)) chats.set(found.peer, await chatOf(plan.route, found.peer));
    shown.push({
      chat: chats.get(found.peer),
      at: new Date(found.timestampMs).toISOString().slice(0, 16) + 'Z',
      from: found.fromMe ? 'ours' : 'client',
      type: found.rows.find((row) => row.messageType !== 'reactionMessage')?.messageType,
      reason,
    });
  }
  deps.report('chatwoot_daily_compare', {
    number: plan.route.instanceName,
    inboxId: plan.inboxId,
    checked: plan.checked,
    missing: plan.missing.length,
    missingFromClients: plan.missing.filter((found) => !found.fromMe).length,
    handedOver: plan.handedOver.length,
    onlyLinkMissing: plan.onlyLinkMissing,
    waiting: plan.waiting.length,
    notShown: plan.notShown,
    old: plan.old,
    beforeFirstConnection: plan.before,
    held: plan.held,
    unusual: items.length,
    items: shown,
  });
  return items.length;
}

/** Looks a few minutes whether the history lane delivered; the next run looks at all of them again. */
async function confirmHandedOver(deps: DailyCompareDeps, limits: typeof DAILY_COMPARE, handed: string[]) {
  const end = deps.now() + limits.confirmMs;
  for (;;) {
    let confirmed = 0;
    let waiting = 0;
    for (let i = 0; i < handed.length; i += limits.idsPerQuery) {
      const rows = await deps.ledger(handed.slice(i, i + limits.idsPerQuery));
      confirmed += rows.filter((row) => row.state === 'confirmed').length;
      waiting += rows.filter((row) => ['pending', 'history_pending'].includes(row.state)).length;
    }
    if (!waiting || deps.now() >= end) return confirmed;
    await deps.sleep(15_000);
  }
}

export const isCompareState = (value: any): value is CompareState =>
  Number.isSafeInteger(value?.until) &&
  Array.isArray(value.waiting) &&
  value.waiting.every((id: unknown) => typeof id === 'string');

export const isDailyCompareMode = (value: unknown): value is DailyCompareMode =>
  value === 'report' || value === 'repair' || value === 'off';

/** Milliseconds until the next hh:mm UTC. */
export function msUntil(time: string, now: number): number {
  const [hours, minutes] = /^([01]\d|2[0-3]):([0-5]\d)$/.test(time) ? time.split(':').map(Number) : [18, 0];
  const at = new Date(now);
  const next = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), hours, minutes);
  return next > now ? next - now : next + 24 * HOUR - now;
}

/** Message ids are cuids: they start with the time of arrival, so the primary key serves a time range. */
export const arrivalBound = (ms: number) => 'c' + Math.floor(ms).toString(36);

type Pool = { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> };
/** The reads. EVO's tables through Prisma, Chatwoot's through the importer's pool; every one by index. */
export function dailyCompareReads(prisma: any, chatwoot: () => Pool) {
  return {
    index: (from: number, until: number, limit: number): Promise<CompareIndexRow[]> =>
      prisma.$queryRawUnsafe(
        `SELECT id, "instanceId", key, "messageType", "messageTimestamp", "chatwootMessageId", "chatwootInboxId"
           FROM "Message" WHERE id >= $1 AND id < $2 AND key->>'remoteJid' <> 'status@broadcast' LIMIT $3::int`,
        arrivalBound(from),
        arrivalBound(until),
        limit,
      ),
    indexOf: (ids: string[]): Promise<CompareIndexRow[]> =>
      prisma.$queryRawUnsafe(
        `SELECT id, "instanceId", key, "messageType", "messageTimestamp", "chatwootMessageId", "chatwootInboxId"
           FROM "Message" WHERE id = ANY($1::text[])`,
        ids,
      ),
    ledger: (ids: string[]): Promise<RecoveryRow[]> =>
      ids.length ? prisma.chatwootInboundDelivery.findMany({ where: { id: { in: ids } } }) : Promise.resolve([]),
    waitingHistory: (instanceId: string): Promise<number> =>
      prisma.chatwootInboundDelivery.count({ where: { state: 'history_pending', instanceId } }),
    async chatOf(instanceId: string, peer: string): Promise<number | null> {
      const rows = await prisma.$queryRawUnsafe(
        `SELECT "chatwootConversationId" chat FROM "Message"
          WHERE "instanceId" = $1 AND key->>'remoteJid' = $2 AND "chatwootConversationId" IS NOT NULL
          ORDER BY "messageTimestamp" DESC LIMIT 1`,
        instanceId,
        peer,
      );
      return rows[0]?.chat ?? null;
    },
    async inboxOf(provider: NativeGapRoute['provider']): Promise<number | null> {
      const { rows } = await chatwoot().query('SELECT id FROM inboxes WHERE account_id = $1 AND name = $2 LIMIT 2', [
        Number(provider.accountId),
        provider.nameInbox,
      ]);
      return rows.length === 1 ? Number(rows[0].id) : null;
    },
    async chatwootMessageIds(ids: number[]) {
      const { rows } = await chatwoot().query('SELECT id FROM messages WHERE id = ANY($1::bigint[])', [ids]);
      return new Set(rows.map((row) => Number(row.id)));
    },
    // Any session of the server that waits for a lock, or many at work. A role that may not see the
    // others gets no state for them: then only the time of the own reads counts.
    async busy() {
      const { rows } = await chatwoot().query(
        `SELECT count(*) FILTER (WHERE state = 'active')::int active, count(*) FILTER (WHERE wait_event_type = 'Lock')::int waiting
           FROM pg_stat_activity WHERE pid <> pg_backend_pid()`,
      );
      return rows[0].active > 10 || rows[0].waiting > 0;
    },
  };
}
