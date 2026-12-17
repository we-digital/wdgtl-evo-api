import {
  isChatwootOutgoingMessageType,
  unwrapChatwootPayload,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-message-api';

// Staff read external_error on the failed message, so known terminal causes
// get a plain sentence; everything else keeps the generic text.
export const WHATSAPP_RECIPIENT_NOT_FOUND = 'WhatsappRecipientNotFound';
// The send event reached EVO without the ids it needs (e.g. no conversation id).
export const BUS_OUTBOUND_INVALID = 'ChatwootBusOutboundInvalid';
// The message waited longer than Chatwoot allows (a number that stayed disconnected); it never reached WhatsApp.
export const CHATWOOT_OUTBOUND_EXPIRED = 'OutboundExpired';
const DELIVERY_FAILURE_REASONS: Record<string, string> = {
  [WHATSAPP_RECIPIENT_NOT_FOUND]: 'This number is not on WhatsApp',
  // A code, not a sentence: Chatwoot shows it in the reader's language and offers Retry for it.
  [CHATWOOT_OUTBOUND_EXPIRED]: 'number_disconnected_24h',
  [BUS_OUTBOUND_INVALID]: 'Not sent. Please send the message again.',
};

export const buildChatwootDeliveryFailureUpdate = (
  accountId: number,
  conversationId: number,
  messageId: number,
  errorClass?: string | null,
) => ({
  accountId,
  conversationId,
  messageId,
  data: {
    status: 'failed',
    external_error: (errorClass && DELIVERY_FAILURE_REASONS[errorClass]) || 'EVO WhatsApp delivery failed',
  },
});

export interface ChatwootProviderDeliveryPart {
  partKey: string;
  partIndex: number;
  partCount: number;
  sourceId: string;
}

export interface ChatwootProviderContext {
  snapshot_version: 1;
  snapshot_fingerprint: string;
  binding: {
    version: number;
    provider: string;
    inbox_id: number;
    instance_id: string;
    instance_name: string;
    receiver_fingerprint: string;
  };
}

export const buildChatwootDeliverySuccessUpdate = (
  accountId: number,
  conversationId: number,
  messageId: number,
  whatsappMessageId: string,
  providerPart?: ChatwootProviderDeliveryPart,
  providerContext?: ChatwootProviderContext,
) => ({
  accountId,
  conversationId,
  messageId,
  data: {
    status: 'sent',
    source_id: whatsappMessageId,
    external_error: null,
    ...(providerPart
      ? {
          provider_delivery: {
            part_key: providerPart.partKey,
            part_index: providerPart.partIndex,
            part_count: providerPart.partCount,
          },
        }
      : {}),
    ...(providerContext ? { provider_context: providerContext } : {}),
  },
});

export const isChatwootDeliverySuccessAcknowledged = (
  response: unknown,
  messageId: number,
  whatsappMessageId: string,
): boolean => {
  const acknowledgement = unwrapChatwootPayload(response) as {
    id?: unknown;
    source_id?: unknown;
    status?: unknown;
  } | null;
  return (
    Number(acknowledgement?.id) === messageId &&
    acknowledgement?.source_id === whatsappMessageId &&
    ['sent', 'delivered', 'read'].includes(String(acknowledgement?.status))
  );
};

const isCanonicalProviderPartSet = (parts: ChatwootProviderDeliveryPart[]): boolean =>
  parts.length > 0 &&
  parts.length <= 100 &&
  parts.every(
    (part, index) =>
      part.partIndex === index &&
      part.partCount === parts.length &&
      /^[a-zA-Z0-9:_-]{1,128}$/.test(part.partKey) &&
      typeof part.sourceId === 'string' &&
      part.sourceId.length > 0,
  ) &&
  new Set(parts.map((part) => part.partKey)).size === parts.length &&
  new Set(parts.map((part) => part.sourceId)).size === parts.length;

export const isChatwootProviderDeliveryAcknowledged = (
  response: unknown,
  messageId: number,
  requestedPart: ChatwootProviderDeliveryPart,
  expectedParts: ChatwootProviderDeliveryPart[],
): boolean => {
  if (!isCanonicalProviderPartSet(expectedParts)) return false;
  const acknowledgement = unwrapChatwootPayload(response) as {
    id?: unknown;
    source_id?: unknown;
    status?: unknown;
    provider_delivery?: {
      contract_version?: unknown;
      acknowledged?: unknown;
      message_confirmed?: unknown;
      part_key?: unknown;
      part_index?: unknown;
      part_count?: unknown;
      acknowledged_part_count?: unknown;
      source_ids?: unknown;
      canonical_part_index?: unknown;
    };
  } | null;
  const delivery = acknowledgement?.provider_delivery;
  if (
    Number(acknowledgement?.id) !== messageId ||
    !['sent', 'delivered', 'read', 'failed'].includes(String(acknowledgement?.status)) ||
    delivery?.contract_version !== 1 ||
    delivery?.acknowledged !== true ||
    typeof delivery?.message_confirmed !== 'boolean' ||
    delivery?.part_key !== requestedPart.partKey ||
    delivery?.part_index !== requestedPart.partIndex ||
    delivery?.part_count !== requestedPart.partCount ||
    !Array.isArray(delivery?.source_ids)
  ) {
    return false;
  }

  const expectedByKey = new Map(expectedParts.map((part) => [part.partKey, part]));
  const persisted = delivery.source_ids as Array<{
    part_key?: unknown;
    part_index?: unknown;
    source_id?: unknown;
  }>;
  const normalized = persisted
    .map((part) => ({ partKey: part?.part_key, partIndex: part?.part_index, sourceId: part?.source_id }))
    .sort((left, right) => Number(left.partIndex) - Number(right.partIndex));
  if (
    delivery.acknowledged_part_count !== normalized.length ||
    normalized.length === 0 ||
    normalized.length > expectedParts.length ||
    new Set(normalized.map((part) => part.partKey)).size !== normalized.length ||
    new Set(normalized.map((part) => part.partIndex)).size !== normalized.length ||
    normalized.some((part) => {
      if (typeof part.partKey !== 'string') return true;
      const expected = expectedByKey.get(part.partKey);
      return !expected || expected.partIndex !== part.partIndex || expected.sourceId !== part.sourceId;
    })
  ) {
    return false;
  }

  const requestedAcknowledged = normalized.some(
    (part) =>
      part.partKey === requestedPart.partKey &&
      part.partIndex === requestedPart.partIndex &&
      part.sourceId === requestedPart.sourceId,
  );
  const complete =
    normalized.length === expectedParts.length &&
    normalized.every((part, index) => part.partIndex === index) &&
    delivery.message_confirmed === true;
  if (!requestedAcknowledged || delivery.message_confirmed !== (normalized.length === expectedParts.length)) {
    return false;
  }
  if (complete) {
    const explicitCanonical = delivery.canonical_part_index !== undefined;
    const canonicalIndex = explicitCanonical ? delivery.canonical_part_index : 0;
    if (
      !Number.isSafeInteger(canonicalIndex) ||
      Number(canonicalIndex) < 0 ||
      Number(canonicalIndex) >= expectedParts.length
    )
      return false;
    const expectedCanonical = expectedParts[Number(canonicalIndex)].sourceId;
    return (
      ['sent', 'delivered', 'read'].includes(String(acknowledgement?.status)) &&
      (explicitCanonical
        ? typeof acknowledgement?.source_id === 'string' &&
          acknowledgement.source_id.replace(/^WAID:/, '') === expectedCanonical.replace(/^WAID:/, '')
        : acknowledgement?.source_id === expectedCanonical)
    );
  }
  return true;
};

export const isChatwootDeliveryFailureAcknowledged = (response: unknown, messageId: number): boolean => {
  const acknowledgement = unwrapChatwootPayload(response) as { id?: unknown; status?: unknown } | null;
  return Number(acknowledgement?.id) === messageId && acknowledgement?.status === 'failed';
};

export const isChatwootMessageDeletion = (body: any): boolean =>
  body?.event === 'message_updated' &&
  body?.content_attributes?.deleted === true &&
  body?.content_attributes?.native_delete_probe === true;

/** Sync probe from Chatwoot mute/unmute (conversation-level, includes groups). */
export const isChatwootNativeMuteProbe = (body: any): boolean =>
  body?.event === 'conversation_updated' && body?.native_mute_probe === true;

/** Sync probe from Chatwoot pin/unpin. */
export const isChatwootNativePinProbe = (body: any): boolean =>
  body?.event === 'conversation_updated' && body?.native_pin_probe === true;

/** Sync probe from Chatwoot archive/unarchive. */
export const isChatwootNativeArchiveProbe = (body: any): boolean =>
  body?.event === 'conversation_updated' && body?.native_archive_probe === true;

/** Sync probe from Chatwoot EditService (native-first). Async message_updated after DB write omits the probe. */
export const isChatwootMessageEdit = (body: any): boolean =>
  body?.event === 'message_updated' &&
  body?.content_attributes?.edited === true &&
  body?.content_attributes?.native_edit_probe === true &&
  !body?.content_attributes?.deleted &&
  typeof body?.content === 'string';

export const isDeliverableChatwootOutgoing = (body: any, chatId: string): boolean =>
  body?.event === 'message_created' &&
  isChatwootOutgoingMessageType(body?.message_type) &&
  Number.isSafeInteger(Number(body?.id)) &&
  Number(body.id) > 0 &&
  chatId !== '123456' &&
  !(typeof body?.source_id === 'string' && body.source_id.startsWith('WAID:'));

// Reuse the confirmed native multipart receipt instead of inventing a second bubble per attachment.
export const acknowledgedMultipartSourceIds = (
  additionalAttributes: unknown,
  canonicalSource: string | null,
): Set<string> | null => {
  let attributes = additionalAttributes;
  if (typeof attributes === 'string') {
    try {
      attributes = JSON.parse(attributes);
    } catch {
      return null;
    }
  }
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return null;
  const status = (attributes as Record<string, any>).we_digital_api_inbox_status;
  const delivery = status?.provider_delivery;
  if (
    !['sent', 'delivered', 'read'].includes(status?.confirmed_status) ||
    delivery?.contract_version !== 1 ||
    !Number.isSafeInteger(delivery.part_count) ||
    delivery.part_count < 2 ||
    delivery.part_count > 100 ||
    !delivery.acknowledgements ||
    typeof delivery.acknowledgements !== 'object' ||
    Array.isArray(delivery.acknowledgements)
  )
    return null;
  const parts = Object.entries(delivery.acknowledgements)
    .map(([partKey, value]) => {
      const part = value as { part_index?: unknown; source_id?: unknown };
      return { partKey, partIndex: part?.part_index, partCount: delivery.part_count, sourceId: part?.source_id };
    })
    .sort((left, right) => Number(left.partIndex) - Number(right.partIndex));
  if (parts.length !== delivery.part_count || !isCanonicalProviderPartSet(parts as ChatwootProviderDeliveryPart[]))
    return null;
  const normalize = (id: string) => 'WAID:' + id.replace(/^WAID:/, '');
  const canonicalIndex = delivery.canonical_part_index === undefined ? 0 : delivery.canonical_part_index;
  if (!Number.isSafeInteger(canonicalIndex) || canonicalIndex < 0 || canonicalIndex >= parts.length) return null;
  if (!canonicalSource || normalize(canonicalSource) !== normalize(parts[canonicalIndex].sourceId as string))
    return null;
  const sources = new Set(parts.map((part) => normalize(part.sourceId as string)));
  return sources.size === parts.length ? sources : null;
};

// A callback can bind a later part only to the complete, exact acknowledged set.
export const acknowledgedMultipartPartsMatch = (
  additionalAttributes: unknown,
  canonicalSource: string | null,
  expectedParts: ChatwootProviderDeliveryPart[],
): boolean => {
  if (!isCanonicalProviderPartSet(expectedParts)) return false;
  const sources = acknowledgedMultipartSourceIds(additionalAttributes, canonicalSource);
  if (!sources || sources.size !== expectedParts.length) return false;
  const attributes = typeof additionalAttributes === 'string' ? JSON.parse(additionalAttributes) : additionalAttributes;
  const acknowledgements = (attributes as Record<string, any>).we_digital_api_inbox_status.provider_delivery
    .acknowledgements;
  return expectedParts.every(
    (part) =>
      acknowledgements[part.partKey]?.part_index === part.partIndex &&
      acknowledgements[part.partKey]?.source_id === part.sourceId,
  );
};
