/**
 * One log line for each retry receipt: a device received our message but could not decrypt it,
 * so its owner sees "Waiting for this message" until a resend gets through. Delivery and read
 * receipts do not show this. The line has no phone number or LID.
 */
type Node = { attrs?: Record<string, string | undefined>; content?: unknown };

const userOf = (jid?: string | null) => jid?.split('@')[0].split(':')[0];

export function describeRetryRequest(node: Node, me?: { id?: string; lid?: string } | null) {
  const attrs = node?.attrs;
  if (!attrs?.id || !attrs.from) return undefined;
  const retry = Array.isArray(node.content) ? node.content.find((child: any) => child?.tag === 'retry') : undefined;
  const device = attrs.participant || attrs.from;
  const user = userOf(device);
  return {
    event: 'whatsapp_retry_request',
    providerMessageId: attrs.id,
    count: Number(retry?.attrs?.count) || null,
    errorCode: retry?.attrs?.error ?? null,
    withKeys: Array.isArray(node.content) && node.content.some((child: any) => child?.tag === 'keys'),
    address: device.split('@')[1],
    group: attrs.from.endsWith('@g.us'),
    ownDevice: Boolean(user) && (user === userOf(me?.id) || user === userOf(me?.lid)),
    device: Number(device.split('@')[0].split(':')[1]) || 0,
  };
}
