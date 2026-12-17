import { PrismaRepository } from '@api/repository/repository.service';

import { InboundAck, InboundDelivery, inboundDeliveryId } from './chatwoot-inbound-queue';

export type BusLinkAck = InboundAck & { contact_inbox_source_id?: string | null };

const pointers = (ack: BusLinkAck) => ({
  chatwootMessageId: ack.id,
  chatwootInboxId: ack.inbox_id,
  chatwootConversationId: ack.conversation_id,
  chatwootContactInboxSourceId: ack.contact_inbox_source_id ?? null,
});

/** Writes the Chatwoot ids on the native rows of a delivery. Returns how many rows there are, linked before or now. */
export async function linkBusNativeRows(
  prisma: Pick<PrismaRepository, 'message'>,
  delivery: Pick<InboundDelivery, 'instanceId' | 'sourceId' | 'peer' | 'fromMe'>,
  ack: BusLinkAck,
): Promise<number> {
  const natives = await prisma.message.findMany({
    where: {
      instanceId: delivery.instanceId,
      AND: [
        { key: { path: ['id'], equals: delivery.sourceId.slice(5) } },
        { key: { path: ['remoteJid'], equals: delivery.peer } },
        { key: { path: ['fromMe'], equals: delivery.fromMe } },
      ],
    },
    select: { id: true, chatwootMessageId: true },
    take: 8,
  });
  for (const native of natives) {
    if (native.chatwootMessageId !== null && native.chatwootMessageId !== ack.id) continue;
    await prisma.message.updateMany({
      where: { id: native.id, OR: [{ chatwootMessageId: null }, { chatwootMessageId: ack.id }] },
      data: pointers(ack),
    });
  }
  return natives.length;
}

/**
 * The other side of the gap (task 116): Chatwoot can answer before the native row is
 * stored, because the rows of one chat wait for each other's files. Called right after
 * the insert. Together with the second look in applyBusOutcome, whichever of the two
 * writes comes last sees the other one.
 */
export async function linkStoredRowToConfirmedDelivery(
  prisma: PrismaRepository,
  instanceId: string,
  row: { id: string; key: unknown },
): Promise<ReturnType<typeof pointers> | null> {
  const delivery = (await (prisma as any).chatwootInboundDelivery.findUnique({
    where: { id: inboundDeliveryId(instanceId, { key: row.key } as any) },
    select: { state: true, result: true },
  })) as Pick<InboundDelivery, 'state' | 'result'> | null;
  const ack = delivery?.state === 'confirmed' ? (delivery.result as BusLinkAck | null) : null;
  if (!ack || ![ack.id, ack.inbox_id, ack.conversation_id].every((v) => Number.isSafeInteger(v) && v > 0)) return null;
  const data = pointers(ack);
  const { count } = await prisma.message.updateMany({ where: { id: row.id, chatwootMessageId: null }, data });
  return count ? data : null;
}
