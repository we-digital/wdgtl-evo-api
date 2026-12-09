// Replays encrypted WhatsApp reactions (encReactionMessage) that EVO stored before it could
// open them. Same steps as the live path: decryptWhatsappSecretReaction, the Chatwoot reaction
// a plain reactionMessage gets (same actor, emoji and reacted_at; skip_native), and the stored
// envelope rewritten to the reactionMessage it stands for.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { chatwootProviderReactionRequest } from '../../chatbot/chatwoot/utils/chatwoot-provider-edit-request';
import { buildWhatsappReactionActor } from '../../chatbot/chatwoot/utils/chatwoot-reactions';
import { ReplayInstance } from './whatsapp-encrypted-edit-replay';
import {
  decryptWhatsappSecretReaction,
  encryptedWhatsappReaction,
  OpenedWhatsappReaction,
} from './whatsapp-secret-edit';

export type ReactionRow = {
  id: string;
  instanceId: string;
  key: any;
  message: any;
  messageType?: string | null;
  pushName?: string | null;
  messageTimestamp: number;
  status: string | null;
  chatwootMessageId: number | null;
  chatwootConversationId: number | null;
  chatwootInboxId: number | null;
};

export type ReactionReplayFilter = {
  since: Date;
  until?: Date;
  instanceNames?: string[];
  scope?: 'group' | 'dm' | 'all';
};

export interface ReactionReplayReader {
  instances(): Promise<ReplayInstance[]>;
  envelopes(filter: ReactionReplayFilter): Promise<ReactionRow[]>;
  originals(instanceId: string, targetId: string, remoteJid: string): Promise<ReactionRow[]>;
  /** Plain reactions stored for the same target in this instance. */
  plainReactions(instanceId: string, targetId: string): Promise<ReactionRow[]>;
}

export type ReactionReplayItem = {
  instanceId: string;
  instanceName: string;
  envelope: ReactionRow;
  original: ReactionRow;
  scope: 'group' | 'dm';
  reaction: OpenedWhatsappReaction;
  actor: ReturnType<typeof buildWhatsappReactionActor>;
};

export type ReactionReplayPlan = {
  items: ReactionReplayItem[];
  skipped: Record<string, number>;
  envelopes: number;
  planHash: string;
};

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reason = (error: unknown) =>
  String((error as Error)?.message || error)
    .replace(/[^A-Za-z ]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .toLowerCase()
    .slice(0, 60);
// The same reactor as buildWhatsappReactionActor sees it.
const reactor = (key: any) => `${key?.fromMe ? 'me' : key?.participant || key?.remoteJid}`;

export async function planEncryptedReactionReplay(
  reader: ReactionReplayReader,
  filter: ReactionReplayFilter,
): Promise<ReactionReplayPlan> {
  const instances = new Map((await reader.instances()).map((instance) => [instance.id, instance]));
  const envelopes = await reader.envelopes(filter);
  const skipped: Record<string, number> = {};
  const skip = (why: string) => (skipped[why] = (skipped[why] || 0) + 1);
  const latest = new Map<string, ReactionReplayItem>();
  for (const envelope of envelopes) {
    const instance = instances.get(envelope.instanceId);
    const encrypted = encryptedWhatsappReaction(envelope.message);
    const key = envelope.key || {};
    if (!instance || (filter.instanceNames?.length && !filter.instanceNames.includes(instance.name))) {
      skip('instance_filtered');
      continue;
    }
    if (!encrypted?.targetMessageKey?.id || typeof key.remoteJid !== 'string' || typeof key.fromMe !== 'boolean') {
      skip('envelope_identity_unavailable');
      continue;
    }
    const scope = key.remoteJid.endsWith('@g.us') ? 'group' : 'dm';
    if (filter.scope && filter.scope !== 'all' && filter.scope !== scope) {
      skip('scope_filtered');
      continue;
    }
    const originals = await reader.originals(envelope.instanceId, encrypted.targetMessageKey.id, key.remoteJid);
    if (originals.length !== 1) {
      skip(originals.length ? 'original_ambiguous' : 'original_missing');
      continue;
    }
    const original = originals[0];
    if (original.status === 'DELETED') {
      skip('original_deleted');
      continue;
    }
    if (!original.chatwootMessageId || !original.chatwootConversationId) {
      skip('original_not_in_chatwoot');
      continue;
    }
    let reaction: OpenedWhatsappReaction;
    try {
      reaction = decryptWhatsappSecretReaction({
        envelopeKey: key,
        encrypted,
        original: { key: original.key, message: original.message },
        ownJids: instance.ownerJid ? [instance.ownerJid] : [],
      });
    } catch (error) {
      skip(`unapplicable:${reason(error)}`);
      continue;
    }
    // A later plain reaction by the same reactor already set (or cleared) theirs.
    const newerPlain = (await reader.plainReactions(envelope.instanceId, original.key.id)).some(
      (row) => reactor(row.key) === reactor(key) && row.messageTimestamp > envelope.messageTimestamp,
    );
    if (newerPlain) {
      skip('superseded_by_newer_plain_reaction');
      continue;
    }
    const item: ReactionReplayItem = {
      instanceId: instance.id,
      instanceName: instance.name,
      envelope,
      original,
      scope,
      reaction,
      actor: buildWhatsappReactionActor({
        key,
        pushName: envelope.pushName ?? undefined,
        messageTimestamp: envelope.messageTimestamp,
      }),
    };
    const slot = `${original.id}|${reactor(key)}`;
    const previous = latest.get(slot);
    if (previous) skip('superseded_by_newer_encrypted_reaction');
    if (!previous || previous.envelope.messageTimestamp <= envelope.messageTimestamp) latest.set(slot, item);
  }
  const items = [...latest.values()].sort(
    (a, b) => a.envelope.messageTimestamp - b.envelope.messageTimestamp || a.envelope.id.localeCompare(b.envelope.id),
  );
  const planHash = sha(
    items.map((item) => [item.envelope.id, item.envelope.message, item.original.id, item.reaction.text]),
  ).slice(0, 16);
  return { items, skipped, envelopes: envelopes.length, planHash };
}

export function encryptedReactionReplayReport(plan: ReactionReplayPlan) {
  const byInbox: Record<string, { reactions: number }> = {};
  let onStaffMessages = 0;
  let removals = 0;
  for (const item of plan.items) {
    const bucket = `${item.scope}:inbox_${item.original.chatwootInboxId}`;
    byInbox[bucket] = { reactions: (byInbox[bucket]?.reactions || 0) + 1 };
    if (item.original.key.fromMe) onStaffMessages++;
    if (item.reaction.text === '') removals++;
  }
  return {
    planHash: plan.planHash,
    envelopes: plan.envelopes,
    reactionsToApply: plan.items.length,
    // Chatwoot notifies the staff author when a reaction lands on their message.
    onStaffMessages,
    removals,
    skipped: plan.skipped,
    byInbox,
  };
}

export interface ReactionReplayWriter {
  current(envelopeId: string, instanceId: string): Promise<ReactionRow[]>;
  reactChatwoot(instanceId: string, request: ReturnType<typeof chatwootProviderReactionRequest>): Promise<void>;
  /** Rewrite the envelope to the reactionMessage it stands for, if unchanged. */
  persist(item: ReactionReplayItem): Promise<boolean>;
  accountId(instanceId: string): Promise<string | number>;
}

export async function applyEncryptedReactionReplay(
  plan: ReactionReplayPlan,
  writer: ReactionReplayWriter,
  options: { paceMs?: number; sleep?: (ms: number) => Promise<void> } = {},
) {
  const result = { applied: 0, changedSincePlan: 0, chatwootFailed: 0, evoPersistFailed: 0 };
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (const [index, item] of plan.items.entries()) {
    if (index > 0 && options.paceMs) await sleep(options.paceMs);
    const fresh = await writer.current(item.envelope.id, item.instanceId);
    if (
      fresh.length !== 1 ||
      fresh[0].messageType !== 'encReactionMessage' ||
      !isDeepStrictEqual(fresh[0].message, item.envelope.message)
    ) {
      result.changedSincePlan++;
      continue;
    }
    try {
      await writer.reactChatwoot(
        item.instanceId,
        chatwootProviderReactionRequest(
          await writer.accountId(item.instanceId),
          { conversationId: item.original.chatwootConversationId, messageId: item.original.chatwootMessageId },
          item.reaction.text,
          item.actor,
        ),
      );
    } catch {
      result.chatwootFailed++;
      continue;
    }
    if (!(await writer.persist(item))) {
      result.evoPersistFailed++;
      continue;
    }
    result.applied++;
  }
  return result;
}

type Prismaish = {
  instance: { findMany(args: any): Promise<any[]> };
  chatwoot: { findUnique(args: any): Promise<any> };
  message: { findMany(args: any): Promise<any[]>; updateMany(args: any): Promise<{ count: number }> };
  $queryRawUnsafe(query: string, ...values: unknown[]): Promise<any[]>;
};

const ROW_SELECT = {
  id: true,
  instanceId: true,
  key: true,
  message: true,
  messageType: true,
  pushName: true,
  messageTimestamp: true,
  status: true,
  chatwootMessageId: true,
  chatwootConversationId: true,
  chatwootInboxId: true,
};

export function prismaReactionReplayReader(prisma: Prismaish): ReactionReplayReader {
  return {
    instances: async () =>
      (await prisma.instance.findMany({ select: { id: true, name: true, ownerJid: true } })) as ReplayInstance[],
    envelopes: async (filter) =>
      prisma.message.findMany({
        where: {
          messageType: 'encReactionMessage',
          messageTimestamp: {
            gte: Math.floor(filter.since.getTime() / 1000),
            lt: Math.floor((filter.until ?? new Date()).getTime() / 1000),
          },
        },
        select: ROW_SELECT,
        orderBy: [{ messageTimestamp: 'asc' }, { id: 'asc' }],
      }),
    originals: (instanceId, targetId, remoteJid) =>
      prisma.message.findMany({
        where: {
          instanceId,
          AND: [
            { key: { path: ['id'], equals: targetId } },
            {
              OR: [
                { key: { path: ['remoteJid'], equals: remoteJid } },
                { key: { path: ['remoteJidAlt'], equals: remoteJid } },
              ],
            },
          ],
        },
        select: ROW_SELECT,
        take: 2,
      }),
    plainReactions: (instanceId, targetId) =>
      prisma.message.findMany({
        where: {
          instanceId,
          messageType: 'reactionMessage',
          message: { path: ['reactionMessage', 'key', 'id'], equals: targetId },
        },
        select: ROW_SELECT,
      }),
  };
}

export function prismaReactionReplayWriter(
  prisma: Prismaish,
  chatwoot: {
    trustedUrl(providerUrl: string, path: string): string;
    post(url: string, token: string, data: unknown): Promise<void>;
  },
): ReactionReplayWriter {
  const provider = async (instanceId: string) => {
    const row = await prisma.chatwoot.findUnique({ where: { instanceId } });
    if (!row?.enabled || !row.url || !row.token || !row.accountId) throw new Error('Chatwoot provider is unavailable');
    return row;
  };
  return {
    current: (id, instanceId) => prisma.message.findMany({ where: { id, instanceId }, select: ROW_SELECT, take: 2 }),
    accountId: async (instanceId) => (await provider(instanceId)).accountId,
    reactChatwoot: async (instanceId, request) => {
      const row = await provider(instanceId);
      await chatwoot.post(chatwoot.trustedUrl(row.url, request.path), row.token, request.data);
    },
    persist: async (item) =>
      (
        await prisma.message.updateMany({
          where: {
            id: item.envelope.id,
            instanceId: item.instanceId,
            messageType: 'encReactionMessage',
            message: { equals: item.envelope.message },
          },
          data: { message: { reactionMessage: item.reaction }, messageType: 'reactionMessage' },
        })
      ).count === 1,
  };
}
