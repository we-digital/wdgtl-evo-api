import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { buildChatwootDeliveryFailureUpdate } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-delivery-status';
import { ChatwootOutboundPrismaStore } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-outbound-prisma-store';
import {
  buildChatwootOutboundParts,
  ChatwootOutboundQueue,
  chatwootSendWithinMs,
  outboundFailureClass,
} from '@api/integrations/chatbot/chatwoot/utils/chatwoot-outbound-queue';
import { PrismaClient } from '@prisma/client';

const HOUR = 3_600_000;

test('send_within_seconds: only a whole number of seconds up to a week is a limit', () => {
  assert.equal(chatwootSendWithinMs(86_400), 24 * HOUR);
  for (const value of [undefined, null, 0, -1, 1.5, '86400', true, 604_801, NaN])
    assert.equal(chatwootSendWithinMs(value), undefined);
});

// Opt-in: an empty database of this repo's schema, with no EVO running on it.
// CHATWOOT_OUTBOUND_EXPIRY_POSTGRES_TEST=1 DATABASE_CONNECTION_URI=postgresql://…@localhost:…/evolution_dev
const enabled = process.env.CHATWOOT_OUTBOUND_EXPIRY_POSTGRES_TEST === '1';

async function lab(run: (l: Awaited<ReturnType<typeof setUp>>) => Promise<void>) {
  const l = await setUp();
  try {
    await run(l);
  } finally {
    await l.db.chatwootOutboundWebhookDelivery.deleteMany({ where: { instanceId: l.instanceId } });
    await l.db.instance.deleteMany({ where: { id: l.instanceId } });
    await l.db.$disconnect();
  }
}

async function setUp() {
  const uri = new URL(process.env.DATABASE_CONNECTION_URI!);
  assert(['postgres', 'localhost'].includes(uri.hostname) && uri.pathname === '/evolution_dev');
  const db = new PrismaClient();
  const instanceId = `expiry-${randomUUID()}`;
  await db.instance.create({ data: { id: instanceId, name: instanceId, integration: 'SYNTHETIC_DISABLED' } });
  const store = new ChatwootOutboundPrismaStore(db as any);
  const l = {
    db,
    store,
    instanceId,
    connected: false,
    sent: [] as number[],
    failed: [] as [number, string][],
    failCallback: false,
    beforeFence: async () => {},
    queue: undefined as unknown as ChatwootOutboundQueue,
    /** Chatwoot message `id`, pressed `hours` ago in `chat`; `limited` = a reply typed by a person. */
    async press(
      id: number,
      hours: number,
      { chat = 'a', limited = true, files = 0, receivedAt = new Date(), delivery = 1 } = {},
    ) {
      const origin = {
        providerId: 'synthetic',
        baseUrl: 'http://chatwoot.localhost',
        accountId: 7,
        inboxId: 58,
        inboxName: 'Synthetic',
        conversationId: 42,
        messageId: id,
        snapshotFingerprint: 'b'.repeat(64),
        routeBinding: {
          version: 2 as const,
          provider: 'evo_whatsapp' as const,
          inbox_id: 58,
          instance_id: instanceId,
          instance_name: instanceId,
          receiver_fingerprint: 'a'.repeat(64),
        },
      };
      const parts = buildChatwootOutboundParts({
        instanceId,
        chatId: chat,
        formattedText: 'synthetic',
        origin,
        body: {
          event: 'message_created',
          id,
          account: { id: 7 },
          inbox: { id: 58 },
          conversation: { id: 42 },
          outbound_snapshot: { version: 1, fingerprint: origin.snapshotFingerprint },
          attachments: Array.from({ length: files }, (_, i) => ({ id: i + 1, data_url: `https://x.invalid/${i}` })),
        },
      });
      return store.enqueue(instanceId, id, 58, 42, parts, {
        deliveryId: `${instanceId}-${id}-${delivery}`,
        receivedAt,
        messageCreatedAt: new Date(Date.now() - hours * HOUR),
        sendWithinMs: limited ? 24 * HOUR : undefined,
        maxBacklog: 1_000,
        maxOldestAgeMs: HOUR,
      });
    },
    rows: (id: number) =>
      db.chatwootOutboundOperation.findMany({
        where: { instanceId, chatwootMessageId: id },
        orderBy: { partIndex: 'asc' },
      }),
    /** Runs the queue until nothing is left to do now, as if every wait had passed. */
    async settle() {
      await db.chatwootOutboundOperation.updateMany({ where: { instanceId }, data: { nextAttemptAt: new Date(0) } });
      // The two kinds of slots of the running queue.
      for (let i = 0; i < 200; i += 1) {
        const sent = await l.queue.runOnce('transport');
        if (!(await l.queue.runOnce('maintenance')) && !sent) break;
      }
    },
  };
  l.queue = new ChatwootOutboundQueue(store, {
    prepare: async () => ({ validation: 'valid', context: null }),
    validate: async () => 'valid',
    revalidateTransport: async () => ({ validation: 'valid', providerContext: null }) as any,
    isReady: async () => l.connected,
    send: async (operation: any, _context: unknown, onTransportStart: () => Promise<void>) => {
      await l.beforeFence();
      await onTransportStart();
      l.sent.push(operation.chatwootMessageId);
      return { whatsappMessageId: operation.plannedWhatsappMessageId, result: {} };
    },
    confirm: async () => undefined,
    fail: async (operation: any) => {
      if (l.failCallback) throw new Error('Chatwoot is away');
      const update = buildChatwootDeliveryFailureUpdate(
        7,
        42,
        operation.chatwootMessageId,
        outboundFailureClass(operation),
      );
      l.failed.push([operation.chatwootMessageId, update.data.external_error]);
    },
    delete: async () => 'deleted',
  } as any);
  return l;
}

const CODE = 'number_disconnected_24h';

test('after a reconnect only replies younger than 24 hours leave, in their order', { skip: !enabled }, () =>
  lab(async (l) => {
    await l.press(1, 26, { limited: false }); // a CRM notice: no limit, as before
    await l.press(2, 25);
    await l.press(3, 24.01);
    await l.press(4, 23);
    await l.press(5, 22);
    await l.press(6, 25, { chat: 'b', files: 3 });
    await l.press(7, 1, { chat: 'b' });

    // Still disconnected: the old replies fail now, also behind the notice that keeps waiting.
    await l.settle();
    assert.deepEqual(l.sent, []);
    assert.deepEqual(
      l.failed.sort((a, b) => a[0] - b[0]),
      [2, 3, 6].map((id) => [id, CODE]),
    );
    assert.deepEqual([...new Set((await l.rows(6)).map((row) => row.state))], ['failed']);

    l.connected = true;
    await l.settle();
    assert.deepEqual(
      l.sent.filter((id) => id !== 7),
      [1, 4, 5],
    );
    assert.equal(l.sent.length, 4);
    await l.settle();
    assert.equal(l.sent.length, 4);
    assert.equal(l.failed.length, 3);
  }),
);

test('a reconnect in the same moment sends nothing old', { skip: !enabled }, () =>
  lab(async (l) => {
    for (let id = 1; id <= 20; id += 1) await l.press(id, 25, { chat: `chat-${id % 5}` });
    for (let id = 21; id <= 25; id += 1) await l.press(id, 23, { chat: `chat-${id % 5}` });
    l.connected = true; // connected before the queue has seen any of them
    await l.settle();
    assert.deepEqual(
      l.sent.sort((a, b) => a - b),
      [21, 22, 23, 24, 25],
    );
    assert.equal(l.failed.length, 20);
  }),
);

test('a reply that gets too old between the claim and the send does not leave', { skip: !enabled }, () =>
  lab(async (l) => {
    l.connected = true;
    await l.press(1, 24 - 1.5 / 3600);
    l.beforeFence = () => new Promise((resolve) => setTimeout(resolve, 1_700));
    await l.settle();
    assert.deepEqual(l.sent, []);
    assert.deepEqual(l.failed, [[1, CODE]]);
  }),
);

test('Retry starts a new 24 hours, and the reason survives a failed report', { skip: !enabled }, () =>
  lab(async (l) => {
    await l.press(1, 25);
    l.failCallback = true;
    await l.settle();
    assert.equal((await l.rows(1))[0].state, 'failure_callback_pending');
    assert.deepEqual(l.failed, []);
    l.failCallback = false;
    await l.settle();
    assert.deepEqual(l.failed, [[1, CODE]]);

    const pressed = new Date();
    await l.press(1, 25, { receivedAt: pressed, delivery: 2 });
    const [row] = await l.rows(1);
    assert.equal(row.state, 'pending');
    assert.equal(row.result, null);
    assert.equal((row.payload as any).sendBefore, pressed.getTime() + 24 * HOUR);
    await l.settle();
    assert.deepEqual(l.sent, []);
    l.connected = true;
    await l.settle();
    assert.deepEqual(l.sent, [1]);
    assert.equal(l.failed.length, 1);
  }),
);

test('a partly sent message is reported as partly sent', { skip: !enabled }, () =>
  lab(async (l) => {
    await l.press(1, 23, { files: 2 });
    const [first, second] = await l.rows(1);
    await l.db.chatwootOutboundOperation.update({
      where: { id: first.id },
      data: { state: 'callback_pending', whatsappMessageId: 'WDFIRST', sendAttempts: 1, sentAt: new Date() },
    });
    await l.db.chatwootOutboundOperation.update({
      where: { id: second.id },
      data: { payload: { ...(second.payload as any), sendBefore: Date.now() - 1 } },
    });
    await l.settle();
    assert.deepEqual(l.failed, []);
    assert.equal((await l.rows(1))[0].lastErrorClass, 'PartialDelivery');
  }),
);

test(
  'a limited reply waits in the queue behind an old message; others are held back as before',
  { skip: !enabled },
  () =>
    lab(async (l) => {
      await l.press(1, 3, { limited: false });
      await l.db.chatwootOutboundOperation.updateMany({
        where: { instanceId: l.instanceId },
        data: { createdAt: new Date(Date.now() - 3 * HOUR) },
      });
      await assert.rejects(l.press(2, 0, { limited: false }), { name: 'ChatwootOutboundBacklogTooOld' });
      await l.press(3, 0);
      assert.equal((await l.rows(3))[0].state, 'pending');
    }),
);
