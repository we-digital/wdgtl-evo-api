import assert from 'node:assert/strict';
import test from 'node:test';

import { describeRetryRequest } from '../src/api/integrations/channel/whatsapp/retry-request-log';

const me = { id: '111111:16@s.whatsapp.net', lid: '999999:16@lid' };
const retry = [{ tag: 'retry', attrs: { count: '2', id: 'WD1', error: '4' } }];

test("logs a client phone's request without its number", () => {
  const entry = describeRetryRequest({ attrs: { id: 'WD1', from: '222222@lid', type: 'retry' }, content: retry }, me);
  assert.deepEqual(entry, {
    event: 'whatsapp_retry_request',
    providerMessageId: 'WD1',
    count: 2,
    errorCode: '4',
    withKeys: false,
    address: 'lid',
    group: false,
    ownDevice: false,
    device: 0,
  });
  assert.doesNotMatch(JSON.stringify(entry), /222222/);
});

test('marks our own linked device and a group member', () => {
  const own = describeRetryRequest({ attrs: { id: 'WD2', from: '999999:17@lid' } }, me);
  assert.equal(own?.ownDevice, true);
  assert.equal(own?.device, 17);
  const group = describeRetryRequest({ attrs: { id: 'WD3', from: '1@g.us', participant: '222222:3@lid' } }, me);
  assert.equal(group?.group, true);
  assert.equal(group?.ownDevice, false);
  assert.equal(group?.device, 3);
});

test('ignores a receipt without an id', () => {
  assert.equal(describeRetryRequest({ attrs: { from: '222222@lid' } }, me), undefined);
});
