// A message that reached EVO late (restart, offline, outage) belongs in Chatwoot whatever a number's history import
// says. This file alone decides it: for the entry, the delivery, the importer, the history package and the nightly
// comparison. Owner decision 2026-12-17.
//
// With the import on and a limit in days, that limit decides as before. With the import off or at 0 days, a message
// counts as late, not as old history, when it was sent after the number's first connection, at most 24 hours before
// the last known connection, and EVO stores it for the first time. What is between those lines gets no entry and is
// named by the nightly comparison.

export const LATE_MARGIN_S = 24 * 3600;
const FLAP_S = 6 * 3600;

/** When a number was connected to us, in seconds. */
export interface NumberLink {
  firstAt: number; // first connection while the number belongs to Chatwoot
  lastAt: number; // last known connection, every minute
  openedAt: number;
  resumeFrom: number; // last known connection before the present one
}
interface ImportSettings {
  importMessages?: boolean | null;
  daysLimitImportMessages?: number | null;
}
export type LateVerdict = 'import' | 'late' | 'before_first_connection' | 'stored_before' | 'edge';

/** 0: the import is off or without days. */
export const importDays = (provider: ImportSettings | null | undefined): number => {
  const days = Number(provider?.daysLimitImportMessages);
  return provider?.importMessages && Number.isFinite(days) && days > 0 ? days : 0;
};

/** From when on a late message of this number gets an entry. Without a known connection: never. */
export const lateSince = (link: NumberLink | null | undefined): number =>
  link ? Math.max(link.firstAt, link.resumeFrom - LATE_MARGIN_S) : Infinity;

export function lateVerdict(
  provider: ImportSettings,
  link: NumberLink | null | undefined,
  sentAt: number,
  now: number,
  firstTime = true,
): LateVerdict {
  const days = importDays(provider);
  if (days && sentAt >= now - days * 86_400) return 'import';
  if (link && sentAt < link.firstAt) return 'before_first_connection';
  if (!firstTime) return 'stored_before';
  return sentAt >= lateSince(link) ? 'late' : 'edge';
}

/** An entry that exists was allowed when it was made: after a switch-off only the number's own time still counts. */
export const mayGoHistoryWay = (provider: ImportSettings, link: NumberLink | null | undefined, sentAt: number) =>
  Boolean(provider.importMessages) || (!!link && sentAt >= link.firstAt);

export interface NumberLinkStore {
  get(instanceId: string): Promise<NumberLink | null | undefined>;
  set(instanceId: string, link: NumberLink): Promise<unknown>;
  /** A number that was connected before this was recorded: what EVO's own tables say. */
  seed(instanceId: string): Promise<Pick<NumberLink, 'firstAt' | 'lastAt'> | null>;
}

/** Remembers the connections of each number, also over a restart. */
export class NumberLinks {
  private readonly live = new Map<string, NumberLink>();
  constructor(
    private readonly store: NumberLinkStore,
    private readonly now = () => Math.floor(Date.now() / 1000),
    private readonly limitMs = 3_000,
  ) {}

  // A cache that does not answer must not hold up a connection or a message.
  private limited<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('NumberLinkTimeout')), this.limitMs);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }

  opened(instanceId: string): Promise<void> {
    return this.limited(this.open(instanceId));
  }

  private async open(instanceId: string): Promise<void> {
    const now = this.now();
    const link = (await this.resumed(instanceId)) ?? { firstAt: now, resumeFrom: now };
    await this.keep(instanceId, { ...link, lastAt: now, openedAt: now });
  }

  /** Once a minute for a connected number. */
  async beat(instanceId: string): Promise<void> {
    const link = this.live.get(instanceId);
    if (!link) return this.opened(instanceId);
    await this.limited(this.keep(instanceId, { ...link, lastAt: this.now() }));
  }

  async get(instanceId: string): Promise<NumberLink | null> {
    const link = this.live.get(instanceId);
    if (link) return link;
    // Late messages can come in before the connection is noted: the same answer as right after it.
    const resumed = await this.limited(this.resumed(instanceId));
    return resumed && { ...resumed, lastAt: resumed.resumeFrom, openedAt: this.now() };
  }

  private async resumed(instanceId: string): Promise<Pick<NumberLink, 'firstAt' | 'resumeFrom'> | null> {
    const last = this.live.get(instanceId) ?? (await this.store.get(instanceId));
    if (!last) {
      const seed = await this.store.seed(instanceId);
      return seed && { firstAt: seed.firstAt, resumeFrom: seed.lastAt };
    }
    // A connection that breaks again soon must not cut off what still comes in after the long break before it.
    const flapping = this.now() - last.openedAt < FLAP_S;
    return { firstAt: last.firstAt, resumeFrom: flapping ? Math.min(last.resumeFrom, last.lastAt) : last.lastAt };
  }

  private async keep(instanceId: string, link: NumberLink) {
    this.live.set(instanceId, link);
    await this.store.set(instanceId, link);
  }
}

/** Runs it again after each pause when it fails; the last error goes to the caller. */
export async function tryAgain<T>(run: () => Promise<T>, pausesMs: number[] = [1_000, 4_000]): Promise<T> {
  for (const pause of pausesMs) {
    try {
      return await run();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
  return run();
}
