import assert from 'node:assert/strict';
import test from 'node:test';

import { authKeyFieldPrefix, authKeyIdsOfType } from '../src/utils/auth-state-key-ids';

test('ids of a key type are read back from the hash field names', () => {
  const fields = ['message-secret-1@s.whatsapp.net|A', 'message-secret-120363@g.us|B|2@lid', 'pre-key-7', 'creds'];
  assert.equal(authKeyFieldPrefix('message-secret'), 'message-secret-');
  assert.deepEqual(authKeyIdsOfType('message-secret', fields), ['1@s.whatsapp.net|A', '120363@g.us|B|2@lid']);
  assert.deepEqual(authKeyIdsOfType('pre-key', fields), ['7']);
  assert.deepEqual(authKeyIdsOfType('session', fields), []);
});

test('a sender key is not mistaken for the sender-key memory of the same group', () => {
  const fields = ['sender-key-120363@g.us::1::0', 'sender-key-memory-120363@g.us'];
  assert.deepEqual(authKeyIdsOfType('sender-key', fields), ['120363@g.us::1::0']);
  assert.deepEqual(authKeyIdsOfType('sender-key-memory', fields), ['120363@g.us']);
});
