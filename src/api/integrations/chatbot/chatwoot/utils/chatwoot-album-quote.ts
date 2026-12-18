/** An incoming photo album is a WhatsApp-only envelope. Its photos have the Chatwoot ids.
 * The creation range bounds the primary-key scan only. A link requires every explicit association. */
export async function albumQuoteAnchor(repository: any, parent: any, peer: string, instance: string) {
  const key = parent?.key;
  const album = parent?.message?.albumMessage;
  const count = album?.expectedImageCount;
  if (
    !instance ||
    parent?.instanceId !== instance ||
    parent?.messageType !== 'albumMessage' ||
    parent.chatwootMessageId != null ||
    !/^c[a-z0-9]{24}$/.test(parent.id) ||
    !key?.id ||
    key.remoteJid !== peer ||
    key.fromMe !== false ||
    !/^\d+@(s\.whatsapp\.net|lid)$/.test(peer) ||
    !Number.isSafeInteger(count) ||
    count < 2 ||
    count > 100 ||
    (album.expectedVideoCount ?? 0) !== 0
  )
    return null;
  const ms = parseInt(parent.id.slice(1, 9), 36);
  const bound = (offset: number) => 'c' + (ms + offset).toString(36);
  const members = await repository.findMany({
    where: {
      id: { gte: bound(-120000), lt: bound(120000) },
      instanceId: instance,
      message: { path: ['messageContextInfo', 'messageAssociation', 'parentMessageKey', 'id'], equals: key.id },
    },
    take: count + 1,
    select: {
      key: true,
      instanceId: true,
      messageType: true,
      message: true,
      chatwootMessageId: true,
      chatwootConversationId: true,
      chatwootInboxId: true,
    },
  });
  const positive = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0;
  if (members.length !== count) return null;
  const first = members[0];
  const ids = new Set<string>();
  const local = new Set<number>();
  for (const m of members) {
    const association = m.message?.messageContextInfo?.messageAssociation;
    const link = association?.parentMessageKey;
    // The nested key is recorded from the sender's perspective. Check the outer peer instead.
    if (
      m.instanceId !== instance ||
      m.key?.remoteJid !== peer ||
      m.key.fromMe !== false ||
      !m.key.id ||
      m.key.id === key.id ||
      m.messageType !== 'imageMessage' ||
      !m.message?.imageMessage ||
      association?.associationType !== 1 ||
      link?.id !== key.id ||
      !positive(m.chatwootMessageId) ||
      !positive(m.chatwootConversationId) ||
      !positive(m.chatwootInboxId) ||
      m.chatwootConversationId !== first.chatwootConversationId ||
      m.chatwootInboxId !== first.chatwootInboxId
    )
      return null;
    ids.add(m.key.id);
    local.add(m.chatwootMessageId);
  }
  // Chatwoot resolves local ids only inside the destination conversation.
  return ids.size === count && local.size === count ? Math.min(...local) : null;
}
