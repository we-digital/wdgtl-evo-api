// The bridge request that applies a WhatsApp provider edit to a Chatwoot message
// (Messages::ProviderEditService: new text plus the "edited" mark, no native resend).
export type ChatwootProviderEditTarget = {
  messageId: number;
  conversationId: number;
  sourceId: string;
  direction: string;
  content: string;
  providerRecoveryGuard?: { content: string | null; content_attributes: unknown };
};

export function chatwootProviderEditRequest(accountId: string | number, target: ChatwootProviderEditTarget) {
  return {
    method: 'POST' as const,
    path: `/api/v1/accounts/${accountId}/conversations/${target.conversationId}/messages/${target.messageId}/edit`,
    data: {
      content: target.content,
      source_id: target.sourceId,
      message_type: target.direction,
      skip_native: true,
      provider_source: 'whatsapp',
      ...(target.providerRecoveryGuard ? { provider_recovery_guard: target.providerRecoveryGuard } : {}),
    },
  };
}

// Same text precedence as ChatwootService.eventWhatsapp('messages.edit').
export function whatsappEditedContent(editedMessage: Record<string, any> | null | undefined): string | undefined {
  const content =
    editedMessage?.conversation ??
    editedMessage?.extendedTextMessage?.text ??
    editedMessage?.imageMessage?.caption ??
    editedMessage?.videoMessage?.caption ??
    editedMessage?.documentMessage?.caption;
  return typeof content === 'string' ? content : undefined;
}

// The bridge request that applies a WhatsApp reaction to a Chatwoot message
// (Messages::ReactionService with skip_native: the reaction is not sent back to WhatsApp).
export function chatwootProviderReactionRequest(
  accountId: string | number,
  target: { conversationId: number; messageId: number },
  emoji: string,
  actor: Record<string, unknown>,
) {
  return {
    method: 'POST' as const,
    path: `/api/v1/accounts/${accountId}/conversations/${target.conversationId}/messages/${target.messageId}/react`,
    data: { emoji, ...actor, skip_native: true },
  };
}
