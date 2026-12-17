import { createHash, randomUUID } from 'node:crypto';

import { BUS_REPUBLISH_AFTER_MS, INBOUND_BUS_PUBLISHED } from './chatwoot-bus';
import { kindArrivedSoon, MESSAGE_KINDS, messageKindText } from './chatwoot-message-kinds';

export type InboundPayload = Record<string, any>;
export type InboundAck = { id: number; inbox_id: number; conversation_id: number };
export interface InboundDelivery {
  id: string;
  instanceId: string;
  instanceName: string;
  providerId: string;
  providerFingerprint: string;
  accountId: number;
  inboxId: number | null;
  peer: string;
  sourceId: string;
  fromMe: boolean;
  payload: InboundPayload;
  payloadHash: string;
  state: string;
  attempts: number;
  nextAttemptAt: Date;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  result: InboundAck | null;
  lastErrorClass?: string | null;
  createdAt?: Date;
}
export interface InboundStore {
  enqueue(item: InboundDelivery): Promise<InboundDelivery>;
  due(now: Date, limit: number): Promise<InboundDelivery[]>;
  claim(id: string, owner: string, now: Date, until: Date): Promise<boolean>;
  renew(id: string, owner: string, until: Date): Promise<boolean>;
  finish(id: string, owner: string, ack: InboundAck): Promise<boolean>;
  defer(id: string, owner: string, errorClass: string, until: Date): Promise<void>;
  // Bring deferred rows whose last error is one of `errorClasses` forward to `now`.
  // One bounded UPDATE, used once when the receiver answers again after an outage.
  advance?(errorClasses: string[], now: Date): Promise<number>;
  // Terminal, visible end state: the row leaves the retry lanes with its reason kept.
  // The lane is kept so recovery can requeue a closed row into its original lane.
  fail(
    id: string,
    owner: string,
    state: InboundTerminalState,
    errorClass: string,
    lane?: InboundLane,
    reason?: InboundTerminalReason,
  ): Promise<boolean>;
}
// already_present: the receiver inbox owns this source; it is never POSTed again.
export type InboundTerminalState = 'failed' | 'ignored' | 'already_present';
export type InboundLane = 'live' | 'history';
// Why a retryable row was closed: its age passed the failure cap, or (history
// lane) it used up its attempts. Kept in the row result and in the event.
export type InboundTerminalReason = 'age_exceeded' | 'attempts_exhausted';
export const INBOUND_ACTIVE_STATES = ['pending', 'history_pending'] as const;

// Bounded retry: quick retries for transient receiver errors, then a slow
// steady cadence until the failure cap moves the row to a terminal state.
export const INBOUND_RETRY_SCHEDULE_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
export const INBOUND_RETRY_STEADY_MS = 300_000;
export const INBOUND_FAIL_AFTER_MS = 24 * 60 * 60 * 1000;
// Transport failures of the receiver itself (Chatwoot 5xx/unreachable while it
// deploys). After the first confirmed delivery that follows one, rows deferred
// for this reason are retried at once instead of waiting their 5-minute step.
export const INBOUND_RECEIVER_OUTAGE_ERRORS = ['AxiosError'];
export function inboundRetryDelayMs(attempts: number): number {
  const index = Math.max(0, Math.trunc(attempts) - 1);
  return INBOUND_RETRY_SCHEDULE_MS[index] ?? INBOUND_RETRY_STEADY_MS;
}
// History lane: a row that keeps failing is closed after this many attempts
// (receiver outages excluded), so it can never hold the lane for days.
export const INBOUND_HISTORY_MAX_ATTEMPTS = 12;
export const INBOUND_HISTORY_RETRY_MAX_MS = 3_600_000;
// History retries back off past the steady step: 5, 10, 20, 40, then 60 min.
export function inboundHistoryRetryDelayMs(attempts: number): number {
  const quick = Math.max(0, Math.trunc(attempts) - 1);
  if (quick < INBOUND_RETRY_SCHEDULE_MS.length) return INBOUND_RETRY_SCHEDULE_MS[quick];
  const doublings = quick - INBOUND_RETRY_SCHEDULE_MS.length;
  return Math.min(INBOUND_HISTORY_RETRY_MAX_MS, INBOUND_RETRY_STEADY_MS * 2 ** Math.min(doublings, 10));
}

// Message types Chatwoot cannot render (owner decision 2026-11-11): they are
// not delivered. Since 2026-12-17 the MESSAGE_KINDS are shown as text; whoever
// makes a history entry takes them only when they arrived within a day
// (kindArrivedSoon), so that an import brings back nothing old by itself.
// The row is closed at once as ignored with this reason, never
// retried, so it holds no slot and never shows up as a failure.
export const INBOUND_UNSUPPORTED_TYPES: ReadonlySet<string> = new Set([
  'lottieStickerMessage',
  'buttonsMessage',
  'templateMessage',
  'interactiveMessage',
  'listMessage',
  'pollCreationMessage',
  'pollCreationMessageV2',
  'pollCreationMessageV3',
  'productMessage',
  'orderMessage',
  'eventMessage',
]);
export const INBOUND_UNSUPPORTED_SKIPPED = 'InboundUnsupportedTypeSkipped';

export function inboundTypeSkipped(item: { payload: any }): boolean {
  const type = item.payload?.messageType;
  return INBOUND_UNSUPPORTED_TYPES.has(type) && !MESSAGE_KINDS.has(type);
}

/** A kind that the recovery tools and the nightly comparison leave alone: never shown, or old when it arrived. */
export function inboundTypeUnsupported(body: Record<string, any>, arrivedMs: number): boolean {
  if (messageKindText(body.message) === undefined) return INBOUND_UNSUPPORTED_TYPES.has(body.messageType);
  return body.status === 'EDITED' || !kindArrivedSoon(body.messageTimestamp, arrivedMs);
}

// Errors that cannot change by retrying the same frozen source. The row is
// closed immediately with its reason instead of retrying for a day.
const terminalErrors: Record<string, InboundTerminalState> = {
  InboundTransportOnly: 'ignored',
  [INBOUND_UNSUPPORTED_SKIPPED]: 'ignored',
  InboundReceiverPresentUnverified: 'already_present',
  InboundHistoryRouteIgnored: 'ignored',
  InboundPayloadTooLarge: 'failed',
  InboundStoredSourceChanged: 'failed',
  InboundIdentityUnavailable: 'failed',
};

// Error text for operators: long digit runs (phones, ids, timestamps) masked,
// URLs reduced to their path shape, capped. Never the payload.
export function inboundErrorDetail(error: unknown): string | undefined {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!text) return undefined;
  return text
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/\d{5,}/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export function inboundChatKey(item: Pick<InboundDelivery, 'instanceId' | 'peer'>): string {
  return item.instanceId + '|' + item.peer;
}

function providerTimestampMs(payload: InboundPayload): number | null {
  const value = payload?.messageTimestamp;
  const seconds =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value)
        : value && typeof value === 'object' && Number.isFinite(value.low)
          ? (value.high || 0) * 4294967296 + (value.low >>> 0)
          : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

export interface InboundQueueOptions {
  concurrency?: number;
  failAfterMs?: number;
  historyMaxAttempts?: number;
  latencyReportMs?: number;
}

// Hash only native source fields; CW back-pointers and delivery receipts are not source content.
// `plain`: the body is already plain JSON (e.g. canonicalInboundBody output or a
// row read back from the ledger), so the JSON round trip that flattens Buffers and
// toJSON objects is skipped. The digest is the same either way.
export function inboundPayloadHash(body: InboundPayload, plain = false): string {
  const source = Object.fromEntries(
    ['key', 'message', 'messageType', 'messageTimestamp', 'contextInfo', 'participant', 'pushName'].map((k) => [
      k,
      body[k] ?? null,
    ]),
  );
  // Match the ledger/native JSON representation, including installed SDK Buffer/toJSON fields.
  const stable = (v: any): any =>
    Array.isArray(v)
      ? v.map(stable)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, stable(v[k])]),
          )
        : v;
  return createHash('sha256')
    .update(JSON.stringify(stable(plain ? source : JSON.parse(JSON.stringify(source)))))
    .digest('hex');
}

// The database gives a number with many digits (the coordinates of a location) back
// with a few changed last bits, so its exact text proves nothing about the source.
// Nine digits are about a tenth of a metre. A body without such numbers keeps its hash.
const roundedNumbers = (value: any): any =>
  Array.isArray(value)
    ? value.map(roundedNumbers)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, roundedNumbers(item)]))
      : typeof value === 'number' && !Number.isSafeInteger(value)
        ? Number(value.toPrecision(9))
        : value;

/** Hash of a frozen ledger payload (plain JSON). It survives the round trip through the database. */
export function inboundLedgerHash(payload: InboundPayload): string {
  return inboundPayloadHash(roundedNumbers(payload), true);
}

/** Is the stored payload still the one that was hashed? Also takes the exact hash of older rows. */
export function inboundLedgerPayloadIntact(payload: InboundPayload, payloadHash: string): boolean {
  return inboundLedgerHash(payload) === payloadHash || inboundPayloadHash(payload, true) === payloadHash;
}
// Binds a ledger row to the exact Chatwoot provider configuration it was admitted under.
// Must stay identical to ChatwootService.inboundProviderFingerprint (pinned by a test).
export function inboundProviderFingerprint(provider: {
  id: string;
  instanceId: string;
  accountId: unknown;
  url: unknown;
  nameInbox: unknown;
  number: unknown;
  ignoreJids: unknown;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        provider.id,
        provider.instanceId,
        provider.accountId,
        provider.url,
        provider.nameInbox,
        provider.number,
        provider.ignoreJids,
      ]),
    )
    .digest('hex');
}
export function inboundDeliveryId(instanceId: string, body: InboundPayload): string {
  const { id, remoteJid, fromMe } = body.key ?? {};
  if (
    !instanceId ||
    typeof id !== 'string' ||
    !id ||
    id.length > 100 ||
    typeof remoteJid !== 'string' ||
    remoteJid.length > 100 ||
    typeof fromMe !== 'boolean'
  )
    throw new Error('InboundIdentityUnavailable');
  return createHash('sha256')
    .update(JSON.stringify([instanceId, remoteJid, id, fromMe]))
    .digest('hex');
}

interface LatencyBucket {
  provider: number[];
  queue: number[];
  failed: number;
  // Rows closed because they used up their attempts (history lane).
  exhausted: number;
}
const emptyBucket = (): LatencyBucket => ({ provider: [], queue: [], failed: 0, exhausted: 0 });

export class ChatwootInboundQueue {
  private readonly owner = randomUUID();
  private readonly active = new Map<string, Promise<InboundAck | undefined>>();
  // One in-flight delivery per instance+peer keeps per-chat order; different chats run in parallel.
  private readonly activeChats = new Set<string>();
  private activeHistory = 0;
  private timer: NodeJS.Timeout | null = null;
  private reportTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private filling = false;
  private refill = false;
  private readonly concurrency: number;
  private readonly failAfterMs: number;
  private readonly historyMaxAttempts: number;
  private receiverOutageSeen = false;
  private readonly latencyReportMs: number;
  private latencies: Record<string, LatencyBucket> = {};
  constructor(
    private readonly store: InboundStore,
    private readonly deliver: (item: InboundDelivery) => Promise<InboundAck>,
    private readonly observe: (event: string, fields: Record<string, unknown>) => void = () => {},
    // A fixed delay is only used by tests; production uses the bounded schedule.
    private readonly retryMs?: number,
    private readonly leaseMs = 120_000,
    private readonly now = () => new Date(),
    options: InboundQueueOptions = {},
  ) {
    this.concurrency = Math.max(1, Math.min(32, Math.trunc(options.concurrency ?? 2)));
    this.failAfterMs = Math.max(60_000, options.failAfterMs ?? INBOUND_FAIL_AFTER_MS);
    this.historyMaxAttempts = Math.max(1, Math.trunc(options.historyMaxAttempts ?? INBOUND_HISTORY_MAX_ATTEMPTS));
    this.latencyReportMs = Math.max(1_000, options.latencyReportMs ?? 60_000);
  }

  async submit(item: InboundDelivery): Promise<InboundAck | undefined> {
    // The database commit precedes all receiver reads/writes; no in-memory retry receipt substitutes for it.
    const stored = await this.admit(item);
    if (stored.state === 'confirmed') return stored.result ?? undefined;
    if (stored.state === 'failed' || stored.state === 'ignored' || stored.state === 'already_present') return undefined;
    return this.attempt(stored) ?? Promise.resolve(undefined);
  }
  /** Commits the row to the ledger only. Once this resolves the message survives a crash. */
  admit(item: InboundDelivery): Promise<InboundDelivery> {
    return this.store.enqueue(item);
  }
  /**
   * Delivers an admitted row now, waiting up to `waitMs` for a free slot of this chat
   * instead of leaving it to the 1 s poller. A row the poller already started resolves
   * with that same delivery. Resolves undefined when it could not start in time; the
   * row stays durable and the poller delivers it.
   */
  async deliverAdmitted(stored: InboundDelivery, waitMs = 30_000): Promise<InboundAck | undefined> {
    if (stored.state === 'confirmed') return stored.result ?? undefined;
    if (stored.state !== 'pending' && stored.state !== 'history_pending') return undefined;
    const deadline = Date.now() + Math.max(0, waitMs);
    for (;;) {
      const work = this.attempt(stored);
      if (work) return work;
      const left = deadline - Date.now();
      if (this.stopped || left <= 0) return undefined;
      await this.slotReleased(left);
    }
  }
  private slotWaiters: (() => void)[] = [];
  private slotReleased(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      const waiters = this.slotWaiters;
      function done() {
        clearTimeout(timer);
        const index = waiters.indexOf(done);
        if (index >= 0) waiters.splice(index, 1);
        resolve();
      }
      waiters.push(done);
    });
  }
  private releaseSlotWaiters() {
    const waiters = this.slotWaiters.splice(0);
    for (const wake of waiters) wake();
  }
  // Idle polling backs off 1 s → 2 s → 4 s while nothing is due; any started
  // delivery resets it. Live admissions never wait for the poller (deliverAdmitted).
  static readonly POLL_MIN_MS = 1_000;
  static readonly POLL_MAX_MS = 4_000;
  private pollDelayMs = ChatwootInboundQueue.POLL_MIN_MS;
  private schedulePoll() {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.fill()
        .then((started) => {
          this.pollDelayMs = started.length
            ? ChatwootInboundQueue.POLL_MIN_MS
            : Math.min(ChatwootInboundQueue.POLL_MAX_MS, this.pollDelayMs * 2);
        })
        .catch((e) => this.observe('chatwoot_inbound_poll_failed', { errorClass: e?.name || 'Error' }))
        .finally(() => this.schedulePoll());
    }, this.pollDelayMs);
    this.timer.unref?.();
  }
  start() {
    this.stopped = false;
    if (this.timer) return;
    this.pollDelayMs = ChatwootInboundQueue.POLL_MIN_MS;
    this.schedulePoll();
    this.reportTimer = setInterval(() => this.reportLatency(), this.latencyReportMs);
    this.reportTimer.unref?.();
    this.kick();
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.reportTimer) clearInterval(this.reportTimer);
    this.timer = null;
    this.reportTimer = null;
    this.releaseSlotWaiters();
    await Promise.allSettled([...this.active.values()]);
  }
  // Drains what is due now: fills free slots, waits, and repeats while work was
  // started (tests and manual drains). Deferred rows are not due again here.
  async poll() {
    for (let round = 0; round < 1_000 && !this.stopped; round++) {
      const started = await this.fill();
      if (!started.length) return;
      await Promise.allSettled(started);
    }
  }
  private resumeAfterReceiverOutage() {
    this.receiverOutageSeen = false;
    if (!this.store.advance) return;
    void this.store
      .advance(INBOUND_RECEIVER_OUTAGE_ERRORS, this.now())
      .then((advanced) => {
        if (!advanced) return;
        this.observe('chatwoot_inbound_resumed', { advanced });
        if (!this.stopped) this.kick();
      })
      .catch((e) => this.observe('chatwoot_inbound_resume_failed', { errorClass: e?.name || 'Error' }));
  }
  private kick() {
    void this.fill().catch((e) => this.observe('chatwoot_inbound_poll_failed', { errorClass: e?.name || 'Error' }));
  }
  private async fill(): Promise<Promise<InboundAck | undefined>[]> {
    if (this.stopped) return [];
    if (this.filling) {
      this.refill = true;
      return [];
    }
    this.filling = true;
    const started: Promise<InboundAck | undefined>[] = [];
    try {
      do {
        this.refill = false;
        const free = this.concurrency - this.active.size;
        if (free <= 0) break;
        // Over-fetch so rows of a busy chat do not leave slots idle.
        const items = await this.store.due(this.now(), Math.min(50, free * 4));
        for (const item of items) {
          if (this.stopped || this.active.size >= this.concurrency) break;
          const work = this.attempt(item);
          if (work) started.push(work);
        }
      } while (this.refill && !this.stopped);
    } finally {
      this.filling = false;
    }
    return started;
  }
  private attempt(item: InboundDelivery): Promise<InboundAck | undefined> | undefined {
    const known = this.active.get(item.id);
    if (known) return known;
    // Live submissions and polling share the same slots. Overflow is already
    // committed to the ledger: polling claims it later without holding a lease.
    if (this.stopped || this.active.size >= this.concurrency) return undefined;
    const history = item.state === 'history_pending';
    // Per chat for live order; history additionally holds its instance, since
    // the stored-history importer admits one writer per instance at a time.
    const keys = history ? [inboundChatKey(item), 'history|' + item.instanceId] : [inboundChatKey(item)];
    if (keys.some((key) => this.activeChats.has(key))) return undefined;
    // History never takes the last live slots: live delivery stays ahead of reconnect backlogs.
    if (history && this.activeHistory >= Math.max(1, Math.floor(this.concurrency / 2))) return undefined;
    for (const key of keys) this.activeChats.add(key);
    if (history) this.activeHistory++;
    const work = this.perform(item).finally(() => {
      this.active.delete(item.id);
      for (const key of keys) this.activeChats.delete(key);
      if (history) this.activeHistory--;
      this.releaseSlotWaiters();
      this.pollDelayMs = ChatwootInboundQueue.POLL_MIN_MS;
      if (this.timer && !this.stopped) this.kick();
    });
    this.active.set(item.id, work);
    return work;
  }
  private record(lane: string, providerMs: number | null, queueMs: number | null) {
    const bucket = (this.latencies[lane] ??= emptyBucket());
    if (providerMs !== null && bucket.provider.length < 10_000) bucket.provider.push(providerMs);
    if (queueMs !== null && bucket.queue.length < 10_000) bucket.queue.push(queueMs);
  }
  reportLatency() {
    const windows = this.latencies;
    this.latencies = {};
    for (const [lane, bucket] of Object.entries(windows)) {
      const provider = [...bucket.provider].sort((a, b) => a - b);
      const queue = [...bucket.queue].sort((a, b) => a - b);
      this.observe('chatwoot_inbound_latency', {
        lane,
        confirmed: provider.length,
        failed: bucket.failed,
        exhausted: bucket.exhausted,
        providerP50Ms: provider.length ? percentile(provider, 0.5) : null,
        providerP95Ms: provider.length ? percentile(provider, 0.95) : null,
        queueP50Ms: queue.length ? percentile(queue, 0.5) : null,
        queueP95Ms: queue.length ? percentile(queue, 0.95) : null,
        queueMaxMs: queue.length ? queue[queue.length - 1] : null,
      });
    }
  }
  private async perform(item: InboundDelivery): Promise<InboundAck | undefined> {
    const now = this.now();
    if (this.stopped || !(await this.store.claim(item.id, this.owner, now, new Date(now.getTime() + this.leaseMs))))
      return;
    const attempts = item.attempts + 1;
    const lane: InboundLane = item.state === 'history_pending' ? 'history' : 'live';
    let lost = false;
    let renewing = false;
    const heartbeat = setInterval(
      () => {
        if (renewing) return;
        renewing = true;
        void this.store
          .renew(item.id, this.owner, new Date(this.now().getTime() + this.leaseMs))
          .then((ok) => {
            if (!ok) lost = true;
          })
          .catch(() => {
            lost = true;
          })
          .finally(() => {
            renewing = false;
          });
      },
      Math.max(10, Math.floor(this.leaseMs / 4)),
    );
    heartbeat.unref?.();
    try {
      if (inboundTypeSkipped(item)) throw new Error(INBOUND_UNSUPPORTED_SKIPPED);
      const ack = await this.deliver({ ...item, leaseOwner: this.owner });
      if ((ack as unknown) === INBOUND_BUS_PUBLISHED) {
        // Handed to the bus: Chatwoot's outcome confirms the row; the poller
        // republishes it only if no outcome arrives in time.
        await this.store.defer(
          item.id,
          this.owner,
          'InboundBusPublished',
          new Date(this.now().getTime() + BUS_REPUBLISH_AFTER_MS),
        );
        return undefined;
      }
      if (
        lost ||
        !Number.isSafeInteger(ack?.id) ||
        ack.id <= 0 ||
        !Number.isSafeInteger(ack.inbox_id) ||
        ack.inbox_id <= 0 ||
        !Number.isSafeInteger(ack.conversation_id) ||
        ack.conversation_id <= 0
      )
        throw new Error('InboundReceiverOutcomeUnconfirmed');
      if (!(await this.store.finish(item.id, this.owner, ack))) throw new Error('InboundReceiptLeaseLost');
      if (this.receiverOutageSeen) this.resumeAfterReceiverOutage();
      const done = this.now().getTime();
      const provider = providerTimestampMs(item.payload);
      const providerMs = provider === null ? null : Math.max(0, done - provider);
      const queueMs = item.createdAt ? Math.max(0, done - new Date(item.createdAt).getTime()) : null;
      this.record(lane, providerMs, queueMs);
      this.observe('chatwoot_inbound_confirmed', {
        instanceId: item.instanceId,
        inboxId: ack.inbox_id,
        destinationId: ack.id,
        lane,
        attempts,
        providerLatencyMs: providerMs,
        queueLatencyMs: queueMs,
        ...((ack as InboundAck & { media_unavailable?: boolean }).media_unavailable ? { mediaUnavailable: true } : {}),
      });
      return ack;
    } catch (error) {
      const errorClass =
        error instanceof Error && /^Inbound[A-Za-z]+$/.test(error.message)
          ? error.message
          : error instanceof Error
            ? error.name
            : 'Error';
      // A bare `Error`/`TypeError` says nothing; keep a short, number-masked detail
      // in the event (not in the row) so a stuck item can be diagnosed.
      const errorDetail = error instanceof Error && errorClass === error.name ? inboundErrorDetail(error) : undefined;
      // Unknown HTTP outcomes remain retryable. The next attempt MUST read exact receiver owners before POST.
      // Only the failure cap or a deterministic source error closes the row, with its reason kept.
      if (INBOUND_RECEIVER_OUTAGE_ERRORS.includes(errorClass)) this.receiverOutageSeen = true;
      const at = this.now().getTime();
      const age = at - new Date(item.createdAt ?? at).getTime();
      // Receiver outages never use up history attempts: the row did nothing wrong.
      const exhausted =
        lane === 'history' &&
        attempts >= this.historyMaxAttempts &&
        !INBOUND_RECEIVER_OUTAGE_ERRORS.includes(errorClass);
      const reason: InboundTerminalReason | undefined = terminalErrors[errorClass]
        ? undefined
        : age >= this.failAfterMs
          ? 'age_exceeded'
          : exhausted
            ? 'attempts_exhausted'
            : undefined;
      const terminal: InboundTerminalState | undefined = terminalErrors[errorClass] ?? (reason ? 'failed' : undefined);
      if (terminal && !lost && (await this.store.fail(item.id, this.owner, terminal, errorClass, lane, reason))) {
        const bucket = (this.latencies[lane] ??= emptyBucket());
        if (terminal === 'failed') bucket.failed++;
        if (reason === 'attempts_exhausted') bucket.exhausted++;
        this.observe(`chatwoot_inbound_${terminal}`, {
          instanceId: item.instanceId,
          lane,
          errorClass,
          ...(reason ? { reason } : {}),
          ...(errorDetail ? { errorDetail } : {}),
          attempts,
          ageMs: age,
        });
        return;
      }
      const delay = this.retryMs ?? (lane === 'history' ? inboundHistoryRetryDelayMs : inboundRetryDelayMs)(attempts);
      await this.store.defer(item.id, this.owner, errorClass, new Date(at + delay));
      this.observe('chatwoot_inbound_pending', {
        instanceId: item.instanceId,
        lane,
        errorClass,
        ...(errorDetail ? { errorDetail } : {}),
        attempts,
        retryInMs: delay,
      });
      return;
    } finally {
      clearInterval(heartbeat);
    }
  }
}
