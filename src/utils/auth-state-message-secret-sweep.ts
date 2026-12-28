/**
 * Baileys keeps the secret of every message it sends, receives or syncs in the key store under
 * `message-secret` (one hash field per message) and deletes one only when its message or chat is
 * deleted on WhatsApp, so the set grows with every message. A record holds the message's send time
 * (`timestampS`), so its age is known without any bookkeeping of our own.
 *
 * This sweep deletes the records of messages older than BAILEYS_MESSAGE_SECRET_RETENTION_DAYS
 * (default 30, 0 = keep forever) and the records Baileys itself no longer answers from (`expiresAtS`
 * passed: a status or a disappearing message). A record without a send time, or one that does not
 * parse, is kept. For a message whose record is gone Baileys asks the app's `getMessage`, which reads
 * the secret from the `Message` row.
 *
 * Only the Redis hash of an instance is swept, only fields of the `message-secret` type, one instance
 * at a time, in small pages with a pause between them and with a limit on deletes and on time per run.
 * A run that hits a limit goes on from the same place next time.
 */
import { authKeyFieldPrefix, authKeyIdsOfType } from './auth-state-key-ids';

export const MESSAGE_SECRET_TYPE = 'message-secret';

const DAY_S = 24 * 60 * 60;
const DEFAULT_RETENTION_DAYS = 30;

/** The two hash operations the sweep needs; `CacheService` has both. A failure is thrown. */
export interface MessageSecretHashStore {
  /** One HSCAN page of the fields that start with `prefix`, values as stored. Cursor 0 starts and ends a scan. */
  hScan(
    key: string,
    cursor: number,
    prefix: string,
    count: number,
  ): Promise<{ cursor: number; entries: [field: string, value: unknown][] }>;
  hDeleteFields(key: string, fields: string[]): Promise<number>;
}

interface SweepLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface MessageSecretSweepLimits {
  /** HSCAN COUNT: hash slots looked at per page */
  scanCount: number;
  /** fields per HDEL */
  deleteBatch: number;
  /** a run stops after this many deletes */
  maxDeletes: number;
  /** a run stops after this much time */
  maxMs: number;
  /** wait between pages */
  pauseMs: number;
}

export const MESSAGE_SECRET_SWEEP_LIMITS: MessageSecretSweepLimits = {
  scanCount: 200,
  deleteBatch: 200,
  maxDeletes: 20_000,
  maxMs: 60_000,
  pauseMs: 20,
};

export interface MessageSecretSweepResult {
  /** `message-secret` records seen */
  seen: number;
  deleted: number;
  /** records seen and left in place, `undated` and `unreadable` included */
  kept: number;
  undated: number;
  unreadable: number;
  /** where the next run goes on; 0 when the whole hash was covered */
  cursor: number;
}

export const messageSecretRetentionDays = (value = process.env.BAILEYS_MESSAGE_SECRET_RETENTION_DAYS): number => {
  if (value === undefined || value.trim() === '') return DEFAULT_RETENTION_DAYS;
  const days = Number(value);
  return Number.isInteger(days) && days >= 0 ? days : DEFAULT_RETENTION_DAYS;
};

type Verdict = 'delete' | 'keep' | 'undated' | 'unreadable';

const positive = (value: unknown): number | undefined => {
  const number = typeof value === 'string' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : undefined;
};

/** What to do with one stored record. The caches store JSON, RedisCache under CacheService JSON of JSON. */
export function messageSecretVerdict(value: unknown, nowS: number, cutoffS: number): Verdict {
  let record = value;
  try {
    for (let depth = 0; depth < 2 && typeof record === 'string'; depth += 1) record = JSON.parse(record);
  } catch {
    return 'unreadable';
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return 'unreadable';

  const { timestampS, expiresAtS } = record as { timestampS?: unknown; expiresAtS?: unknown };
  const expiresAt = positive(expiresAtS);
  if (expiresAt !== undefined && expiresAt <= nowS) return 'delete';
  const sentAt = positive(timestampS);
  if (sentAt === undefined) return 'undated';
  return sentAt < cutoffS ? 'delete' : 'keep';
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One bounded pass over the `message-secret` fields of one instance hash, from `cursor`. Throws what the store throws. */
export async function sweepMessageSecrets(
  store: MessageSecretHashStore,
  key: string,
  days: number,
  cursor = 0,
  limits: MessageSecretSweepLimits = MESSAGE_SECRET_SWEEP_LIMITS,
  now: () => number = Date.now,
  sleep: (ms: number) => Promise<void> = wait,
): Promise<MessageSecretSweepResult> {
  const result: MessageSecretSweepResult = { seen: 0, deleted: 0, kept: 0, undated: 0, unreadable: 0, cursor };
  if (days <= 0) return { ...result, cursor: 0 };

  const prefix = authKeyFieldPrefix(MESSAGE_SECRET_TYPE);
  const startedAt = now();
  const nowS = Math.floor(startedAt / 1000);
  const cutoffS = nowS - days * DAY_S;
  let expired: string[] = [];
  const flush = async () => {
    for (let i = 0; i < expired.length; i += limits.deleteBatch) {
      const batch = expired.slice(i, i + limits.deleteBatch);
      await store.hDeleteFields(key, batch);
      result.deleted += batch.length;
    }
    expired = [];
  };

  do {
    const page = await store.hScan(key, result.cursor, prefix, limits.scanCount);
    for (const [field, value] of page.entries) {
      // The store's own prefix match is not trusted with a delete: the field must be of this type.
      if (authKeyIdsOfType(MESSAGE_SECRET_TYPE, [field]).length !== 1) continue;
      result.seen += 1;
      const verdict = messageSecretVerdict(value, nowS, cutoffS);
      if (verdict === 'delete') {
        expired.push(field);
        continue;
      }
      result.kept += 1;
      if (verdict === 'undated') result.undated += 1;
      if (verdict === 'unreadable') result.unreadable += 1;
    }
    // Delete before the cursor moves on, so a failed delete is met again by the next run.
    await flush();
    result.cursor = Number(page.cursor) || 0;
    if (result.cursor === 0) break;
    if (result.deleted >= limits.maxDeletes || now() - startedAt >= limits.maxMs) break;
    if (limits.pauseMs > 0) await sleep(limits.pauseMs);
  } while (result.cursor !== 0);

  return result;
}

export interface MessageSecretSweepSchedule {
  firstDelayMs: () => number;
  intervalMs: number;
}

const DEFAULT_SCHEDULE: MessageSecretSweepSchedule = {
  // After a start every number reconnects at once: wait that out, and spread the instances.
  firstDelayMs: () => 10 * 60_000 + Math.floor(Math.random() * 30 * 60_000),
  intervalMs: 6 * 60 * 60_000,
};

/**
 * Runs the sweep for every scheduled instance hash: each on its own timer, one sweep at a time in
 * the whole process. Timers do not keep the process alive.
 */
export class MessageSecretSweeper {
  private readonly scheduled = new Map<string, { timer: NodeJS.Timeout | null; cursor: number }>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly days: () => number = messageSecretRetentionDays,
    private readonly timing: MessageSecretSweepSchedule = DEFAULT_SCHEDULE,
    private readonly limits: MessageSecretSweepLimits = MESSAGE_SECRET_SWEEP_LIMITS,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = wait,
  ) {}

  /** Sweep this instance hash from now on. Asking again for the same hash changes nothing. */
  schedule(key: string, store: MessageSecretHashStore, logger: SweepLogger): void {
    if (this.days() === 0 || this.scheduled.has(key)) return;
    const entry = { timer: null as NodeJS.Timeout | null, cursor: 0 };
    this.scheduled.set(key, entry);
    const arm = (delay: number) => {
      entry.timer = setTimeout(async () => {
        await this.runOnce(key, store, logger);
        if (this.scheduled.get(key) === entry) arm(this.timing.intervalMs);
      }, delay);
      entry.timer.unref?.();
    };
    arm(this.timing.firstDelayMs());
  }

  /** Stop sweeping this instance hash, e.g. when its keys are removed. */
  cancel(key: string): void {
    const entry = this.scheduled.get(key);
    if (entry?.timer) clearTimeout(entry.timer);
    this.scheduled.delete(key);
  }

  isScheduled(key: string): boolean {
    return this.scheduled.has(key);
  }

  /** One bounded sweep of one hash, after the sweeps already waiting. Logs one line. Never throws. */
  runOnce(key: string, store: MessageSecretHashStore, logger: SweepLogger): Promise<MessageSecretSweepResult | null> {
    const run = this.queue.then(async () => {
      const days = this.days();
      const entry = this.scheduled.get(key);
      const startedAt = this.now();
      try {
        const result = await sweepMessageSecrets(
          store,
          key,
          days,
          entry?.cursor ?? 0,
          this.limits,
          this.now,
          this.sleep,
        );
        if (entry) entry.cursor = result.cursor;
        const { cursor, ...counts } = result;
        logger.info(
          JSON.stringify({
            event: 'message_secret_sweep',
            instance: key,
            ...counts,
            days,
            complete: cursor === 0,
            ms: this.now() - startedAt,
          }),
        );
        return result;
      } catch (error) {
        logger.warn(
          JSON.stringify({ event: 'message_secret_sweep_failed', instance: key, errorClass: error?.name ?? 'Error' }),
        );
        return null;
      }
    });
    this.queue = run;
    return run;
  }
}

export const messageSecretSweeper = new MessageSecretSweeper();
