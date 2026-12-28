import assert from 'node:assert/strict';
import test from 'node:test';

import { RecentOutboundMessages } from '../src/api/integrations/channel/whatsapp/recent-outbound-messages';
import { BaileysStartupService } from '../src/api/integrations/channel/whatsapp/whatsapp.baileys.service';

const group = '120363000000000000@g.us';
const reaction = {
  reactionMessage: {
    key: { id: 'TARGET', fromMe: false, remoteJid: group, participant: '1@lid' },
    text: '⏳',
    senderTimestampMs: 1,
  },
};

function service(rows: any[] | Error) {
  const wa: any = Object.create(BaileysStartupService.prototype);
  wa.instance = { id: 'synthetic-instance', name: 'synthetic' };
  wa.logger = { warn() {}, info() {}, debug() {}, error() {} };
  wa.prismaRepository = {
    $queryRaw: async () => {
      if (rows instanceof Error) throw rows;
      return rows;
    },
  };
  return wa;
}

test('a message not in the database yields no content, never an empty text placeholder', async () => {
  const wa = service([]);
  assert.equal(await wa.getMessage({ id: 'REACTION', remoteJid: group, fromMe: true }), undefined);
});

test('a failed lookup yields no content, never an empty text placeholder', async () => {
  const wa = service(new Error('db down'));
  assert.equal(await wa.getMessage({ id: 'REACTION', remoteJid: group, fromMe: true }), undefined);
  assert.equal(await wa.getMessage({ id: 'REACTION', remoteJid: group, fromMe: true }, true), undefined);
});

test('a just-sent reaction is resent as itself before its database row exists', async () => {
  const wa = service([]);
  wa.recentOutboundMessages = new RecentOutboundMessages();
  wa.recentOutboundMessages.remember({ key: { id: 'REACTION', remoteJid: group, fromMe: true }, message: reaction });
  assert.deepEqual(await wa.getMessage({ id: 'REACTION', remoteJid: group, fromMe: true }), reaction);
});

test('a stored message is still read from the database', async () => {
  const wa = service([{ message: { conversation: 'hello' } }]);
  wa.recentOutboundMessages = new RecentOutboundMessages();
  assert.deepEqual(await wa.getMessage({ id: 'TEXT', remoteJid: group, fromMe: true }), { conversation: 'hello' });
});

test('a lookup for Baileys answers only with a message of the same direction', async () => {
  const received = { key: { id: 'X', remoteJid: group, fromMe: false }, message: { conversation: 'from a client' } };
  const sent = { key: { id: 'X', remoteJid: group, fromMe: true }, message: { conversation: 'ours' } };
  // A retry receipt names a message we received as if we had sent it: nothing to resend.
  assert.equal(await service([received]).getMessage({ id: 'X', remoteJid: group, fromMe: true }, false, true), undefined);
  assert.deepEqual(await service([received, sent]).getMessage({ id: 'X', remoteJid: group, fromMe: true }, false, true), {
    conversation: 'ours',
  });
  // The parent of an edit or a poll vote that somebody else sent is still found.
  assert.deepEqual(await service([received]).getMessage({ id: 'X', remoteJid: group, fromMe: false }, false, true), {
    conversation: 'from a client',
  });
  // A just-sent copy is ours: it never answers a key that says somebody else sent it.
  const wa = service([]);
  wa.recentOutboundMessages = new RecentOutboundMessages();
  wa.recentOutboundMessages.remember({ key: { id: 'X', remoteJid: group, fromMe: true }, message: reaction });
  assert.equal(await wa.getMessage({ id: 'X', remoteJid: group, fromMe: false }, false, true), undefined);
  assert.deepEqual(await wa.getMessage({ id: 'X', remoteJid: group, fromMe: true }, false, true), reaction);
  // EVO's own lookups keep finding a message whatever the key says.
  assert.deepEqual(await service([received]).getMessage({ id: 'X', remoteJid: group, fromMe: true }), {
    conversation: 'from a client',
  });
});

test('recent outbound copies expire and stay bounded', () => {
  let now = 0;
  const recent = new RecentOutboundMessages(1000, 2, () => now);
  recent.remember({ key: { id: 'A' }, message: { conversation: 'a' } });
  recent.remember({ key: { id: 'B' }, message: { conversation: 'b' } });
  recent.remember({ key: { id: 'C' }, message: { conversation: 'c' } });
  assert.equal(recent.get('A'), undefined);
  assert.deepEqual(recent.get('C'), { conversation: 'c' });
  now = 1000;
  assert.equal(recent.get('B'), undefined);
  recent.remember({ key: { id: 'D' } });
  assert.equal(recent.get('D'), undefined);
});
