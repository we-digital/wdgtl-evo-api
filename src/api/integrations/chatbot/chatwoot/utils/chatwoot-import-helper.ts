import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { InstanceDto } from '@api/dto/instance.dto';
import { ChatwootDto } from '@api/integrations/chatbot/chatwoot/dto/chatwoot.dto';
import { postgresClient } from '@api/integrations/chatbot/chatwoot/libs/postgres.client';
import { ChatwootService } from '@api/integrations/chatbot/chatwoot/services/chatwoot.service';
import { acknowledgedMultipartSourceIds } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-delivery-status';
import { activateChatwootHistorySourceGuards } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-history-source-guard';
import {
  filterImportableHistoryMessages,
  isGroupJid,
  isLidJid,
  isPhoneJid,
  toCanonicalHistoryJid,
  toChatwootSourceId,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-history-sync';
import {
  assertIgnoredEditOriginalIdentity,
  CONFLICTING_TEXT_EDIT_REJECTION,
  IgnoredHistoryEditKind,
  IgnoredHistoryEditProof,
  isKnownUnavailableNullEdit,
  isSameNativeTextEditConflict,
  unavailableOriginalEditProof,
  UnavailableOriginalEditState,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-ignored-history-edit';
import { resolveProviderHistoryConversations } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-provider-conversation';
import {
  retainedButtons,
  retainedTemplate,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-retained-history-formats';
import {
  SupersededHistoryEdit,
  supersededHistoryEditContent,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-superseded-history-edit';
import { Chatwoot, configService } from '@config/env.config';
import { Logger } from '@config/logger.config';
import { inbox } from '@figuro/chatwoot-sdk';
import { Chatwoot as ChatwootModel, Contact, Message } from '@prisma/client';
import { incomingWhatsappName, whatsappContactName } from '@utils/whatsapp-contact-name';
import { proto } from 'baileys';
import type { Pool } from 'pg';

type ChatwootUser = {
  user_type: string;
  user_id: number;
};

type FksChatwoot = {
  identity_key: string;
  contact_id: string;
  conversation_id: string;
};

type firstLastTimestamp = {
  first: number;
  last: number;
};

type HistoryIdentity = firstLastTimestamp & {
  identityKey: string;
  identifier: string;
  phoneNumber: string | null;
  name: string;
};

type HistoryBridgeRow = {
  id: string | number;
  inbox_id: string | number;
  conversation_id: string | number;
  // EVO stores the conversation display id, not the database id.
  conversation_display_id: string | number;
  message_type: string | number;
  source_id: string | null;
  additional_attributes?: unknown;
};

type IWebMessageInfo = Omit<proto.IWebMessageInfo, 'key'> & Partial<Pick<proto.IWebMessageInfo, 'key'>>;

export type HistoryMessageImportOptions = {
  messages?: Message[];
  identityNames?: Map<string, string>;
  identityTimestamps?: Map<string, firstLastTimestamp>;
  identityPushNames?: Map<string, string>;
  database?: Pool;
  chatwootUser?: ChatwootUser;
  // Marks for Chatwoot (messageKindMarks) by the id of the message in EVO.
  kindMarks?: Map<string, object>;
};

class ChatwootImport {
  private logger = new Logger('ChatwootImport');
  private historyMessages = new Map<string, Message[]>();
  private historyContacts = new Map<string, Contact[]>();
  private historyIdentityNames = new Map<string, Map<string, string>>();

  public addHistoryMessages(instance: InstanceDto, messagesRaw: Message[]) {
    const actualValue = this.historyMessages.has(instance.instanceName)
      ? this.historyMessages.get(instance.instanceName)
      : [];
    for (const message of messagesRaw) actualValue.push(message);
    this.historyMessages.set(instance.instanceName, actualValue);
  }

  public addHistoryContacts(instance: InstanceDto, contactsRaw: Contact[]) {
    const actualValue = this.historyContacts.has(instance.instanceName)
      ? this.historyContacts.get(instance.instanceName)
      : [];
    for (const contact of contactsRaw) actualValue.push(contact);
    this.historyContacts.set(instance.instanceName, actualValue);
  }

  public addHistoryIdentityNames(instance: InstanceDto, identityNames: Map<string, string>) {
    const current = this.historyIdentityNames.get(instance.instanceName) || new Map<string, string>();
    identityNames.forEach((name, jid) => current.set(jid, name));
    this.historyIdentityNames.set(instance.instanceName, current);
  }

  public deleteHistoryMessages(instance: InstanceDto) {
    this.historyMessages.delete(instance.instanceName);
  }

  public deleteHistoryContacts(instance: InstanceDto) {
    this.historyContacts.delete(instance.instanceName);
  }

  public deleteHistoryIdentityNames(instance: InstanceDto) {
    this.historyIdentityNames.delete(instance.instanceName);
  }

  public clearAll(instance: InstanceDto) {
    this.deleteHistoryMessages(instance);
    this.deleteHistoryContacts(instance);
    this.deleteHistoryIdentityNames(instance);
  }

  public getHistoryMessagesLenght(instance: InstanceDto) {
    return this.historyMessages.get(instance.instanceName)?.length ?? 0;
  }

  public async importHistoryContacts(instance: InstanceDto, provider: ChatwootDto) {
    try {
      if (this.getHistoryMessagesLenght(instance) > 0) {
        return;
      }

      const pgClient = postgresClient.getChatwootConnection();

      let totalContactsImported = 0;

      const contacts = this.historyContacts.get(instance.instanceName) || [];
      if (contacts.length === 0) {
        return 0;
      }

      let contactsChunk: Contact[] = this.sliceIntoChunks(contacts, 3000);
      while (contactsChunk.length > 0) {
        const labelSql = `SELECT id FROM labels WHERE title = '${provider.nameInbox}' AND account_id = ${provider.accountId} LIMIT 1`;

        let labelId = (await pgClient.query(labelSql))?.rows[0]?.id;

        if (!labelId) {
          // creating label in chatwoot db and getting the id
          const sqlLabel = `INSERT INTO labels (title, color, show_on_sidebar, account_id, created_at, updated_at) VALUES ('${provider.nameInbox}', '#34039B', true, ${provider.accountId}, NOW(), NOW()) RETURNING id`;

          labelId = (await pgClient.query(sqlLabel))?.rows[0]?.id;
        }

        // inserting contacts in chatwoot db
        // A number another contact already holds (a Telegram contact merged by number,
        // a LID or older duplicate) is not inserted again: live ingress finds that
        // contact by phone, and a second same-number contact found first by identifier
        // breaks every conversation bound to the original one.
        const bindInsert: (string | number)[] = [provider.accountId];
        const rows: string[] = [];

        for (const contact of contactsChunk) {
          const isGroup = this.isIgnorePhoneNumber(contact.remoteJid);

          const contactName = isGroup
            ? `${contact.pushName} (GROUP)`
            : whatsappContactName(contact.pushName) || contact.remoteJid.split('@')[0];
          bindInsert.push(contactName);
          const bindName = `$${bindInsert.length}::text`;

          let bindPhoneNumber: string;
          if (!isGroup) {
            bindInsert.push(`+${contact.remoteJid.split('@')[0]}`);
            bindPhoneNumber = `$${bindInsert.length}::text`;
          } else {
            bindPhoneNumber = 'NULL::text';
          }
          bindInsert.push(contact.remoteJid);
          const bindIdentifier = `$${bindInsert.length}::text`;

          rows.push(`(${bindName}, ${bindPhoneNumber}, ${bindIdentifier})`);
        }
        const sqlInsert = `INSERT INTO contacts
          (name, phone_number, account_id, identifier, created_at, updated_at)
          SELECT incoming.name, incoming.phone_number, $1::integer, incoming.identifier, NOW(), NOW()
          FROM (VALUES ${rows.join(', ')}) AS incoming(name, phone_number, identifier)
          WHERE incoming.phone_number IS NULL OR NOT EXISTS (
            SELECT 1 FROM contacts other
            WHERE other.account_id = $1::integer
              AND other.phone_number = incoming.phone_number
              AND other.identifier IS DISTINCT FROM incoming.identifier
          )
          ON CONFLICT (identifier, account_id)
                       DO UPDATE SET
                        name = CASE WHEN contacts.identifier LIKE '%@g.us'
                          OR contacts.name IS NULL OR btrim(contacts.name) = ''
                          OR lower(btrim(contacts.name)) IN ('voce', 'você')
                          OR contacts.name = split_part(contacts.identifier, '@', 1)
                          OR contacts.name = contacts.phone_number
                          THEN EXCLUDED.name ELSE contacts.name END,
                        phone_number = EXCLUDED.phone_number,
                        updated_at = NOW()`;

        totalContactsImported += (await pgClient.query(sqlInsert, bindInsert))?.rowCount ?? 0;

        const sqlTags = `SELECT id FROM tags WHERE name = '${provider.nameInbox}' LIMIT 1`;

        const tagData = (await pgClient.query(sqlTags))?.rows[0];
        let tagId = tagData?.id;

        const sqlTag = `INSERT INTO tags (name, taggings_count) VALUES ('${provider.nameInbox}', ${totalContactsImported}) ON CONFLICT (name) DO UPDATE SET taggings_count = tags.taggings_count + ${totalContactsImported} RETURNING id`;

        tagId = (await pgClient.query(sqlTag))?.rows[0]?.id;

        await pgClient.query(sqlTag);

        // Only contacts this import holds by identifier; skipped numbers have none.
        await pgClient.query(
          `INSERT INTO taggings (tag_id, taggable_type, taggable_id, context, created_at)
           SELECT $1::integer, $2::text, contact.id, $3::text, NOW() FROM contacts contact
           WHERE contact.account_id = $4::integer AND contact.identifier = ANY($5::text[])`,
          [tagId, 'Contact', 'labels', provider.accountId, contactsChunk.map((contact) => contact.remoteJid)],
        );

        contactsChunk = this.sliceIntoChunks(contacts, 3000);
      }

      this.deleteHistoryContacts(instance);

      return totalContactsImported;
    } catch (error) {
      this.logger.error(`Error on import history contacts: ${error.toString()}`);
    }
  }

  public async getExistingSourceIds(
    sourceIds: string[],
    conversationId?: number,
    inboxId?: number,
    database?: Pool,
  ): Promise<Set<string>> {
    try {
      const existingSourceIdsSet = new Set<string>();

      if (sourceIds.length === 0) {
        return existingSourceIdsSet;
      }

      const canonicalSourceIds = [...new Set(sourceIds.map(toChatwootSourceId))];
      const sourceIdAliases = [
        ...new Set(canonicalSourceIds.flatMap((sourceId) => [sourceId, sourceId.slice('WAID:'.length)])),
      ];
      const pgClient = database || postgresClient.getChatwootConnection();

      const params: Array<string[] | number> = [sourceIdAliases];
      const filters = ['source_id = ANY($1)'];
      if (conversationId) {
        // Callers pass the conversation display id (what EVO stores and the API
        // routes use). Display ids are unique per inbox, database ids are not them.
        params.push(conversationId);
        filters.push(
          `conversation_id = (SELECT c.id FROM conversations c WHERE c.display_id = $${params.length} AND c.inbox_id = messages.inbox_id)`,
        );
      }
      if (inboxId) {
        params.push(inboxId);
        filters.push(`inbox_id = $${params.length}`);
      }

      const query = `SELECT source_id FROM messages WHERE ${filters.join(' AND ')}`;

      const result = await pgClient.query(query, params);
      const requestedCanonicalSourceIds = new Set(canonicalSourceIds);
      for (const row of result.rows) {
        if (typeof row.source_id !== 'string') continue;
        const canonicalSourceId = toChatwootSourceId(row.source_id);
        if (requestedCanonicalSourceIds.has(canonicalSourceId)) {
          existingSourceIdsSet.add(canonicalSourceId);
        }
      }

      return existingSourceIdsSet;
    } catch (error) {
      this.logger.error('Error on getExistingSourceIds');
      throw error;
    }
  }

  public async getVerifiedRecoverySourceIds(
    messages: Message[],
    inboxId: number,
    provider: ChatwootModel,
  ): Promise<Set<string>> {
    const requested = new Map(
      messages.map((message) => [toChatwootSourceId((message.key as { id: string }).id), message]),
    );
    if (!requested.size) return new Set();
    const aliases = Array.from(requested.keys()).flatMap((id) => [id, id.slice('WAID:'.length)]);
    const result = await postgresClient.getChatwootConnection().query(
      `SELECT m.source_id, m.account_id, m.message_type, m.private,
         c.account_id AS conversation_account_id, c.inbox_id AS conversation_inbox_id
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE m.inbox_id = $1 AND m.source_id = ANY($2::text[])`,
      [inboxId, aliases],
    );
    const existing = new Set<string>();
    for (const target of result.rows) {
      const sourceId = toChatwootSourceId(target.source_id);
      const message = requested.get(sourceId);
      const key = message?.key as { fromMe: boolean } | undefined;
      if (
        !key ||
        existing.has(sourceId) ||
        target.private !== false ||
        Number(target.account_id) !== Number(provider.accountId) ||
        Number(target.conversation_account_id) !== Number(provider.accountId) ||
        Number(target.conversation_inbox_id) !== inboxId ||
        Number(target.message_type) !== (key.fromMe ? 1 : 0)
      ) {
        throw new Error('Recovery destination source identity, account or direction is ambiguous');
      }
      existing.add(sourceId);
    }
    return existing;
  }

  public async reconcileOutboundHistoryBindings(messages: Message[], inboxId: number): Promise<Set<string>> {
    const candidates = messages.filter((message) => {
      const key = message.key as { fromMe?: unknown };
      return key?.fromMe === true && Number.isSafeInteger(message.chatwootMessageId) && message.chatwootMessageId! > 0;
    });
    const reconciled = new Set<string>();
    if (candidates.length === 0) return reconciled;

    for (const message of candidates) {
      if (
        (message.chatwootInboxId != null &&
          (!Number.isSafeInteger(message.chatwootInboxId) || message.chatwootInboxId !== inboxId)) ||
        !Number.isSafeInteger(message.chatwootConversationId) ||
        message.chatwootConversationId! <= 0
      ) {
        throw new Error('Outbound history binding does not match the recovery destination');
      }
    }

    const pool = postgresClient.getChatwootConnection();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('LOCK TABLE messages IN SHARE ROW EXCLUSIVE MODE');
      const messageIds = candidates.map((message) => message.chatwootMessageId);
      const sourceIds = candidates.map((message) => toChatwootSourceId((message.key as { id: string }).id));
      const sourceIdAliases = [...new Set(sourceIds.flatMap((sourceId) => [sourceId, sourceId.slice('WAID:'.length)]))];
      const result = await client.query(
        `SELECT m.id, m.inbox_id, m.conversation_id, c.display_id AS conversation_display_id, m.message_type,
                m.source_id, m.additional_attributes
         FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.id = ANY($1::bigint[])
            OR (m.inbox_id = $2 AND m.source_id = ANY($3::text[]))
         FOR UPDATE OF m`,
        [messageIds, inboxId, sourceIdAliases],
      );
      const rows = result.rows as HistoryBridgeRow[];
      const rowsById = new Map(rows.map((row) => [Number(row.id), row]));

      for (const message of candidates) {
        const sourceId = toChatwootSourceId((message.key as { id: string }).id);
        const bridgeId = Number(message.chatwootMessageId);
        const bridge = rowsById.get(bridgeId);
        if (
          !bridge ||
          Number(bridge.inbox_id) !== inboxId ||
          Number(bridge.conversation_display_id) !== message.chatwootConversationId ||
          Number(bridge.message_type) !== 1
        ) {
          throw new Error('Outbound history binding does not match an outgoing Chatwoot message');
        }

        const duplicate = rows.find(
          (row) =>
            Number(row.id) !== bridgeId &&
            Number(row.inbox_id) === inboxId &&
            typeof row.source_id === 'string' &&
            toChatwootSourceId(row.source_id) === sourceId,
        );
        if (duplicate) {
          throw new Error('Outbound history binding conflicts with an existing Chatwoot source id');
        }
        const multipartSources = acknowledgedMultipartSourceIds(bridge.additional_attributes, bridge.source_id);
        const multipartAcknowledged = multipartSources?.has(sourceId) === true;
        if (bridge.source_id && toChatwootSourceId(bridge.source_id) !== sourceId && !multipartAcknowledged) {
          throw new Error('Outbound history binding has a conflicting Chatwoot source id');
        }
        if (multipartAcknowledged) {
          const aliases = [...multipartSources!].flatMap((id) => [id, id.slice('WAID:'.length)]);
          const owners = await client.query(
            'SELECT id FROM messages WHERE inbox_id = $1 AND source_id = ANY($2::text[]) FOR UPDATE',
            [inboxId, aliases],
          );
          if (owners.rows.length !== 1 || Number(owners.rows[0].id) !== bridgeId) {
            throw new Error('Outbound multipart history binding has conflicting source owners');
          }
        }
        // Legacy native sends can omit the inbox binding. Accept them only when the locked
        // destination row already proves the exact source, conversation, inbox and direction.
        if (message.chatwootInboxId == null && !bridge.source_id) {
          throw new Error('Outbound history binding lacks a proven destination source id');
        }
        const canonicalSourceId = multipartAcknowledged ? toChatwootSourceId(bridge.source_id!) : sourceId;
        if (bridge.source_id !== canonicalSourceId) {
          await client.query('UPDATE messages SET source_id = $1, updated_at = NOW() WHERE id = $2', [
            canonicalSourceId,
            bridgeId,
          ]);
        }
        reconciled.add(sourceId);
      }

      await client.query('COMMIT');
      return reconciled;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  public async captureUnavailableOriginalEdit(
    source: Message,
    target: Message,
    state: UnavailableOriginalEditState,
    inboxId: number,
    provider: ChatwootModel,
  ) {
    const proof = unavailableOriginalEditProof(source, target, state, Number(provider.accountId), inboxId);
    const aliases = [proof.targetSourceId, (target.key as { id: string }).id];
    const result = await postgresClient
      .getChatwootConnection()
      .query('SELECT id FROM messages WHERE inbox_id = $1 AND source_id = ANY($2::text[])', [inboxId, aliases]);
    if (result.rows.length !== 0)
      throw new Error('Unavailable edit original has a destination; preserve the existing original instead');
    return proof;
  }

  public async verifyImportedHistoryEditOriginal(original: Message, inboxId: number, provider: ChatwootModel) {
    const key = original.key as { id: string; remoteJid: string; remoteJidAlt?: string; fromMe: boolean };
    if (
      original.chatwootMessageId != null ||
      original.chatwootInboxId != null ||
      original.chatwootConversationId != null
    )
      throw new Error('Imported edit original already has native destination pointers');
    const sourceId = toChatwootSourceId(key.id);
    const peer =
      isLidJid(key.remoteJid) && isPhoneJid(key.remoteJidAlt) ? toCanonicalHistoryJid(key.remoteJidAlt) : key.remoteJid;
    const result = await postgresClient.getChatwootConnection().query(
      `SELECT m.id, m.message_type, m.private, c.display_id, contact.identifier AS provider_peer,
        pc.peer AS bound_peer, pc.provider AS bound_provider,
        (ci.id IS NOT NULL AND ci.contact_id = contact.id AND ci.inbox_id = c.inbox_id) AS contact_inbox_matches
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       JOIN contacts contact ON contact.id = c.contact_id AND contact.account_id = c.account_id
       JOIN provider_conversation_bindings pc ON pc.conversation_id = c.id
         AND pc.account_id = c.account_id AND pc.inbox_id = c.inbox_id AND pc.provider = 'whatsapp'
       JOIN contact_inboxes ci ON ci.id = c.contact_inbox_id
       WHERE m.account_id = $1 AND c.account_id = $1 AND m.inbox_id = $2 AND c.inbox_id = $2
         AND m.source_id = ANY($3::text[])`,
      [Number(provider.accountId), inboxId, [sourceId, key.id]],
    );
    const row = result.rows[0];
    if (
      result.rows.length !== 1 ||
      row.private !== false ||
      Number(row.message_type) !== (key.fromMe ? 1 : 0) ||
      row.provider_peer !== peer ||
      row.bound_peer !== peer ||
      row.bound_provider !== 'whatsapp' ||
      row.contact_inbox_matches !== true ||
      !Number.isSafeInteger(Number(row.id)) ||
      Number(row.id) < 1 ||
      !Number.isSafeInteger(Number(row.display_id)) ||
      Number(row.display_id) < 1
    )
      throw new Error('Imported edit original lacks a unique current scoped destination');
    return {
      sourceId,
      nativeVersionSHA256: createHash('sha256').update(JSON.stringify(original)).digest('hex'),
      destinationMessageId: Number(row.id),
      destinationConversationId: Number(row.display_id),
    };
  }

  public async captureIgnoredHistoryEdit(
    envelope: Message,
    original: Message,
    inboxId: number,
    provider: ChatwootModel,
    kind: IgnoredHistoryEditKind,
    rejection: string,
    importedOriginal?: {
      sourceId: string;
      nativeVersionSHA256: string;
      destinationMessageId: number;
      destinationConversationId: number;
    },
  ): Promise<IgnoredHistoryEditProof> {
    assertIgnoredEditOriginalIdentity(envelope, original);
    const sameNativeConflict = envelope.id === original.id && isSameNativeTextEditConflict(envelope);
    if (sameNativeConflict && (kind !== 'conflicting' || rejection !== CONFLICTING_TEXT_EDIT_REJECTION))
      throw new Error('Ignored provider edit representation differs');
    const key = original.key as { id: string; remoteJid: string; remoteJidAlt?: string; fromMe: boolean };
    const nativeAlias =
      isLidJid(key.remoteJid) && isPhoneJid(key.remoteJidAlt) ? toCanonicalHistoryJid(key.remoteJidAlt) : undefined;
    const sourceId = toChatwootSourceId(key.id);
    const result = await postgresClient.getChatwootConnection().query(
      `SELECT m.id, m.message_type, m.private, m.content, m.content_attributes,
         to_jsonb(m) AS message_snapshot, c.display_id, contact.identifier AS provider_peer,
         pc.peer AS bound_peer, to_jsonb(pc) AS binding_snapshot, to_jsonb(ci) AS contact_inbox_snapshot,
         (ci.id IS NOT NULL AND ci.contact_id = contact.id AND ci.inbox_id = c.inbox_id) AS contact_inbox_matches,
         COALESCE((SELECT jsonb_agg(jsonb_build_object('attachment', to_jsonb(a), 'blob', to_jsonb(b)) ORDER BY a.id)
           FROM attachments a
           LEFT JOIN active_storage_attachments asa ON asa.record_type = 'Attachment' AND asa.record_id = a.id AND asa.name = 'file'
           LEFT JOIN active_storage_blobs b ON b.id = asa.blob_id WHERE a.message_id = m.id), '[]'::jsonb) AS attachments
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       JOIN contacts contact ON contact.id = c.contact_id AND contact.account_id = c.account_id
       LEFT JOIN provider_conversation_bindings pc ON pc.conversation_id = c.id
         AND pc.account_id = c.account_id AND pc.inbox_id = c.inbox_id AND pc.provider = 'whatsapp'
       LEFT JOIN contact_inboxes ci ON ci.id = c.contact_inbox_id
       WHERE m.account_id = $1 AND c.account_id = $1 AND m.inbox_id = $2 AND c.inbox_id = $2
         AND m.source_id = ANY($3::text[])`,
      [Number(provider.accountId), inboxId, [sourceId, key.id]],
    );
    const target = result.rows[0];
    const attributes =
      typeof target?.content_attributes === 'string'
        ? JSON.parse(target.content_attributes)
        : target?.content_attributes;
    const attachments = target?.attachments;
    // Only the same-batch ordinary importer supplies this receipt, after its normal
    // destination and (for media) physical-byte checks. Keep the authentic native
    // row unchanged: imported history does not invent native Chatwoot pointers.
    const importedOriginalMatches =
      importedOriginal?.sourceId === sourceId &&
      importedOriginal?.nativeVersionSHA256 === createHash('sha256').update(JSON.stringify(original)).digest('hex') &&
      original.chatwootMessageId == null &&
      original.chatwootInboxId == null &&
      original.chatwootConversationId == null &&
      importedOriginal.destinationMessageId === Number(target?.id) &&
      importedOriginal.destinationConversationId === Number(target?.display_id) &&
      target?.contact_inbox_matches === true &&
      Boolean(target?.contact_inbox_snapshot) &&
      target?.binding_snapshot?.provider === 'whatsapp' &&
      target?.bound_peer === (nativeAlias || key.remoteJid);
    const nativePointersMatch =
      original.chatwootMessageId != null &&
      original.chatwootInboxId != null &&
      original.chatwootConversationId != null &&
      Number(original.chatwootMessageId) === Number(target?.id) &&
      Number(original.chatwootInboxId) === inboxId &&
      Number(original.chatwootConversationId) === Number(target?.display_id);
    // A merged person's identifier can belong to another channel. A scoped native
    // binding proves the WA alias; without a binding require all native pointers
    // plus the exact PN contact and CI, never a guessed cross-channel identity.
    const nativeAliasMatches =
      Boolean(nativeAlias) &&
      target?.contact_inbox_matches === true &&
      Boolean(target?.contact_inbox_snapshot) &&
      ((target?.binding_snapshot?.provider === 'whatsapp' &&
        target.bound_peer === nativeAlias &&
        (target.provider_peer === nativeAlias || nativePointersMatch)) ||
        (target?.binding_snapshot === null &&
          target.bound_peer === null &&
          nativePointersMatch &&
          target.provider_peer === nativeAlias));
    const providerPeerMatches = target?.provider_peer === key.remoteJid || nativeAliasMatches;
    if (
      result.rows.length !== 1 ||
      target.private !== false ||
      attributes?.deleted === true ||
      !providerPeerMatches ||
      Number(target.message_type) !== (key.fromMe ? 1 : 0) ||
      (!nativePointersMatch && !importedOriginalMatches) ||
      !Array.isArray(attachments) ||
      attachments.some((item: any) => !item.blob || !item.blob.key || Number(item.blob.byte_size) <= 0) ||
      (!(typeof target.content === 'string' && target.content.length > 0) && attachments.length === 0)
    )
      throw new Error('Ignored provider edit lacks a unique current scoped original destination');
    return {
      version: 1,
      ...(sameNativeConflict ? { editRepresentation: 'same_native_type_conflict' as const } : {}),
      kind,
      rejection,
      editSourceId: toChatwootSourceId((envelope.key as { id: string }).id),
      editNativeId: envelope.id,
      targetSourceId: sourceId,
      targetNativeId: original.id,
      peer: key.remoteJid,
      direction: key.fromMe ? 'outgoing' : 'incoming',
      accountId: Number(provider.accountId),
      inboxId,
      destinationMessageId: Number(target.id),
      destinationConversationId: Number(target.display_id),
      nativeVersionSHA256: createHash('sha256').update(JSON.stringify(original)).digest('hex'),
      destinationVersionSHA256: createHash('sha256').update(JSON.stringify(target)).digest('hex'),
    };
  }

  public async captureSupersededHistoryEdit(
    envelope: Message,
    original: Message,
    inboxId: number,
    provider: ChatwootModel,
    qualified: SupersededHistoryEdit,
  ): Promise<IgnoredHistoryEditProof & { newerSourceEdit: SupersededHistoryEdit['audit'] }> {
    const capture = () =>
      this.captureIgnoredHistoryEdit(
        envelope,
        original,
        inboxId,
        provider,
        'conflicting',
        'retained_edit_superseded_by_authenticated_newer_source',
      );
    const before = await capture();
    const current = await postgresClient
      .getChatwootConnection()
      .query('SELECT content,content_attributes FROM messages WHERE id=$1 AND account_id=$2 AND inbox_id=$3', [
        before.destinationMessageId,
        Number(provider.accountId),
        inboxId,
      ]);
    const row = current.rows[0];
    const attributes =
      typeof row?.content_attributes === 'string' ? JSON.parse(row.content_attributes) : row?.content_attributes;
    if (
      current.rows.length !== 1 ||
      row?.content !== supersededHistoryEditContent(qualified.recovered) ||
      attributes?.edited !== true ||
      !attributes?.edited_at ||
      attributes?.deleted === true
    )
      throw new Error('Superseded provider edit latest authenticated destination payload is unproved');
    const after = await capture();
    if (!isDeepStrictEqual(before, after))
      throw new Error('Superseded provider edit destination or media rotated during qualification');
    return { ...after, newerSourceEdit: qualified.audit };
  }

  public async reconcileProviderHistoryEdits(
    messages: Message[],
    inboxId: number,
    provider: ChatwootModel,
    evolution: ChatwootService,
    requireExistingTarget = false,
    importedOriginal?: {
      sourceId: string;
      recoveredVersionSHA256: string;
      destinationMessageId: number;
      destinationConversationId: number;
    },
    onUnqualifiedNullEdit?: (message: Message) => Promise<void>,
  ): Promise<Map<string, 'preserved_existing_source_payload_unavailable'>> {
    const edited = messages;
    const preserved = new Map<string, 'preserved_existing_source_payload_unavailable'>();
    if (!edited.length) return preserved;
    const pool = postgresClient.getChatwootConnection();
    for (const message of edited) {
      const key = message.key as { id: string; fromMe: boolean; remoteJid: string; remoteJidAlt?: string };
      const sourceId = toChatwootSourceId(key.id);
      const payload = message.message as any;
      if (
        payload === null ||
        (payload && typeof payload === 'object' && !Array.isArray(payload) && Object.keys(payload).length === 0)
      ) {
        const textEdit = ['conversation', 'extendedTextMessage'].includes(message.messageType);
        const nativeAlias =
          ['conversation', 'extendedTextMessage', 'documentMessage', 'audioMessage'].includes(message.messageType) &&
          payload === null &&
          isLidJid(key.remoteJid) &&
          isPhoneJid(key.remoteJidAlt)
            ? toCanonicalHistoryJid(key.remoteJidAlt)
            : undefined;
        const documentEdit = message.messageType === 'documentMessage' && payload === null;
        const audioEdit = message.messageType === 'audioMessage';
        if (
          ['contactMessage', 'albumMessage'].includes(message.messageType) &&
          onUnqualifiedNullEdit &&
          isKnownUnavailableNullEdit(message)
        ) {
          await onUnqualifiedNullEdit(message);
          continue;
        }
        if (message.messageType !== 'imageMessage' && !textEdit && !documentEdit && !audioEdit)
          throw new Error('Empty provider edit is not a known image, text, audio or NULL document');
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await client.query(
            `SELECT m.id, m.message_type, c.display_id, m.private, m.content_attributes, m.content, contact.identifier AS provider_peer,
               pc.peer AS bound_peer, to_jsonb(pc) AS binding_snapshot, to_jsonb(ci) AS contact_inbox_snapshot,
               (ci.id IS NOT NULL AND ci.contact_id = contact.id AND ci.inbox_id = c.inbox_id) AS contact_inbox_matches,
               EXISTS (SELECT 1 FROM attachments a
                 JOIN active_storage_attachments asa ON asa.record_type = 'Attachment'
                   AND asa.record_id = a.id AND asa.name = 'file'
                 JOIN active_storage_blobs b ON b.id = asa.blob_id
                 WHERE a.message_id = m.id AND a.file_type = 0 AND b.content_type LIKE 'image/%') AS has_image,
               ((SELECT COUNT(*) FROM attachments a WHERE a.message_id = m.id) = 1
                 AND (SELECT COUNT(*) FROM attachments a
                   JOIN active_storage_attachments asa ON asa.record_type = 'Attachment'
                     AND asa.record_id = a.id AND asa.name = 'file'
                   JOIN active_storage_blobs b ON b.id = asa.blob_id
                   WHERE a.message_id = m.id AND a.file_type = 3 AND b.content_type IN ('application/pdf', 'application/msword')
                     AND b.byte_size > 0 AND length(b.key) > 0) = 1) AS has_preservable_document,
               ((SELECT COUNT(*) FROM attachments a WHERE a.message_id = m.id) = 1
                 AND (SELECT COUNT(*) FROM attachments a
                   JOIN active_storage_attachments asa ON asa.record_type = 'Attachment'
                     AND asa.record_id = a.id AND asa.name = 'file'
                   JOIN active_storage_blobs b ON b.id = asa.blob_id
                   WHERE a.message_id = m.id AND a.file_type = 1 AND b.content_type LIKE 'audio/%'
                     AND b.byte_size > 0 AND length(b.key) > 0) = 1) AS has_audio
             FROM messages m JOIN conversations c ON c.id = m.conversation_id
             JOIN contacts contact ON contact.id = c.contact_id AND contact.account_id = c.account_id
             LEFT JOIN provider_conversation_bindings pc ON pc.conversation_id = c.id
               AND pc.account_id = c.account_id AND pc.inbox_id = c.inbox_id
             LEFT JOIN contact_inboxes ci ON ci.id = c.contact_inbox_id
             WHERE m.account_id = $1 AND c.account_id = $1 AND m.inbox_id = $2
               AND c.inbox_id = $2 AND m.source_id = ANY($3::text[]) FOR UPDATE OF m`,
            [Number(provider.accountId), inboxId, [sourceId, key.id]],
          );
          const target = result.rows[0];
          let attributes: any;
          let malformedAttributes = false;
          try {
            attributes =
              typeof target?.content_attributes === 'string'
                ? JSON.parse(target.content_attributes)
                : target?.content_attributes;
          } catch (error) {
            if (!onUnqualifiedNullEdit || !isKnownUnavailableNullEdit(message)) throw error;
            malformedAttributes = true;
          }
          const nativePeerMatches =
            target?.provider_peer === key.remoteJid ||
            (nativeAlias &&
              target?.provider_peer === nativeAlias &&
              target?.contact_inbox_matches === true &&
              Boolean(target?.contact_inbox_snapshot) &&
              (target.binding_snapshot === null ||
                (target.binding_snapshot?.provider === 'whatsapp' && target.bound_peer === nativeAlias)));
          if (
            result.rows.length !== 1 ||
            malformedAttributes ||
            target.private !== false ||
            (textEdit
              ? typeof target.content !== 'string' ||
                target.content.length === 0 ||
                !key.remoteJid ||
                !nativePeerMatches ||
                message.chatwootMessageId == null ||
                message.chatwootInboxId == null ||
                message.chatwootConversationId == null
              : documentEdit
                ? target.has_preservable_document !== true
                : audioEdit
                  ? target.has_audio !== true
                  : target.has_image !== true) ||
            ((documentEdit || audioEdit) &&
              (!key.remoteJid ||
                !nativePeerMatches ||
                message.chatwootMessageId == null ||
                message.chatwootInboxId == null ||
                message.chatwootConversationId == null)) ||
            attributes?.deleted === true ||
            Number(target.message_type) !== (key.fromMe ? 1 : 0) ||
            (message.chatwootMessageId != null && Number(message.chatwootMessageId) !== Number(target.id)) ||
            (message.chatwootInboxId != null && Number(message.chatwootInboxId) !== inboxId) ||
            (message.chatwootConversationId != null &&
              Number(message.chatwootConversationId) !== Number(target.display_id))
          ) {
            if (onUnqualifiedNullEdit && isKnownUnavailableNullEdit(message)) {
              await onUnqualifiedNullEdit(message);
              await client.query('COMMIT');
              continue;
            }
            throw new Error(
              'Empty provider edit lacks a unique matching destination image, text, audio or supported document',
            );
          }
          await client.query('COMMIT');
          preserved.set(sourceId, 'preserved_existing_source_payload_unavailable');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
        continue;
      }
      const content =
        payload?.conversation ??
        payload?.extendedTextMessage?.text ??
        payload?.imageMessage?.caption ??
        payload?.videoMessage?.caption ??
        payload?.documentMessage?.caption;
      if (typeof content !== 'string')
        throw new Error('Retained provider edit content is unavailable for reconciliation');
      const result = await pool.query(
        `SELECT m.id, m.message_type, m.content, m.content_attributes, m.private, c.display_id, contact.identifier AS provider_peer
         FROM messages m JOIN conversations c ON c.id = m.conversation_id
         JOIN contacts contact ON contact.id = c.contact_id AND contact.account_id = c.account_id
         WHERE m.account_id = $1 AND c.account_id = $1 AND m.inbox_id = $2 AND c.inbox_id = $2 AND m.source_id = ANY($3::text[])`,
        [Number(provider.accountId), inboxId, [sourceId, key.id]],
      );
      if (!result.rows.length && requireExistingTarget)
        throw new Error('Authenticated provider edit original destination is missing');
      if (!result.rows.length) continue; // A missing original is handled by the normal import below.
      if (result.rows.length !== 1) throw new Error('Provider history edit has conflicting source owners');
      const target = result.rows[0];
      const importedOriginalMatches =
        importedOriginal?.sourceId === sourceId &&
        importedOriginal.recoveredVersionSHA256 ===
          createHash('sha256').update(JSON.stringify(message)).digest('hex') &&
        message.chatwootMessageId == null &&
        message.chatwootInboxId == null &&
        message.chatwootConversationId == null &&
        importedOriginal.destinationMessageId === Number(target.id) &&
        importedOriginal.destinationConversationId === Number(target.display_id);
      if (
        requireExistingTarget &&
        (target.private !== false ||
          !key.remoteJid ||
          target.provider_peer !== key.remoteJid ||
          (!importedOriginalMatches &&
            (message.chatwootMessageId == null ||
              message.chatwootInboxId == null ||
              message.chatwootConversationId == null ||
              Number(message.chatwootMessageId) !== Number(target.id) ||
              Number(message.chatwootInboxId) !== inboxId ||
              Number(message.chatwootConversationId) !== Number(target.display_id))))
      )
        throw new Error('Authenticated provider edit current destination binding differs');
      if (Number(target.message_type) !== (key.fromMe ? 1 : 0)) {
        throw new Error('Provider history edit direction does not match');
      }
      const attributes =
        typeof target.content_attributes === 'string'
          ? JSON.parse(target.content_attributes)
          : target.content_attributes;
      if (requireExistingTarget && attributes?.deleted === true)
        throw new Error('Authenticated provider edit target is deleted');
      if (target.content === content && attributes?.edited === true) continue;
      if (requireExistingTarget && attributes?.edited === true)
        throw new Error('Authenticated provider edit cannot replace a different existing edit');
      await evolution.applyWhatsappProviderEdit(provider, {
        messageId: Number(target.id),
        conversationId: Number(target.display_id),
        sourceId,
        direction: key.fromMe ? 'outgoing' : 'incoming',
        content,
        ...(requireExistingTarget
          ? { providerRecoveryGuard: { content: target.content, content_attributes: attributes || {} } }
          : {}),
      });
      const verified = await pool.query('SELECT content, content_attributes FROM messages WHERE id = $1', [target.id]);
      const after = verified.rows[0];
      const afterAttributes =
        typeof after?.content_attributes === 'string'
          ? JSON.parse(after.content_attributes)
          : after?.content_attributes;
      if (after?.content !== content || afterAttributes?.edited !== true) {
        throw new Error('Provider history edit was not persisted');
      }
    }
    return preserved;
  }

  public async activateHistorySourceGuards(sourceIds: string[], inboxId: number): Promise<void> {
    await activateChatwootHistorySourceGuards(postgresClient.getChatwootConnection(), inboxId, sourceIds);
  }

  private async insertHistoryMessagesSerialized(
    statements: Array<{ sql: string; params: unknown[] }>,
    scope: { accountId: number; inboxId: number; peers: string[]; conversationIds: number[] },
    database?: Pool,
  ): Promise<number> {
    const pool = database || postgresClient.getChatwootConnection();
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query(
        "SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='5s'; SET LOCAL idle_in_transaction_session_timeout='10s'",
      );
      // Original NOT EXISTS is scoped to inbox/source. Serialize only import
      // batches for this inbox; never upgrade the messages table lock while a
      // direct INSERT holds RowExclusive and waits for a provider peer.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `provider-history-import:${scope.accountId}:${scope.inboxId}`,
      ]);
      const peers = new Set<string>();
      if (configService.get<Chatwoot>('CHATWOOT').PROVIDER_CONVERSATION_BINDINGS) {
        for (const peer of scope.peers) peers.add(peer);
      }
      const available = await client.query(
        "SELECT to_regclass('public.provider_conversation_bindings') AS bindings,to_regclass('public.provider_conversation_routes') AS routes",
      );
      if (available.rows[0]?.bindings) {
        // Resolve the actual primary keys used by the CW trigger. A declared
        // LID alias must not miss its existing PN binding/primary peer lock.
        const bindings = await client.query(
          `SELECT DISTINCT b.peer FROM provider_conversation_bindings b
           JOIN conversations canonical ON canonical.id=b.conversation_id
             AND canonical.account_id=b.account_id AND canonical.inbox_id=b.inbox_id
           JOIN conversations source ON source.contact_id=canonical.contact_id
             AND source.account_id=canonical.account_id AND source.inbox_id=canonical.inbox_id
           WHERE b.account_id=$1 AND b.inbox_id=$2 AND b.provider='whatsapp' AND (source.id=ANY($3::integer[])${
             available.rows[0]?.routes
               ? ` OR b.conversation_id IN
             (SELECT canonical_conversation_id FROM provider_conversation_routes
              WHERE account_id=$1 AND inbox_id=$2 AND source_conversation_id=ANY($3::integer[]))`
               : ''
           })`,
          [scope.accountId, scope.inboxId, scope.conversationIds],
        );
        for (const row of bindings.rows) peers.add(row.peer);
      }
      for (const peer of [...peers].sort()) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `provider-conversation:${scope.accountId}:${scope.inboxId}:whatsapp:${peer}`,
        ]);
      }
      let inserted = 0;
      // Each bounded statement has the same deadline; all statements retain
      // these locks and commit together. A later cancellation rolls back all.
      for (const statement of statements) {
        const result = await client.query(statement.sql, statement.params);
        inserted += result?.rowCount ?? 0;
      }
      await client.query('COMMIT');
      return inserted;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  public async importHistoryMessages(
    instance: InstanceDto,
    chatwootService: ChatwootService,
    inbox: inbox,
    provider: ChatwootModel,
    options: HistoryMessageImportOptions = {},
  ) {
    const usesBufferedHistory = options.messages === undefined;
    let recoveryPhase = 'user_lookup';
    try {
      const chatwootUser = options.chatwootUser || (await this.getChatwootUser(provider, options.database));
      if (!chatwootUser) {
        throw new Error('User not found to import messages.');
      }

      let totalMessagesImported = 0;

      let messagesOrdered = [...(options.messages || this.historyMessages.get(instance.instanceName) || [])];
      if (messagesOrdered.length === 0) {
        if (usesBufferedHistory) this.clearAll(instance);
        return 0;
      }

      // Order by conversation identity and timestamp so historical chronology stays deterministic.
      messagesOrdered.sort((a, b) => {
        const aKey = a.key as {
          remoteJid: string;
        };

        const bKey = b.key as {
          remoteJid: string;
        };

        const aMessageTimestamp = a.messageTimestamp as any as number;
        const bMessageTimestamp = b.messageTimestamp as any as number;

        return aKey.remoteJid.localeCompare(bKey.remoteJid) || aMessageTimestamp - bMessageTimestamp;
      });

      recoveryPhase = 'source_lookup';
      const existingSourceIds = await this.getExistingSourceIds(
        messagesOrdered.map((message: any) => message.key.id),
        undefined,
        inbox.id,
        options.database,
      );
      recoveryPhase = 'content_projection';
      const contentByMessage = this.getImportableHistoryMessages(
        chatwootService,
        messagesOrdered,
        Boolean(options.messages),
      );
      messagesOrdered = filterImportableHistoryMessages(messagesOrdered, existingSourceIds, (message) =>
        contentByMessage.get(message),
      );
      if (messagesOrdered.length === 0) {
        if (usesBufferedHistory) this.clearAll(instance);
        return 0;
      }

      const allMessagesMappedByIdentity = this.createMessagesMapByIdentity(messagesOrdered);
      const identitiesWithTimestamp = new Map<string, firstLastTimestamp>(options.identityTimestamps);
      allMessagesMappedByIdentity.forEach((messages: Message[], identityKey: string) => {
        if (identitiesWithTimestamp.has(identityKey)) return;
        identitiesWithTimestamp.set(identityKey, {
          first: messages[0]?.messageTimestamp as any as number,
          last: messages[messages.length - 1]?.messageTimestamp as any as number,
        });
      });

      if (usesBufferedHistory) {
        const importableIdentities = new Set(allMessagesMappedByIdentity.keys());
        const importableContacts = (this.historyContacts.get(instance.instanceName) || []).filter((contact) =>
          importableIdentities.has(toCanonicalHistoryJid(contact.remoteJid)),
        );
        this.historyContacts.set(instance.instanceName, importableContacts);
      }

      // processing messages in batch
      const batchSize = 4000;
      let messagesChunk: Message[] = this.sliceIntoChunks(messagesOrdered, batchSize);
      while (messagesChunk.length > 0) {
        const messagesByIdentity = this.createMessagesMapByIdentity(messagesChunk);

        if (messagesByIdentity.size > 0) {
          recoveryPhase = 'provider_identity';
          const fksByIdentity = await this.selectOrCreateFksFromChatwoot(
            provider,
            inbox,
            identitiesWithTimestamp,
            messagesByIdentity,
            options.identityNames || this.historyIdentityNames.get(instance.instanceName) || new Map<string, string>(),
            options.identityPushNames,
            options.database,
          );
          // inserting messages in chatwoot db
          const insertChunks: Array<{ values: string; params: unknown[]; rows: number }> = [];

          messagesByIdentity.forEach((messages: any[], identityKey: string) => {
            const fksChatwoot = fksByIdentity.get(identityKey);

            messages.forEach((message) => {
              if (!fksChatwoot?.conversation_id || !fksChatwoot?.contact_id) {
                return;
              }

              const contentMessage = contentByMessage.get(message);
              if (!contentMessage) {
                return;
              }

              let chunk = insertChunks[insertChunks.length - 1];
              if (!chunk || chunk.rows === 50) {
                chunk = { values: '', params: [provider.accountId, inbox.id], rows: 0 };
                insertChunks.push(chunk);
              }
              const bindInsertMsg = chunk.params;

              bindInsertMsg.push(contentMessage);
              const bindContent = `$${bindInsertMsg.length}`;

              bindInsertMsg.push(fksChatwoot.conversation_id);
              const bindConversationId = `$${bindInsertMsg.length}`;

              bindInsertMsg.push(message.key.fromMe ? '1' : '0');
              const bindMessageType = `$${bindInsertMsg.length}`;

              bindInsertMsg.push(message.key.fromMe ? chatwootUser.user_type : 'Contact');
              const bindSenderType = `$${bindInsertMsg.length}`;

              bindInsertMsg.push(message.key.fromMe ? chatwootUser.user_id : fksChatwoot.contact_id);
              const bindSenderId = `$${bindInsertMsg.length}`;

              bindInsertMsg.push(toChatwootSourceId(message.key.id));
              const bindSourceId = `$${bindInsertMsg.length}`;

              bindInsertMsg.push(message.messageTimestamp as number);
              const bindmessageTimestamp = `$${bindInsertMsg.length}`;

              bindInsertMsg.push(
                JSON.stringify(
                  message.message?.templateMessage
                    ? { provider_history_template: retainedTemplate(message.message).metadata }
                    : message.message?.buttonsMessage
                      ? { provider_history_buttons: retainedButtons(message.message).metadata }
                      : options.kindMarks?.has(message.id)
                        ? { we_digital_ingress: { ...options.kindMarks.get(message.id), provider: 'evo_whatsapp' } }
                        : {},
                ),
              );
              const bindAttributes = `$${bindInsertMsg.length}`;

              chunk.values += `(${bindContent}::text, $1::bigint, $2::bigint, ${bindConversationId}::bigint,
                  ${bindMessageType}::integer, ${bindSenderType}::text, ${bindSenderId}::bigint,
                  ${bindSourceId}::text, ${bindmessageTimestamp}::bigint, ${bindAttributes}::jsonb),`;
              chunk.rows += 1;
            });
          });
          if (insertChunks.length > 0) {
            const statements = insertChunks.map((chunk) => ({
              params: chunk.params,
              sql: `INSERT INTO messages
              (content, processed_message_content, account_id, inbox_id, conversation_id, message_type, private,
              content_type, sender_type, sender_id, source_id, created_at, updated_at, content_attributes,
              additional_attributes)
              SELECT DISTINCT ON (candidate.inbox_id, candidate.source_id)
                candidate.content,
                candidate.content,
                candidate.account_id,
                candidate.inbox_id,
                candidate.conversation_id,
                candidate.message_type,
                FALSE,
                0,
                candidate.sender_type,
                candidate.sender_id,
                candidate.source_id,
                to_timestamp(candidate.message_timestamp),
                to_timestamp(candidate.message_timestamp),
                candidate.content_attributes,
                -- What Chatwoot's Messages::ProviderNotice does with a quiet message; its model code does not run here.
                CASE WHEN candidate.message_type = 0
                      AND candidate.content_attributes -> 'we_digital_ingress' ->> 'quiet' = 'true'
                  THEN '{"quiet_group_message": {"counted_user_ids": []}}'::jsonb ELSE '{}'::jsonb END
              FROM (VALUES ${chunk.values.slice(0, -1)}) AS candidate(
                content,
                account_id,
                inbox_id,
                conversation_id,
                message_type,
                sender_type,
                sender_id,
                source_id,
                message_timestamp,
                content_attributes
              )
              WHERE NOT EXISTS (
                SELECT 1
                FROM messages existing
                WHERE existing.inbox_id = candidate.inbox_id
                  AND existing.source_id = candidate.source_id
              )
              ORDER BY candidate.inbox_id, candidate.source_id, candidate.message_timestamp`,
            }));

            recoveryPhase = 'message_insert';
            totalMessagesImported += await this.insertHistoryMessagesSerialized(
              statements,
              {
                accountId: Number(provider.accountId),
                inboxId: Number(inbox.id),
                peers: [...fksByIdentity.keys()],
                conversationIds: [...fksByIdentity.values()]
                  .map((row) => Number(row.conversation_id))
                  .filter((id) => Number.isSafeInteger(id) && id > 0),
              },
              options.database,
            );
          }
        }
        messagesChunk = this.sliceIntoChunks(messagesOrdered, batchSize);
      }

      if (usesBufferedHistory) {
        this.deleteHistoryMessages(instance);
        const providerData: ChatwootDto = {
          ...provider,
          ignoreJids: Array.isArray(provider.ignoreJids) ? provider.ignoreJids.map((event) => String(event)) : [],
        };
        await this.importHistoryContacts(instance, providerData);
        this.clearAll(instance);
      }

      return totalMessagesImported;
    } catch (error) {
      this.logger.error(`Error on import history messages: ${error.toString()}`);
      if (!usesBufferedHistory) {
        const fields = ['code', 'constraint', 'routine'].flatMap((name) => {
          const value = error?.[name];
          const valid = name === 'code' ? /^[0-9A-Z]{5}$/ : /^[A-Za-z_][A-Za-z0-9_$]{0,127}$/;
          return typeof value === 'string' && valid.test(value) ? [`${name}=${value}`] : [];
        });
        throw new Error(
          `Chatwoot recovery import refused phase=${recoveryPhase}${fields.length ? ` ${fields.join(' ')}` : ''}`,
        );
      }
      if (usesBufferedHistory) this.clearAll(instance);
    }
  }

  public async selectOrCreateFksFromChatwoot(
    provider: ChatwootModel,
    inbox: inbox,
    identitiesWithTimestamp: Map<string, firstLastTimestamp>,
    messagesByIdentity: Map<string, Message[]>,
    identityNames: Map<string, string>,
    identityPushNames?: Map<string, string>,
    database?: Pool,
  ): Promise<Map<string, FksChatwoot>> {
    const pgClient = database || postgresClient.getChatwootConnection();

    const identities = Array.from(messagesByIdentity.entries()).flatMap(([identityKey, messages]) => {
      const timestamps = identitiesWithTimestamp.get(identityKey);
      if (!timestamps) return [];
      const identity = this.getHistoryIdentity(
        identityKey,
        messages,
        timestamps,
        identityNames,
        identityPushNames?.get(identityKey),
      );
      const aliases = [
        ...new Set(
          messages.flatMap((message) => {
            const key = message.key as { remoteJid?: string; historyOriginalRemoteJid?: string };
            return isLidJid(key.historyOriginalRemoteJid) &&
              toCanonicalHistoryJid(key.remoteJid) === identity.identityKey
              ? [toCanonicalHistoryJid(key.historyOriginalRemoteJid)]
              : [];
          }),
        ),
      ];
      return [{ ...identity, aliases }];
    });
    if (configService.get<Chatwoot>('CHATWOOT').PROVIDER_CONVERSATION_BINDINGS) {
      const canonical = await resolveProviderHistoryConversations(
        pgClient,
        Number(provider.accountId),
        Number(inbox.id),
        identities,
      );
      if (canonical !== null) return canonical;
    }

    const bindValues = [provider.accountId, inbox.id];
    const identityBind = Array.from(messagesByIdentity.entries())
      .map(([identityKey, messages]) => {
        const timestamps = identitiesWithTimestamp.get(identityKey);
        if (!timestamps) {
          return null;
        }

        const identity = this.getHistoryIdentity(
          identityKey,
          messages,
          timestamps,
          identityNames,
          identityPushNames?.get(identityKey),
        );
        const values = [
          identity.identityKey,
          identity.identifier,
          identity.phoneNumber,
          identity.name,
          identity.first,
          identity.last,
        ];
        const placeholders = values.map((value) => {
          bindValues.push(value);
          return `$${bindValues.length}`;
        });
        return `(${placeholders.join(',')})`;
      })
      .filter(Boolean)
      .join(',');

    if (!identityBind) {
      return new Map<string, FksChatwoot>();
    }

    const sqlFromChatwoot = `WITH
              identity_input AS (
                SELECT
                  identity_key,
                  identifier,
                  phone_number,
                  contact_name,
                  created_at::INTEGER,
                  last_activity_at::INTEGER
                FROM (
                  VALUES ${identityBind}
                ) AS t (
                  identity_key,
                  identifier,
                  phone_number,
                  contact_name,
                  created_at,
                  last_activity_at
                )
              ),

              only_new_identity AS (
                SELECT identity.*
                FROM identity_input identity
                WHERE NOT EXISTS (
                  SELECT 1
                  FROM contacts c
                  JOIN contact_inboxes ci ON ci.contact_id = c.id AND ci.inbox_id = $2
                  JOIN conversations con ON con.contact_inbox_id = ci.id
                    AND con.account_id = $1
                    AND con.inbox_id = $2
                    AND con.contact_id = c.id
                  WHERE c.account_id = $1
                    AND (
                      c.identifier = identity.identifier
                      OR (
                        identity.phone_number IS NOT NULL
                        AND c.phone_number = identity.phone_number
                      )
                    )
                )
              ),

              new_contact AS (
                INSERT INTO contacts (name, phone_number, account_id, identifier, created_at, updated_at)
                SELECT
                  identity.contact_name,
                  identity.phone_number,
                  $1,
                  identity.identifier,
                  to_timestamp(identity.created_at),
                  to_timestamp(identity.last_activity_at)
                FROM only_new_identity identity
                ON CONFLICT(identifier, account_id) DO UPDATE SET
                  name = CASE
                    WHEN contacts.name IS NULL OR contacts.name = '' OR contacts.name = contacts.identifier
                      THEN EXCLUDED.name
                    ELSE contacts.name
                  END,
                  phone_number = COALESCE(contacts.phone_number, EXCLUDED.phone_number),
                  updated_at = GREATEST(contacts.updated_at, EXCLUDED.updated_at)
                RETURNING id, identifier, created_at, updated_at
              ),

              new_contact_inbox AS (
                INSERT INTO contact_inboxes (contact_id, inbox_id, source_id, created_at, updated_at)
                SELECT contact.id, $2, gen_random_uuid(), contact.created_at, contact.updated_at
                FROM new_contact contact
                WHERE NOT EXISTS (
                  SELECT 1
                  FROM contact_inboxes existing
                  WHERE existing.contact_id = contact.id
                    AND existing.inbox_id = $2
                )
                RETURNING id, contact_id, created_at, updated_at
              ),

              available_contact_inbox AS (
                SELECT id, contact_id, created_at, updated_at
                FROM new_contact_inbox

                UNION

                SELECT existing.id, existing.contact_id, existing.created_at, existing.updated_at
                FROM new_contact contact
                JOIN contact_inboxes existing
                  ON existing.contact_id = contact.id
                  AND existing.inbox_id = $2
              ),

              new_conversation AS (
                INSERT INTO conversations (account_id, inbox_id, status, contact_id,
                  contact_inbox_id, uuid, last_activity_at, created_at, updated_at)
                SELECT
                  $1,
                  $2,
                  0,
                  contact_inbox.contact_id,
                  contact_inbox.id,
                  gen_random_uuid(),
                  contact.updated_at,
                  contact.created_at,
                  contact.updated_at
                FROM available_contact_inbox contact_inbox
                JOIN new_contact contact ON contact.id = contact_inbox.contact_id
                WHERE NOT EXISTS (
                  SELECT 1
                  FROM conversations existing
                  WHERE existing.contact_inbox_id = contact_inbox.id
                    AND existing.account_id = $1
                    AND existing.inbox_id = $2
                    AND existing.contact_id = contact_inbox.contact_id
                )
                RETURNING id, contact_id
              )

              SELECT
                identity.identity_key,
                conversation.contact_id,
                conversation.id AS conversation_id
              FROM new_conversation conversation
              JOIN new_contact contact ON conversation.contact_id = contact.id
              JOIN only_new_identity identity ON identity.identifier = contact.identifier

              UNION

              SELECT
                identity.identity_key,
                contact.id AS contact_id,
                conversation.id AS conversation_id
              FROM identity_input identity
              JOIN contacts contact ON contact.account_id = $1
                AND (
                  contact.identifier = identity.identifier
                  OR (
                    identity.phone_number IS NOT NULL
                    AND contact.phone_number = identity.phone_number
                  )
                )
              JOIN contact_inboxes contact_inbox
                ON contact_inbox.contact_id = contact.id
                AND contact_inbox.inbox_id = $2
              JOIN conversations conversation
                ON conversation.contact_inbox_id = contact_inbox.id
                AND conversation.account_id = $1
                AND conversation.inbox_id = $2
                AND conversation.contact_id = contact.id`;

    const fksFromChatwoot = await pgClient.query(sqlFromChatwoot, bindValues);

    return new Map(fksFromChatwoot.rows.map((item: FksChatwoot) => [item.identity_key, item]));
  }

  private getHistoryIdentity(
    identityKey: string,
    messages: Message[],
    timestamps: firstLastTimestamp,
    identityNames: Map<string, string>,
    plannedPushName?: string,
  ): HistoryIdentity {
    const canonicalJid = toCanonicalHistoryJid(identityKey);
    const jidUser = canonicalJid.split('@')[0].split(':')[0];
    const firstPushName = whatsappContactName(plannedPushName) || messages.map(incomingWhatsappName).find(Boolean);

    if (isPhoneJid(canonicalJid)) {
      return {
        ...timestamps,
        identityKey: canonicalJid,
        identifier: canonicalJid,
        phoneNumber: `+${jidUser}`,
        name: firstPushName || jidUser,
      };
    }

    if (isGroupJid(canonicalJid)) {
      const groupName = identityNames.get(canonicalJid);
      return {
        ...timestamps,
        identityKey: canonicalJid,
        identifier: canonicalJid,
        phoneNumber: null,
        name: `${groupName || `WhatsApp Group ${jidUser.slice(-6)}`} (GROUP)`,
      };
    }

    return {
      ...timestamps,
      identityKey: canonicalJid,
      identifier: canonicalJid,
      phoneNumber: null,
      name: firstPushName || `WhatsApp LID ${jidUser.slice(-6)}`,
    };
  }

  public async getChatwootUser(provider: ChatwootModel, database?: Pool): Promise<ChatwootUser> {
    try {
      const pgClient = database || postgresClient.getChatwootConnection();

      const sqlUser = `SELECT owner_type AS user_type, owner_id AS user_id
                         FROM access_tokens
                       WHERE token = $1`;

      return (await pgClient.query(sqlUser, [provider.token]))?.rows[0] || false;
    } catch (error) {
      this.logger.error(`Error on getChatwootUser: ${error.toString()}`);
    }
  }

  public createMessagesMapByIdentity(messages: Message[]): Map<string, Message[]> {
    return messages.reduce((acc: Map<string, Message[]>, message: Message) => {
      const key = message?.key as {
        remoteJid: string;
      };
      const remoteJid = key?.remoteJid;
      if (!remoteJid || (!isPhoneJid(remoteJid) && !isGroupJid(remoteJid) && !isLidJid(remoteJid))) {
        return acc;
      }

      const identityKey = toCanonicalHistoryJid(remoteJid);
      const identityMessages = acc.get(identityKey) || [];
      identityMessages.push(message);
      acc.set(identityKey, identityMessages);

      return acc;
    }, new Map());
  }

  public async getContactsOrderByRecentConversations(
    inbox: inbox,
    provider: ChatwootModel,
    limit = 50,
  ): Promise<{ id: number; phone_number: string; identifier: string }[]> {
    try {
      const pgClient = postgresClient.getChatwootConnection();

      const sql = `SELECT contacts.id, contacts.identifier, contacts.phone_number
                     FROM conversations
                   JOIN contacts ON contacts.id = conversations.contact_id
                   WHERE conversations.account_id = $1
                     AND inbox_id = $2
                   ORDER BY conversations.last_activity_at DESC
                   LIMIT $3`;

      return (await pgClient.query(sql, [provider.accountId, inbox.id, limit]))?.rows;
    } catch (error) {
      this.logger.error(`Error on get recent conversations: ${error.toString()}`);
    }
  }

  public getContentMessage(chatwootService: ChatwootService, msg: IWebMessageInfo, retainedTemplates = false) {
    if (retainedTemplates && msg.message?.buttonsMessage) return retainedButtons(msg.message).text;
    if (retainedTemplates && msg.message?.templateMessage) return retainedTemplate(msg.message).text;
    const contentMessage = chatwootService.getConversationMessage(msg.message);
    if (contentMessage) {
      return contentMessage;
    }

    if (!configService.get<Chatwoot>('CHATWOOT').IMPORT.PLACEHOLDER_MEDIA_MESSAGE) {
      return '';
    }

    const types = {
      documentMessage: msg.message.documentMessage,
      documentWithCaptionMessage: msg.message.documentWithCaptionMessage?.message?.documentMessage,
      imageMessage: msg.message.imageMessage,
      videoMessage: msg.message.videoMessage ?? msg.message.ptvMessage,
      audioMessage: msg.message.audioMessage,
      stickerMessage: msg.message.stickerMessage,
      templateMessage: msg.message.templateMessage?.hydratedTemplate?.hydratedContentText,
    };

    const typeKey = Object.keys(types).find((key) => types[key] !== undefined && types[key] !== null);
    switch (typeKey) {
      case 'documentMessage': {
        const doc = msg.message.documentMessage;
        const fileName = doc?.fileName || 'document';
        const caption = doc?.caption ? ` ${doc.caption}` : '';
        return `_<File: ${fileName}${caption}>_`;
      }

      case 'documentWithCaptionMessage': {
        const doc = msg.message.documentWithCaptionMessage?.message?.documentMessage;
        const fileName = doc?.fileName || 'document';
        const caption = doc?.caption ? ` ${doc.caption}` : '';
        return `_<File: ${fileName}${caption}>_`;
      }

      case 'templateMessage': {
        const template = msg.message.templateMessage?.hydratedTemplate;
        return (
          (template?.hydratedTitleText ? `*${template.hydratedTitleText}*\n` : '') +
          (template?.hydratedContentText || '')
        );
      }

      case 'imageMessage':
        return '_<Image Message>_';

      case 'videoMessage':
        return '_<Video Message>_';

      case 'audioMessage':
        return '_<Audio Message>_';

      case 'stickerMessage':
        return '_<Sticker Message>_';

      default:
        return '';
    }
  }

  public getHistoryContentMessage(chatwootService: ChatwootService, msg: IWebMessageInfo, retainedTemplates = false) {
    const content = this.getContentMessage(chatwootService, msg, retainedTemplates);
    const key = msg.key as {
      remoteJid?: string;
      participant?: string;
      participantAlt?: string;
      fromMe?: boolean;
    };

    if (!content || !isGroupJid(key?.remoteJid) || key.fromMe) {
      return content;
    }

    const participantJid = isPhoneJid(key?.participantAlt)
      ? key.participantAlt
      : isPhoneJid(key?.participant)
        ? key.participant
        : null;
    const participantPhone = participantJid ? `+${participantJid.split('@')[0].split(':')[0]}` : null;
    const participantName = msg.pushName?.trim() || 'Group participant';
    const participantLabel = participantPhone ? `${participantPhone} - ${participantName}` : participantName;

    return `**${participantLabel}:**\n\n${content}`;
  }

  public getImportableHistoryMessages(
    chatwootService: ChatwootService,
    messages: Message[],
    retainedTemplates = false,
  ) {
    const contentByMessage = new Map<Message, string>();

    for (const message of messages) {
      if (!message.message) {
        continue;
      }

      const content = this.getHistoryContentMessage(
        chatwootService,
        message as unknown as IWebMessageInfo,
        retainedTemplates,
      );
      if (content) {
        contentByMessage.set(message, content);
      }
    }

    return contentByMessage;
  }

  public sliceIntoChunks(arr: any[], chunkSize: number) {
    return arr.splice(0, chunkSize);
  }

  public isGroup(remoteJid: string) {
    return remoteJid.includes('@g.us');
  }

  public isIgnorePhoneNumber(remoteJid: string) {
    return this.isGroup(remoteJid) || remoteJid === 'status@broadcast' || remoteJid === '0@s.whatsapp.net';
  }

  public updateMessageSourceID(messageId: string | number, sourceId: string) {
    const pgClient = postgresClient.getChatwootConnection();

    const sql = `UPDATE messages SET source_id = $1, status = 0, created_at = NOW(), updated_at = NOW() WHERE id = $2;`;

    return pgClient.query(sql, [`WAID:${sourceId}`, messageId]);
  }
}

export const chatwootImport = new ChatwootImport();
