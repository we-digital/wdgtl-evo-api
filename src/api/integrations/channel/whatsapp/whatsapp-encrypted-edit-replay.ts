// Replays encrypted WhatsApp edits (secretEncryptedMessage, MESSAGE_EDIT) that EVO stored
// before it could open them. Same steps as the live path: decryptWhatsappSecretEdit, the
// native edit normalization/projection, the Chatwoot provider edit (new text + "edited"
// mark) and the EVO original row update with its EDITED audit row.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Prisma } from '@prisma/client';

import {
  chatwootProviderEditRequest,
  ChatwootProviderEditTarget,
  whatsappEditedContent,
} from '../../chatbot/chatwoot/utils/chatwoot-provider-edit-request';
import {
  LAST_WHATSAPP_PROVIDER_EDIT_TIMESTAMP,
  normalizedWhatsappEdit,
  projectNativeWhatsappEdit,
  qualifyNativeWhatsappEditKey,
} from './normalized-whatsapp-edit';
import { ORIGINAL_WHATSAPP_TIMESTAMP, originalWhatsappTimestamp } from './whatsapp-edit-restrictions';
import { decryptWhatsappSecretEdit, encryptedWhatsappEdit } from './whatsapp-secret-edit';

export type ReplayRow = {
  id: string;
  instanceId: string;
  key: any;
  message: any;
  messageType?: string | null;
  contextInfo: any;
  messageTimestamp: number;
  status: string | null;
  chatwootMessageId: number | null;
  chatwootConversationId: number | null;
  chatwootInboxId: number | null;
};

export type ReplayInstance = { id: string; name: string; ownerJid: string | null };

export type ReplayFilter = {
  since: Date;
  until?: Date;
  instanceNames?: string[];
  scope?: 'group' | 'dm' | 'all';
  chatwootMessageIds?: number[];
};

export interface ReplayReader {
  instances(): Promise<ReplayInstance[]>;
  envelopes(filter: ReplayFilter): Promise<ReplayRow[]>;
  originals(instanceId: string, targetId: string, fromMe: boolean, remoteJid: string): Promise<ReplayRow[]>;
}

export type ReplayItem = {
  instanceId: string;
  instanceName: string;
  original: ReplayRow;
  scope: 'group' | 'dm';
  fromMe: boolean;
  edit: { key: any; message: Record<string, any>; timestamp: number };
  projected: Record<string, any>;
  content: string;
};

export type ReplayPlan = {
  items: ReplayItem[];
  skipped: Record<string, number>;
  envelopes: number;
  planHash: string;
};

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function reason(error: unknown): string {
  return String((error as Error)?.message || error)
    .replace(/[^A-Za-z ]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .toLowerCase()
    .slice(0, 60);
}

export async function planEncryptedEditReplay(reader: ReplayReader, filter: ReplayFilter): Promise<ReplayPlan> {
  const instances = new Map((await reader.instances()).map((instance) => [instance.id, instance]));
  const envelopes = await reader.envelopes(filter);
  const skipped: Record<string, number> = {};
  const skip = (why: string) => (skipped[why] = (skipped[why] || 0) + 1);
  const latest = new Map<string, ReplayItem>();
  for (const envelope of envelopes) {
    const instance = instances.get(envelope.instanceId);
    const encrypted = encryptedWhatsappEdit(envelope.message);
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
    const originals = await reader.originals(
      envelope.instanceId,
      encrypted.targetMessageKey.id,
      key.fromMe,
      key.remoteJid,
    );
    if (originals.length !== 1) {
      skip(originals.length ? 'original_ambiguous' : 'original_missing');
      continue;
    }
    const original = originals[0];
    if (filter.chatwootMessageIds?.length && !filter.chatwootMessageIds.includes(original.chatwootMessageId)) {
      skip('chatwoot_message_filtered');
      continue;
    }
    if (original.status === 'DELETED') {
      skip('original_deleted');
      continue;
    }
    if (!original.chatwootMessageId || !original.chatwootConversationId) {
      skip('original_not_in_chatwoot');
      continue;
    }
    let item: ReplayItem;
    try {
      const decrypted = decryptWhatsappSecretEdit({
        envelopeKey: key,
        encrypted,
        envelopeTimestamp: Number(envelope.messageTimestamp),
        original: { key: original.key, message: original.message },
        ownJids: instance.ownerJid ? [instance.ownerJid] : [],
      });
      const edit = normalizedWhatsappEdit(decrypted.key, decrypted.message, decrypted.timestamp);
      qualifyNativeWhatsappEditKey(original.key, edit.key);
      const content = whatsappEditedContent(edit.message);
      if (content === undefined) throw new Error('Edited content is unavailable');
      item = {
        instanceId: instance.id,
        instanceName: instance.name,
        original,
        scope,
        fromMe: key.fromMe,
        edit,
        projected: projectNativeWhatsappEdit(original.message, edit),
        content,
      };
    } catch (error) {
      skip(`unapplicable:${reason(error)}`);
      continue;
    }
    const lastEdit = Number(original.contextInfo?.[LAST_WHATSAPP_PROVIDER_EDIT_TIMESTAMP]);
    if (Number.isSafeInteger(lastEdit) && lastEdit >= item.edit.timestamp) {
      skip('already_applied');
      continue;
    }
    const previous = latest.get(original.id);
    if (previous) skip('superseded_by_newer_edit');
    if (!previous || previous.edit.timestamp <= item.edit.timestamp) latest.set(original.id, item);
  }
  const items = [...latest.values()].sort((a, b) => a.original.id.localeCompare(b.original.id));
  const planHash = sha(
    items.map((item) => [
      item.original.id,
      item.original.message,
      item.original.status,
      item.edit.timestamp,
      sha(item.content),
    ]),
  ).slice(0, 16);
  return { items, skipped, envelopes: envelopes.length, planHash };
}

export function encryptedEditReplayReport(plan: ReplayPlan, sample: number[] = [], showText = false) {
  const byInbox: Record<string, { messages: number }> = {};
  for (const item of plan.items) {
    const bucket = `${item.scope}:inbox_${item.original.chatwootInboxId}:${item.fromMe ? 'from_me' : 'from_contact'}`;
    byInbox[bucket] = { messages: (byInbox[bucket]?.messages || 0) + 1 };
  }
  return {
    planHash: plan.planHash,
    envelopes: plan.envelopes,
    messagesToEdit: plan.items.length,
    skipped: plan.skipped,
    byInbox,
    samples: plan.items
      .filter((item) => sample.includes(item.original.chatwootMessageId))
      .map((item) => ({
        chatwootMessageId: item.original.chatwootMessageId,
        chatwootInboxId: item.original.chatwootInboxId,
        chatwootConversationId: item.original.chatwootConversationId,
        instance: item.instanceName,
        sourceId: `WAID:${item.edit.key.id}`,
        editedAt: new Date(item.edit.timestamp * 1000).toISOString(),
        newTextLength: item.content.length,
        newTextSha256: sha(item.content).slice(0, 12),
        ...(showText ? { newTextStart: item.content.slice(0, 40) } : {}),
      })),
  };
}

export interface ReplayWriter {
  current(originalId: string, instanceId: string): Promise<ReplayRow[]>;
  editChatwoot(instanceId: string, target: ChatwootProviderEditTarget): Promise<void>;
  persist(item: ReplayItem, source: ReplayRow, originalTimestamp: number): Promise<boolean>;
}

export async function applyEncryptedEditReplay(
  plan: ReplayPlan,
  writer: ReplayWriter,
  options: { paceMs?: number; sleep?: (ms: number) => Promise<void> } = {},
) {
  const result = { applied: 0, changedSincePlan: 0, chatwootFailed: 0, evoPersistFailed: 0 };
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (const [index, item] of plan.items.entries()) {
    // Spread the Chatwoot message updates (live UI broadcasts) instead of bursting them.
    if (index > 0 && options.paceMs) await sleep(options.paceMs);
    const fresh = await writer.current(item.original.id, item.instanceId);
    if (
      fresh.length !== 1 ||
      !isDeepStrictEqual(fresh[0].key, item.original.key) ||
      !isDeepStrictEqual(fresh[0].message, item.original.message) ||
      !isDeepStrictEqual(fresh[0].contextInfo ?? null, item.original.contextInfo ?? null) ||
      fresh[0].status !== item.original.status
    ) {
      result.changedSincePlan++;
      continue;
    }
    try {
      await writer.editChatwoot(item.instanceId, {
        messageId: item.original.chatwootMessageId,
        conversationId: item.original.chatwootConversationId,
        content: item.content,
        sourceId: `WAID:${item.edit.key.id}`,
        direction: item.original.key.fromMe ? 'outgoing' : 'incoming',
      });
    } catch {
      result.chatwootFailed++;
      continue;
    }
    const originalTimestamp = originalWhatsappTimestamp(fresh[0], fresh[0].status === 'EDITED');
    if (!originalTimestamp || !(await writer.persist(item, fresh[0], originalTimestamp))) {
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
  message: { findMany(args: any): Promise<any[]> };
  $queryRawUnsafe(query: string, ...values: unknown[]): Promise<any[]>;
  $transaction(work: (tx: any) => Promise<unknown>): Promise<unknown>;
};

const ROW_SELECT = {
  id: true,
  instanceId: true,
  key: true,
  message: true,
  messageType: true,
  contextInfo: true,
  messageTimestamp: true,
  status: true,
  chatwootMessageId: true,
  chatwootConversationId: true,
  chatwootInboxId: true,
};

export function prismaReplayReader(prisma: Prismaish): ReplayReader {
  return {
    instances: async () =>
      (await prisma.instance.findMany({ select: { id: true, name: true, ownerJid: true } })) as ReplayInstance[],
    envelopes: async (filter) => {
      const until = Math.floor((filter.until ?? new Date()).getTime() / 1000);
      const ids: { id: string }[] = await prisma.$queryRawUnsafe(
        `SELECT id FROM "Message" WHERE "messageType" = 'secretEncryptedMessage'
           AND message->'secretEncryptedMessage'->>'secretEncType' = '2'
           AND "messageTimestamp" >= $1 AND "messageTimestamp" < $2
         ORDER BY "messageTimestamp", id`,
        Math.floor(filter.since.getTime() / 1000),
        until,
      );
      const rows: ReplayRow[] = [];
      for (let i = 0; i < ids.length; i += 500)
        rows.push(
          ...(await prisma.message.findMany({
            where: { id: { in: ids.slice(i, i + 500).map((row) => row.id) } },
            select: ROW_SELECT,
          })),
        );
      return rows.sort((a, b) => a.messageTimestamp - b.messageTimestamp || a.id.localeCompare(b.id));
    },
    originals: (instanceId, targetId, fromMe, remoteJid) =>
      prisma.message.findMany({
        where: {
          instanceId,
          AND: [
            { key: { path: ['id'], equals: targetId } },
            { key: { path: ['fromMe'], equals: fromMe } },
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
  };
}

export function prismaReplayWriter(
  prisma: Prismaish,
  chatwoot: {
    trustedUrl(providerUrl: string, path: string): string;
    post(url: string, token: string, data: unknown): Promise<void>;
  },
): ReplayWriter {
  return {
    current: (id, instanceId) => prisma.message.findMany({ where: { id, instanceId }, select: ROW_SELECT, take: 2 }),
    editChatwoot: async (instanceId, target) => {
      const provider = await prisma.chatwoot.findUnique({ where: { instanceId } });
      if (!provider?.enabled || !provider.url || !provider.token || !provider.accountId)
        throw new Error('Chatwoot provider is unavailable');
      const request = chatwootProviderEditRequest(provider.accountId, target);
      await chatwoot.post(chatwoot.trustedUrl(provider.url, request.path), provider.token, request.data);
    },
    // The same CAS update and EDITED audit row as applyNativeWhatsappEdit.
    persist: async (item, source, originalTimestamp) => {
      let saved = false;
      await prisma.$transaction(async (tx) => {
        const update = await tx.message.updateMany({
          where: {
            id: source.id,
            instanceId: source.instanceId,
            key: { equals: source.key },
            message: { equals: source.message },
            contextInfo: { equals: source.contextInfo ?? Prisma.AnyNull },
            messageTimestamp: source.messageTimestamp,
            status: source.status,
          },
          data: {
            message: item.projected,
            contextInfo: {
              ...(source.contextInfo || {}),
              [ORIGINAL_WHATSAPP_TIMESTAMP]: originalTimestamp,
              [LAST_WHATSAPP_PROVIDER_EDIT_TIMESTAMP]: item.edit.timestamp,
            },
            status: 'EDITED',
          },
        });
        if (update.count !== 1) return;
        await tx.messageUpdate.create({
          data: {
            fromMe: item.edit.key.fromMe,
            keyId: item.edit.key.id,
            remoteJid: source.key.remoteJid,
            status: 'EDITED',
            instanceId: source.instanceId,
            messageId: source.id,
          },
        });
        saved = true;
      });
      return saved;
    },
  };
}
