import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { PairingLog, pairingStep } from '../src/api/integrations/channel/whatsapp/pairing-log';

const PHONE = '6281234567890';
const SECRET = 'c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I=';
const pairDevice = {
  tag: 'iq',
  attrs: { id: '1', type: 'set', from: 's.whatsapp.net' },
  content: [{ tag: 'pair-device', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: Buffer.from(SECRET) }] }],
};
const pairSuccess = {
  tag: 'iq',
  attrs: { id: '2', type: 'set' },
  content: [
    {
      tag: 'pair-success',
      attrs: {},
      content: [
        { tag: 'device-identity', attrs: {}, content: Buffer.from(SECRET) },
        { tag: 'device', attrs: { jid: `${PHONE}:1@s.whatsapp.net` } },
      ],
    },
  ],
};
const log = (linked: boolean) => {
  const lines: string[] = [];
  return { lines, log: new PairingLog(linked, (line) => lines.push(line), () => 0) };
};

test('an unlinked number: each step is logged, without code, key or phone', () => {
  const { lines, log: pairing } = log(false);
  pairing.inbound(pairDevice);
  pairing.update({ qr: `https://wa.me/settings/linked_devices#${SECRET}` });
  pairing.inbound({
    tag: 'notification',
    attrs: { from: 's.whatsapp.net', type: 'companion_reg_refresh', id: '3' },
    content: [{ tag: 'companion_reg_refresh', attrs: {} }],
  });
  pairing.inbound(pairSuccess);
  pairing.update({ isNewLogin: true });
  pairing.inbound({ tag: 'stream:error', attrs: { code: '515' } });
  pairing.update({
    connection: 'close',
    lastDisconnect: { error: { message: `Invalid ${PHONE}`, output: { statusCode: 515 } } },
  });
  const steps = lines.map((line) => JSON.parse(line));
  assert.deepEqual(
    steps.map((s) => [s.step, s.tag ?? s.number ?? s.reason ?? null, s.children ?? s.type ?? s.reason ?? null]),
    [
      ['received', 'iq', 'pair-device,ref'],
      ['code shown', 1, null],
      ['received', 'notification', 'companion_reg_refresh'],
      ['received', 'iq', 'pair-success,device-identity,device'],
      ['linked', null, null],
      ['received', 'stream:error', '515'],
      ['closed', '515', '515'],
    ],
  );
  for (const secret of [PHONE, SECRET]) assert(!lines.join('\n').includes(secret));
});

test('an error answer keeps its number', () => {
  assert.deepEqual(
    pairingStep({ tag: 'iq', attrs: { type: 'error' }, content: [{ tag: 'error', attrs: { code: '400', text: PHONE } }] }),
    { tag: 'iq', type: 'error', children: 'error', reason: '400' },
  );
});

test('keep-alive and presence are not logged', () => {
  assert.equal(pairingStep({ tag: 'iq', attrs: { type: 'result' } }), null);
  assert.equal(pairingStep({ tag: 'presence', attrs: {} }), null);
  assert.equal(pairingStep(undefined), null);
});

test('a linked number logs only a refused login', () => {
  const { lines, log: pairing } = log(true);
  pairing.inbound({ tag: 'message', attrs: { from: `${PHONE}@s.whatsapp.net` }, content: [] });
  pairing.update({ connection: 'close', lastDisconnect: { error: { message: 'x', output: { statusCode: 428 } } } });
  assert.equal(lines.length, 0);
  pairing.inbound({ tag: 'failure', attrs: { reason: '401' } });
  assert.equal(JSON.parse(lines[0]).reason, '401');
});

test("codes change at Baileys' own pace", () => {
  const source = readFileSync('src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts', 'utf8');
  assert(!/qrTimeout:/.test(source));
});
