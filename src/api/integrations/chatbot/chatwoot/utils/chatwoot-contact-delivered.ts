import type { ContactReadTarget } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-contact-read';
import { CHATWOOT_READ_STATE_HEADER } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-read-state';

// Task 28 (2026-12-07): WhatsApp DELIVERY_ACK for our own messages reaches
// Chatwoot as "delivered", and a Chatwoot send that WhatsApp never acknowledged
// gets a visible warning. Both use the read-state token, like contact_read.

/** Chatwoot accepts at most this many message ids per request. */
export const CHATWOOT_PROVIDER_MESSAGE_IDS_MAX = 100;

export type ProviderMessagesRequest = {
  url: string;
  headers: Record<string, string>;
  data: { message_ids: number[] };
};

function buildProviderMessagesRequest(
  action: 'contact_delivered' | 'provider_ack_timeout',
  params: { baseUrl: string; accountId: number | string; conversationId: number; messageIds: number[]; token: string },
): ProviderMessagesRequest {
  const baseUrl = params.baseUrl.replace(/\/+$/, '');
  return {
    url: `${baseUrl}/api/v1/accounts/${params.accountId}/conversations/${params.conversationId}/${action}`,
    headers: { [CHATWOOT_READ_STATE_HEADER]: params.token },
    data: { message_ids: [...params.messageIds] },
  };
}

export const buildContactDeliveredRequest = (params: Parameters<typeof buildProviderMessagesRequest>[1]) =>
  buildProviderMessagesRequest('contact_delivered', params);

export const buildProviderAckTimeoutRequest = (params: Parameters<typeof buildProviderMessagesRequest>[1]) =>
  buildProviderMessagesRequest('provider_ack_timeout', params);

export function chunkMessageIds(ids: Iterable<number>, size = CHATWOOT_PROVIDER_MESSAGE_IDS_MAX): number[][] {
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  const chunks: number[][] = [];
  for (let index = 0; index < sorted.length; index += size) chunks.push(sorted.slice(index, index + size));
  return chunks;
}

// A delivery ack names one message. Unlike reads, every message gets its own
// ack and an earlier message without one may never have left, so the batch
// keeps every message id instead of only the newest. Acks of one conversation
// collected within the window go to Chatwoot in one request (one status job).
export const CONTACT_DELIVERED_COALESCE_MS = 1_000;

export type CoalescedContactDelivered<C> = {
  conversationId: number;
  messageIds: Set<number>;
  /** Lowest attempt among the merged acks: the batch keeps the largest retry budget. */
  attempt: number;
  receipts: number;
  context: C;
};

export class ContactDeliveredCoalescer<C> {
  private readonly pending = new Map<string, CoalescedContactDelivered<C>>();

  constructor(
    private readonly flush: (batch: CoalescedContactDelivered<C>) => Promise<void>,
    private readonly windowMs = CONTACT_DELIVERED_COALESCE_MS,
    private readonly schedule: (fn: () => void, ms: number) => void = (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
    },
    private readonly onError: (error: unknown) => void = () => undefined,
  ) {}

  get size(): number {
    return this.pending.size;
  }

  /** `scope` separates WhatsApp numbers; Chatwoot conversation ids are unique per account. */
  add(scope: string, conversationId: number, messageIds: Iterable<number>, attempt: number, context: C): void {
    const key = `${scope}:${conversationId}`;
    const current = this.pending.get(key);
    if (current) {
      for (const id of messageIds) current.messageIds.add(id);
      current.attempt = Math.min(current.attempt, attempt);
      current.receipts += 1;
      current.context = context;
      return;
    }

    this.pending.set(key, { conversationId, messageIds: new Set(messageIds), attempt, receipts: 1, context });
    this.schedule(() => {
      const batch = this.pending.get(key);
      this.pending.delete(key);
      if (batch) this.flush(batch).catch(this.onError);
    }, this.windowMs);
  }
}

// WhatsApp acks one message several times (one DELIVERY_ACK per recipient
// device). The first one is enough: later ones are dropped before the database
// lookup for this long.
export const DELIVERED_DEDUP_MS = 10 * 60_000;

export class RecentKeys {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = DELIVERED_DEDUP_MS,
    private readonly max = 20_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** True the first time a key is seen within the TTL. */
  claim(key: string): boolean {
    const now = this.now();
    const at = this.seen.get(key);
    if (at !== undefined && now - at < this.ttlMs) return false;
    this.seen.delete(key);
    this.seen.set(key, now);
    if (this.seen.size > this.max) {
      for (const [old, time] of this.seen) {
        if (this.seen.size <= this.max && now - time < this.ttlMs) break;
        this.seen.delete(old);
      }
    }
    return true;
  }

  release(key: string): void {
    this.seen.delete(key);
  }
}

// No server ack: after a Chatwoot send, WhatsApp's server answers the message
// stanza with an ack within about a second, and our phone (SERVER_ACK) and the
// recipient (DELIVERY_ACK) follow. On 2026-12-07 2 of 40 f-canggu sends got none
// of these: the message never left the linked device, while Chatwoot showed a
// normal single tick.
//
// N = 5 minutes. A healthy send is acked in seconds, and a dropped socket is
// detected and reconnected by Baileys within ~1-2 minutes (keep-alive 30 s plus
// reconnect), after which queued stanzas are acked; 5 minutes clears that with
// margin, so a warning means the message really is stuck. It is still short
// enough that staff see it while the chat is open and the customer is waiting.
// A late ack after the warning still moves the message to delivered/read in
// Chatwoot, which hides the warning. Override with CHATWOOT_PROVIDER_ACK_TIMEOUT_MS
// (60 s .. 60 min); 0 turns the watch off.
export const PROVIDER_ACK_TIMEOUT_DEFAULT_MS = 5 * 60_000;
export const PROVIDER_ACK_SWEEP_MS = 30_000;

export function providerAckTimeoutMs(raw: unknown = process.env.CHATWOOT_PROVIDER_ACK_TIMEOUT_MS): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') return PROVIDER_ACK_TIMEOUT_DEFAULT_MS;
  const value = Number(raw);
  if (value === 0) return 0;
  if (!Number.isFinite(value) || value < 60_000 || value > 60 * 60_000) return PROVIDER_ACK_TIMEOUT_DEFAULT_MS;
  return Math.floor(value);
}

/** Baileys keys and Chatwoot source ids (`WAID:<id>`) name the same WhatsApp message. */
export const normalizeWhatsappMessageId = (id: unknown): string | null => {
  if (typeof id !== 'string') return null;
  const trimmed = id.trim().replace(/^WAID:/, '');
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null;
};

export type ProviderAckWatch<C> = {
  scope: string;
  whatsappMessageId: string;
  target: ContactReadTarget;
  context: C;
  sentAt: number;
};

/**
 * Remembers Chatwoot sends until WhatsApp acknowledges them. Acks can arrive
 * before the send is registered (the Chatwoot callback runs after the relay),
 * so acks are remembered too, for longer than the timeout.
 *
 * In memory: a restart forgets pending watches (no false warnings, only a
 * missed one for sends in the minutes before a restart).
 */
export class ProviderAckWatchdog<C> {
  private readonly watches = new Map<string, ProviderAckWatch<C>>();
  private readonly acked = new Map<string, number>();

  constructor(
    private readonly timeoutMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxWatches = 20_000,
  ) {}

  get enabled(): boolean {
    return this.timeoutMs > 0;
  }

  get size(): number {
    return this.watches.size;
  }

  ack(scope: string, whatsappMessageId: unknown): void {
    if (!this.enabled) return;
    const id = normalizeWhatsappMessageId(whatsappMessageId);
    if (!id) return;
    const key = `${scope}:${id}`;
    this.watches.delete(key);
    this.acked.delete(key);
    this.acked.set(key, this.now());
    // Acks of messages we never sent through Chatwoot (phone sends, receipts
    // of old messages) are many; keep the newest only.
    if (this.acked.size > this.maxWatches * 2) {
      const drop = this.acked.size - this.maxWatches * 2;
      let dropped = 0;
      for (const old of this.acked.keys()) {
        if (dropped++ >= drop) break;
        this.acked.delete(old);
      }
    }
  }

  /** Returns false when the message was already acked (or the watch is off/full). */
  watch(scope: string, whatsappMessageId: unknown, target: ContactReadTarget, context: C): boolean {
    if (!this.enabled) return false;
    const id = normalizeWhatsappMessageId(whatsappMessageId);
    if (!id) return false;
    const key = `${scope}:${id}`;
    if (this.acked.has(key)) return false;
    if (!this.watches.has(key) && this.watches.size >= this.maxWatches) return false;
    this.watches.set(key, { scope, whatsappMessageId: id, target, context, sentAt: this.now() });
    return true;
  }

  /** Removes and returns the sends that waited longer than the timeout. */
  sweep(): ProviderAckWatch<C>[] {
    const now = this.now();
    const expired: ProviderAckWatch<C>[] = [];
    for (const [key, watch] of this.watches) {
      if (now - watch.sentAt < this.timeoutMs) continue;
      this.watches.delete(key);
      expired.push(watch);
    }
    const ackMemoryMs = this.timeoutMs * 3;
    for (const [key, at] of this.acked) {
      if (now - at < ackMemoryMs) break; // insertion order = ack time order
      this.acked.delete(key);
    }
    return expired;
  }
}

/** Expired watches grouped per WhatsApp number and Chatwoot conversation, one request each. */
export function groupAckTimeouts<C>(
  expired: ProviderAckWatch<C>[],
): { scope: string; conversationId: number; messageIds: number[]; whatsappMessageIds: string[]; context: C }[] {
  const groups = new Map<
    string,
    { scope: string; conversationId: number; messageIds: Set<number>; whatsappMessageIds: string[]; context: C }
  >();
  for (const watch of expired) {
    const key = `${watch.scope}:${watch.target.conversationId}`;
    const group = groups.get(key) ?? {
      scope: watch.scope,
      conversationId: watch.target.conversationId,
      messageIds: new Set<number>(),
      whatsappMessageIds: [],
      context: watch.context,
    };
    group.messageIds.add(watch.target.messageId);
    group.whatsappMessageIds.push(watch.whatsappMessageId);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({ ...group, messageIds: [...group.messageIds].sort((a, b) => a - b) }));
}
