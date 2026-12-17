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

// Once a night: are the messages that EVO stored also in Chatwoot? What is missing
// goes to the history lane (silent, original time; it reads Chatwoot's owner of the
// WhatsApp id first, so nothing is written twice). Reports counts and, for what needs
// a person, number, chat and time. Never texts, names, phone numbers or WhatsApp ids.
//
// Not put back on purpose: a message that had a Chatwoot id and is gone there (somebody
// may have deleted the chat), and everything of a number with too many missing messages.

export type DailyCompareMode = 'off' | 'report' | 'repair';
export const DAILY_COMPARE_KEY = 'chatwoot:dailyCompare';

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
  confirmMs: 5 * 60_000,
} as const;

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
  checkpoint(): Promise<number | null>; // arrival time up to which the last complete run looked
  saveCheckpoint(until: number): Promise<void>;
  busy(): Promise<boolean>;
  routes(): Promise<NativeGapRoute[]>;
  /** Light rows by arrival: no message contents. */
  index(from: number, until: number, limit: number): Promise<CompareIndexRow[]>;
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

  const totals = { numbers: 0, checked: 0, missing: 0, handedOver: 0, putBack: 0, unusual: 0 };
  const handed: { id: string; number: string }[] = [];
  let stopped: string | null = null;
  try {
    await mode();
    const last = await deps.checkpoint();
    const since = Math.max(until - limits.catchUpMs, last === null ? until - limits.windowMs : Math.min(last, until));
    const byInstance = new Map<string, CompareIndexRow[]>();
    for (let from = since; from < until; from += limits.partMs) {
      const rows = await ask(() => deps.index(from, Math.min(from + limits.partMs, until), limits.partRows));
      if (rows.length >= limits.partRows) throw new Stop('too_many_messages');
      for (const row of rows) {
        const list = byInstance.get(row.instanceId);
        if (list) list.push(row);
        else byInstance.set(row.instanceId, [row]);
      }
    }
    const routes = (await ask(() => deps.routes())).filter(
      ({ provider }) => provider.enabled && provider.importMessages,
    );
    for (const route of routes) {
      const current = await mode();
      const rows = byInstance.get(route.instanceId) ?? [];
      const result = await compareNumber(deps, limits, route, rows, since, current, ask, slices);
      totals.numbers++;
      totals.checked += result.checked;
      totals.missing += result.missing;
      totals.handedOver += result.handedOver.length;
      totals.unusual += result.unusual;
      handed.push(...result.handedOver.map((id) => ({ id, number: route.instanceName })));
    }
    if (handed.length) totals.putBack = await confirmHandedOver(deps, limits, handed);
    await deps.saveCheckpoint(until);
  } catch (error) {
    if (!(error instanceof Stop)) {
      deps.report('chatwoot_daily_compare_failed', { errorClass: (error as Error)?.name || 'Error', queries });
      return { ...totals, stopped: 'failed' };
    }
    stopped = error.message;
  }
  deps.report('chatwoot_daily_compare_done', { ...totals, stopped, queries, ms: deps.now() - started });
  return { ...totals, stopped };
}

async function compareNumber(
  deps: DailyCompareDeps,
  limits: typeof DAILY_COMPARE,
  route: NativeGapRoute,
  rows: CompareIndexRow[],
  since: number,
  mode: DailyCompareMode,
  ask: <R>(read: () => Promise<R>) => Promise<R>,
  slices: <K, R>(list: K[], read: (part: K[]) => Promise<Iterable<R>>) => Promise<R[]>,
) {
  const groups = new Map<string, Found>();
  let old = 0;
  let inbox: { id: number; at: number } | null = null;
  for (const row of rows) {
    if (row.chatwootInboxId && (!inbox || row.messageTimestamp > inbox.at))
      inbox = { id: row.chatwootInboxId, at: row.messageTimestamp };
    if (!keyOk(row.key)) continue;
    // Stored now, sent long ago: the phone's old history, not a message of this day.
    if (row.messageTimestamp * 1000 < since - limits.windowMs) {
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

  const gaps: NativeGapCandidate[] = [];
  const retries: RecoveryRow[] = [];
  for (const { found, native, blocked } of missing) {
    const row = ledger.get(found.identity);
    if (blocked) unusual.push({ found, reason: blocked });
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

  const handedOver: string[] = [];
  if (mode === 'repair' && !held) {
    gaps.sort((a, b) => a.timestampMs - b.timestampMs || a.identity.localeCompare(b.identity));
    const at = new Date(deps.now());
    if (gaps.length) {
      await applyNativeGaps({ selected: gaps, skip: [] } as any, deps.gaps, at);
      handedOver.push(...gaps.map((gap) => gap.identity));
    }
    for (const [index, row] of retries.entries())
      if (await deps.recovery.requeue(row, 'history_pending', new Date(at.getTime() + index * 10), at))
        handedOver.push(row.id);
  }

  // What a person should look at: number, chat and time are enough to find it.
  const items = [
    ...unusual,
    ...(held || mode === 'report'
      ? missing
          .filter(({ found }) => !unusual.some((item) => item.found === found))
          .map(({ found }) => ({ found, reason: held ?? 'missing' }))
      : []),
  ];
  const shown = [];
  for (const { found, reason } of items.slice(0, limits.maxItems))
    shown.push({
      chat: await ask(() => deps.chatOf(route.instanceId, found.peer)),
      at: new Date(found.timestampMs).toISOString().slice(0, 16) + 'Z',
      from: found.fromMe ? 'ours' : 'client',
      type: found.rows.find((row) => row.messageType !== 'reactionMessage')?.messageType,
      reason,
    });
  deps.report('chatwoot_daily_compare', {
    number: route.instanceName,
    inboxId: inbox?.id ?? null,
    mode,
    checked: all.length,
    missing: missing.length,
    missingFromClients: missing.filter(({ found }) => !found.fromMe).length,
    handedOver: handedOver.length,
    onlyLinkMissing: present,
    waiting: waiting.length,
    notShown,
    old,
    held,
    unusual: items.length,
    items: shown,
  });
  return { checked: all.length, missing: missing.length, handedOver, unusual: items.length };
}

/** Looks a few minutes whether the history lane delivered; what did not work is reported tomorrow as failed. */
async function confirmHandedOver(
  deps: DailyCompareDeps,
  limits: typeof DAILY_COMPARE,
  handed: { id: string; number: string }[],
) {
  const end = deps.now() + limits.confirmMs;
  for (;;) {
    let confirmed = 0;
    let waiting = 0;
    for (let i = 0; i < handed.length; i += limits.idsPerQuery) {
      const rows = await deps.ledger(handed.slice(i, i + limits.idsPerQuery).map(({ id }) => id));
      confirmed += rows.filter((row) => row.state === 'confirmed').length;
      waiting += rows.filter((row) => ['pending', 'history_pending'].includes(row.state)).length;
    }
    if (!waiting || deps.now() >= end) return confirmed;
    await deps.sleep(15_000);
  }
}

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
