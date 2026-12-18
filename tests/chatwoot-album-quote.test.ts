import assert from 'node:assert/strict';
import test from 'node:test';
import { albumQuoteAnchor } from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-album-quote';

const peer = '42@lid';
const key = { id: 'album', remoteJid: peer, fromMe: false };
const parent = {
  id: 'cm00000000000000000000000',
  key,
  instanceId: 'a',
  messageType: 'albumMessage',
  message: { albumMessage: { expectedImageCount: 2, expectedVideoCount: 0 } },
};
const photo = (n: number) => ({
  instanceId: 'a',
  key: { ...key, id: String(n) },
  messageType: 'imageMessage',
  message: {
    imageMessage: {},
    messageContextInfo: {
      messageAssociation: {
        associationType: 1,
        parentMessageKey: { id: 'album', remoteJid: '77@lid', fromMe: true },
      },
    },
  },
  chatwootConversationId: 7,
  chatwootInboxId: 8,
  chatwootMessageId: n,
});
const check = (rows: any[], p: any = parent) =>
  albumQuoteAnchor(
    {
      findMany: async ({ where, take }) => {
        assert.equal(where.message.equals, 'album');
        assert.equal(take, 3);
        return rows;
      },
    },
    p,
    peer,
    'a',
  );

test('jump to the first bound photo, including reversed arrival order', async () => {
  assert.equal(await check([photo(12), photo(11)]), 11);
});
test('no link across chats, instances, inboxes, senders or ambiguous albums', async () => {
  for (const changed of [
    { chatwootConversationId: 4 },
    { chatwootInboxId: 3 },
    { instanceId: 'b' },
    { key: { ...photo(2).key, remoteJid: '88@lid' } },
    { key: { ...photo(2).key, fromMe: true } },
    { chatwootMessageId: null },
    { message: {} },
    { messageType: 'videoMessage' },
    { chatwootMessageId: 1 },
    { key: photo(1).key },
  ]) {
    assert.equal(await check([photo(1), { ...photo(2), ...changed }]), null);
  }
  assert.equal(await check([photo(1)]), null);
  assert.equal(await check([photo(1), photo(2), photo(3)]), null);
  assert.equal(await check([photo(1), photo(2)], { ...parent, chatwootMessageId: 21 }), null);
});
