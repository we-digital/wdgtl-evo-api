import assert from 'node:assert/strict';
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';

import * as baileys from 'baileys';
import { proto } from 'baileys';
import ts from 'typescript';

import * as normalized from '../src/api/integrations/channel/whatsapp/normalized-whatsapp-edit';
import * as replay from '../src/api/integrations/channel/whatsapp/whatsapp-encrypted-edit-replay';
import * as secretEdit from '../src/api/integrations/channel/whatsapp/whatsapp-secret-edit';

const { decryptWhatsappSecretEdit, encryptedWhatsappEdit } = secretEdit;

const GROUP = '120363000000001@g.us';
const LID = '247700000000001@lid';
const PN = '33600000001@s.whatsapp.net';
const ORIGINAL_ID = '3B3D65EB4A792C175327';

// Sender side, as a WhatsApp client builds it (whatsmeow msgsecret.go, "Message Edit").
function encryptEdit(
  secret: Buffer,
  origin: string,
  editor: string,
  edited: Record<string, any>,
  options: { id?: string; remoteJid?: string; timestampMs?: number; type?: number } = {},
) {
  const id = options.id ?? ORIGINAL_ID;
  const remoteJid = options.remoteJid ?? GROUP;
  const plaintext = proto.Message.encode(
    proto.Message.fromObject({
      protocolMessage: {
        type: options.type ?? 14,
        key: { remoteJid, fromMe: true, id },
        editedMessage: edited,
        timestampMs: options.timestampMs ?? 1796717946973,
      },
    }),
  ).finish();
  const key = Buffer.from(
    hkdfSync('sha256', secret, Buffer.alloc(0), Buffer.from(`${id}${origin}${editor}Message Edit`), 32),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const payload = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return {
    secretEncType: 2,
    encIv: iv.toString('base64'),
    encPayload: payload.toString('base64'),
    targetMessageKey: { id, fromMe: true, remoteJid },
  };
}

function groupFixture(secret = randomBytes(32)) {
  const originalKey = {
    id: ORIGINAL_ID,
    fromMe: false,
    remoteJid: GROUP,
    participant: LID,
    addressingMode: 'lid',
    participantAlt: PN,
  };
  const original = {
    key: originalKey,
    message: { conversation: 'How long to get one?', messageContextInfo: { messageSecret: secret.toString('base64') } },
  };
  const envelopeKey = { ...originalKey, id: '3B77BC1A2046E99C8B24' };
  return { secret, original, envelopeKey };
}

test('group edit from a LID-addressed participant decrypts to the new text', () => {
  const { secret, original, envelopeKey } = groupFixture();
  const encrypted = encryptEdit(secret, LID, LID, { conversation: 'I will handle it then.' });
  const edit = decryptWhatsappSecretEdit({ envelopeKey, encrypted, envelopeTimestamp: 1796717947, original });
  assert.deepEqual(edit.key, { id: ORIGINAL_ID, remoteJid: GROUP, fromMe: false, participant: LID });
  assert.deepEqual(edit.message, { conversation: 'I will handle it then.' });
  assert.equal(edit.timestamp, 1796717946);
});

test('the stored PN spelling of the same author is tried too', () => {
  const { secret, original, envelopeKey } = groupFixture();
  const encrypted = encryptEdit(secret, PN, PN, { extendedTextMessage: { text: 'new' } });
  const edit = decryptWhatsappSecretEdit({
    envelopeKey: { ...envelopeKey, participant: PN, participantAlt: LID },
    encrypted,
    original,
  });
  assert.equal(edit.message.extendedTextMessage.text, 'new');
});

test('a wrong secret or another author is refused', () => {
  const { original, envelopeKey } = groupFixture();
  const forged = encryptEdit(randomBytes(32), LID, LID, { conversation: 'forged' });
  assert.throws(() => decryptWhatsappSecretEdit({ envelopeKey, encrypted: forged, original }), /authentication failed/);
  const { secret } = groupFixture();
  const other = { ...envelopeKey, participant: '999@lid', participantAlt: '999@s.whatsapp.net' };
  assert.throws(
    () =>
      decryptWhatsappSecretEdit({
        envelopeKey: other,
        encrypted: encryptEdit(secret, '999@lid', '999@lid', { conversation: 'x' }),
        original,
      }),
    /author differs/,
  );
});

test('target and inner protocol identity must match the original', () => {
  const { secret, original, envelopeKey } = groupFixture();
  const otherTarget = encryptEdit(secret, LID, LID, { conversation: 'x' }, { id: 'OTHER' });
  assert.throws(() => decryptWhatsappSecretEdit({ envelopeKey, encrypted: otherTarget, original }), /target identity/);
  const revoke = encryptEdit(secret, LID, LID, { conversation: 'x' }, { type: 0 });
  assert.throws(() => decryptWhatsappSecretEdit({ envelopeKey, encrypted: revoke, original }), /not an edit/);
  const otherChat = encryptEdit(secret, LID, LID, { conversation: 'x' });
  assert.throws(
    () =>
      decryptWhatsappSecretEdit({
        envelopeKey: { ...envelopeKey, remoteJid: '1203630099@g.us' },
        encrypted: otherChat,
        original,
      }),
    /target identity/,
  );
});

test('DM edit addressed by LID matches the PN original via remoteJidAlt; raw bytes are accepted', () => {
  const secret = randomBytes(32);
  const original = {
    key: { id: ORIGINAL_ID, fromMe: false, remoteJid: PN, remoteJidAlt: LID },
    message: { conversation: 'old', messageContextInfo: { messageSecret: secret.toString('base64') } },
  };
  const encrypted: any = encryptEdit(secret, LID, LID, { conversation: 'new' }, { remoteJid: LID });
  encrypted.encIv = new Uint8Array(Buffer.from(encrypted.encIv, 'base64'));
  encrypted.encPayload = { ...new Uint8Array(Buffer.from(encrypted.encPayload, 'base64')) };
  const edit = decryptWhatsappSecretEdit({
    envelopeKey: { id: 'E', fromMe: false, remoteJid: LID, remoteJidAlt: PN },
    encrypted,
    original,
  });
  assert.deepEqual(edit.key, { id: ORIGINAL_ID, remoteJid: LID, fromMe: false });
  assert.equal(edit.message.conversation, 'new');
});

test('own edit (fromMe) uses this device user as author', () => {
  const secret = randomBytes(32);
  const me = '6280000000001@s.whatsapp.net';
  const original = {
    key: { id: ORIGINAL_ID, fromMe: true, remoteJid: GROUP, participant: me },
    message: { conversation: 'old', messageContextInfo: { messageSecret: secret.toString('base64') } },
  };
  const encrypted = encryptEdit(secret, '6280000000001@lid', '6280000000001@lid', { conversation: 'new' });
  const edit = decryptWhatsappSecretEdit({
    envelopeKey: { id: 'E', fromMe: true, remoteJid: GROUP },
    encrypted,
    original,
    ownJids: ['6280000000001:12@s.whatsapp.net', '6280000000001:12@lid'],
  });
  assert.equal(edit.message.conversation, 'new');
});

test('the live path opens envelopes only while Baileys does not', () => {
  const message = { secretEncryptedMessage: { secretEncType: 2 } };
  assert.ok(secretEdit.liveEncryptedWhatsappEdit(message, false));
  assert.equal(secretEdit.liveEncryptedWhatsappEdit(message, true), null);
  assert.equal(secretEdit.BAILEYS_OPENS_MESSAGE_ADDONS, typeof (baileys as any).decryptMessageAddon === 'function');
});

test('only MESSAGE_EDIT secret envelopes are edits', () => {
  assert.equal(encryptedWhatsappEdit({ secretEncryptedMessage: { secretEncType: 1 } }), null);
  assert.equal(encryptedWhatsappEdit({ conversation: 'x' }), null);
  assert.ok(encryptedWhatsappEdit({ secretEncryptedMessage: { secretEncType: 2 } }));
});

// Live wiring: the literal service method and the upsert call site.
const file = fs.readFileSync('src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts', 'utf8');
const ast = ts.createSourceFile('service.ts', file, ts.ScriptTarget.Latest, true);
let method: ts.MethodDeclaration;
let upsert: ts.Expression;
const visit = (node: ts.Node) => {
  if (ts.isMethodDeclaration(node) && node.name.getText(ast) === 'applyEncryptedWhatsappEdit') method = node;
  if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && node.name.text === 'messages.upsert')
    upsert = node.initializer;
  ts.forEachChild(node, visit);
};
visit(ast);

test('messages.upsert opens encrypted edits before the plaintext protocol branch', () => {
  assert.ok(upsert && method);
  const body = upsert.getText(ast);
  const call = body.indexOf('await this.applyEncryptedWhatsappEdit(received)');
  assert.ok(call > 0 && body.indexOf('liveEncryptedWhatsappEdit(received?.message)') < call);
  assert.ok(call < body.indexOf('const protocol ='));
});

test('applyEncryptedWhatsappEdit hands the decrypted edit to applyNativeWhatsappEdit', async () => {
  const code = ts.transpileModule(
    `const apply = ${method.getText(ast).replace(/^private async applyEncryptedWhatsappEdit/, 'async function')};`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
  ).outputText;
  const apply = new Function(...Object.keys(secretEdit), `${code}; return apply;`)(...Object.values(secretEdit));
  const { secret, original, envelopeKey } = groupFixture();
  const row = { id: 'row-1', instanceId: 'i-1', ...original };
  const reads: any[] = [];
  const applied: any[] = [];
  const context = {
    instanceId: 'i-1',
    instance: { wuid: '6280000000001@s.whatsapp.net' },
    client: { user: { id: '6280000000001:3@s.whatsapp.net', lid: '6280000000001:3@lid' } },
    prismaRepository: {
      message: {
        findMany: async ({ where }: any) => {
          reads.push(where);
          return [row];
        },
      },
    },
    applyNativeWhatsappEdit: async (...args: any[]) => applied.push(args),
  };
  await apply.call(context, {
    key: envelopeKey,
    messageTimestamp: 1796717947,
    message: { secretEncryptedMessage: encryptEdit(secret, LID, LID, { conversation: 'new text' }) },
  });
  assert.equal(reads[0].instanceId, 'i-1');
  assert.deepEqual(reads[0].AND[0], { key: { path: ['id'], equals: ORIGINAL_ID } });
  assert.deepEqual(applied, [
    [{ id: ORIGINAL_ID, remoteJid: GROUP, fromMe: false, participant: LID }, { conversation: 'new text' }, 1796717946],
  ]);
});

// Replay: plan picks the newest edit per original and skips what is applied or gone.
function replayFixture() {
  const { secret, original, envelopeKey } = groupFixture();
  const target: replay.ReplayRow = {
    id: 'orig-1',
    instanceId: 'i-1',
    key: original.key,
    message: original.message,
    messageType: 'conversation',
    contextInfo: null,
    messageTimestamp: 1796717763,
    status: 'READ',
    chatwootMessageId: 6353884,
    chatwootConversationId: 9113,
    chatwootInboxId: 45,
  };
  const envelope = (id: string, text: string, timestampMs: number): replay.ReplayRow => ({
    id,
    instanceId: 'i-1',
    key: { ...envelopeKey, id },
    message: { secretEncryptedMessage: encryptEdit(secret, LID, LID, { conversation: text }, { timestampMs }) },
    contextInfo: null,
    messageTimestamp: Math.floor(timestampMs / 1000),
    status: 'READ',
    chatwootMessageId: null,
    chatwootConversationId: null,
    chatwootInboxId: null,
  });
  const rows = [envelope('E1', 'first edit', 1796717946000), envelope('E2', 'second edit', 1796718000000)];
  const reader: replay.ReplayReader = {
    instances: async () => [{ id: 'i-1', name: 'd-kitas', ownerJid: null }],
    envelopes: async () => rows,
    originals: async (instanceId, id) => (instanceId === 'i-1' && id === ORIGINAL_ID ? [structuredClone(target)] : []),
  };
  return { target, rows, reader };
}

test('replay plan keeps the newest edit per original and reports aggregates', async () => {
  const { reader } = replayFixture();
  const plan = await replay.planEncryptedEditReplay(reader, { since: new Date(0) });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].content, 'second edit');
  assert.equal(plan.items[0].projected.conversation, 'second edit');
  assert.deepEqual(plan.skipped, { superseded_by_newer_edit: 1 });
  const report = replay.encryptedEditReplayReport(plan, [6353884]);
  assert.deepEqual(report.byInbox, { 'group:inbox_45:from_contact': { messages: 1 } });
  assert.equal(report.samples[0].sourceId, `WAID:${ORIGINAL_ID}`);
  assert.equal('newTextStart' in report.samples[0], false);
});

test('replay plan skips applied, deleted and filtered originals', async () => {
  const { reader, target } = replayFixture();
  target.contextInfo = { weDigitalLastProviderEditTimestamp: 1796718000 };
  const originals = reader.originals;
  reader.originals = async (...args) =>
    (await originals(...args)).map((row) => ({ ...row, contextInfo: target.contextInfo }));
  let plan = await replay.planEncryptedEditReplay(reader, { since: new Date(0) });
  assert.equal(plan.items.length, 0);
  assert.equal(plan.skipped.already_applied, 2);
  reader.originals = async (...args) => (await originals(...args)).map((row) => ({ ...row, status: 'DELETED' }));
  plan = await replay.planEncryptedEditReplay(reader, { since: new Date(0) });
  assert.equal(plan.skipped.original_deleted, 2);
  plan = await replay.planEncryptedEditReplay(replayFixture().reader, { since: new Date(0), scope: 'dm' });
  assert.equal(plan.skipped.scope_filtered, 2);
});

test('replay apply edits Chatwoot first, then the EVO row; a changed row is left alone', async () => {
  const { reader, target } = replayFixture();
  const plan = await replay.planEncryptedEditReplay(reader, { since: new Date(0) });
  const calls: any[] = [];
  let fresh = [structuredClone(target)];
  const writer: replay.ReplayWriter = {
    current: async () => fresh,
    editChatwoot: async (instanceId, edit) => {
      calls.push(['chatwoot', instanceId, edit]);
    },
    persist: async (item, source, originalTimestamp) => {
      calls.push(['persist', item.original.id, source.id, originalTimestamp]);
      return true;
    },
  };
  assert.deepEqual(await replay.applyEncryptedEditReplay(plan, writer), {
    applied: 1,
    changedSincePlan: 0,
    chatwootFailed: 0,
    evoPersistFailed: 0,
  });
  assert.deepEqual(calls, [
    [
      'chatwoot',
      'i-1',
      {
        messageId: 6353884,
        conversationId: 9113,
        content: 'second edit',
        sourceId: `WAID:${ORIGINAL_ID}`,
        direction: 'incoming',
      },
    ],
    ['persist', 'orig-1', 'orig-1', 1796717763],
  ]);
  fresh = [{ ...structuredClone(target), status: 'EDITED' }];
  calls.length = 0;
  assert.equal((await replay.applyEncryptedEditReplay(plan, writer)).changedSincePlan, 1);
  assert.equal(calls.length, 0);
});

test('own group edit of a Chatwoot-sent original (no participant) keeps the original identity', () => {
  const secret = randomBytes(32);
  const original = {
    key: { id: ORIGINAL_ID, fromMe: true, remoteJid: GROUP },
    message: { conversation: 'old', messageContextInfo: { messageSecret: secret.toString('base64') } },
  };
  const encrypted = encryptEdit(secret, '6280000000001@lid', '6280000000001@lid', { conversation: 'new' });
  const edit = decryptWhatsappSecretEdit({
    envelopeKey: { id: 'E', fromMe: true, remoteJid: GROUP, participant: '6280000000001@lid' },
    encrypted,
    original,
    ownJids: ['6280000000001@s.whatsapp.net'],
  });
  assert.deepEqual(edit.key, { id: ORIGINAL_ID, remoteJid: GROUP, fromMe: true });
  assert.doesNotThrow(() =>
    normalized.qualifyNativeWhatsappEditKey(
      original.key,
      normalized.normalizedWhatsappEdit(edit.key, edit.message, edit.timestamp).key,
    ),
  );
});

test('a wrapped document caption edit projects onto the flat stored document', () => {
  const original = { documentMessage: { fileName: 'passport.pdf', mimetype: 'application/pdf', caption: 'old' } };
  const edit = normalized.normalizedWhatsappEdit(
    { id: ORIGINAL_ID, remoteJid: GROUP, fromMe: false },
    { documentWithCaptionMessage: { message: { documentMessage: { caption: 'new caption' } } } },
    1796717946,
  );
  assert.deepEqual(edit.message, { documentMessage: { caption: 'new caption' } });
  assert.equal(normalized.projectNativeWhatsappEdit(original, edit).documentMessage.caption, 'new caption');
});

test('an own edit on messages.update matches a Chatwoot-sent original without participant', () => {
  const edit = normalized.normalizedWhatsappEdit(
    { id: ORIGINAL_ID, remoteJid: GROUP, fromMe: true, participant: '6280000000001@lid' },
    { conversation: 'new' },
    1796717946,
  );
  assert.deepEqual(edit.key, { id: ORIGINAL_ID, remoteJid: GROUP, fromMe: true });
  assert.doesNotThrow(() =>
    normalized.qualifyNativeWhatsappEditKey({ id: ORIGINAL_ID, remoteJid: GROUP, fromMe: true }, edit.key),
  );
  const peer = normalized.normalizedWhatsappEdit(
    { id: ORIGINAL_ID, remoteJid: GROUP, fromMe: false, participant: LID },
    { conversation: 'new' },
    1796717946,
  );
  assert.equal(peer.key.participant, LID);
});

test('replay apply pauses between messages when paced', async () => {
  const { reader, target } = replayFixture();
  const plan = await replay.planEncryptedEditReplay(reader, { since: new Date(0) });
  plan.items.push({ ...plan.items[0] }, { ...plan.items[0] });
  const pauses: number[] = [];
  const writer: replay.ReplayWriter = {
    current: async () => [structuredClone(target)],
    editChatwoot: async () => undefined,
    persist: async () => true,
  };
  const result = await replay.applyEncryptedEditReplay(plan, writer, {
    paceMs: 250,
    sleep: async (ms) => {
      pauses.push(ms);
    },
  });
  assert.equal(result.applied, 3);
  assert.deepEqual(pauses, [250, 250]);
});
