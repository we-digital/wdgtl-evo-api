import assert from 'node:assert/strict';
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';

import { proto } from 'baileys';
import ts from 'typescript';

import * as reactionReplay from '../src/api/integrations/channel/whatsapp/whatsapp-encrypted-reaction-replay';
import * as secretAddons from '../src/api/integrations/channel/whatsapp/whatsapp-secret-edit';

const { decryptWhatsappSecretReaction, liveEncryptedWhatsappReaction } = secretAddons;

const GROUP = '120363000000001@g.us';
const AUTHOR_LID = '247700000000001@lid';
const AUTHOR_PN = '33600000001@s.whatsapp.net';
const REACTOR_LID = '188800000000002@lid';
const REACTOR_PN = '6281200000002@s.whatsapp.net';
const TARGET = '3EB0AAAAAAAAAAAAAAAA';

// Sender side, as a WhatsApp client builds it (use case "Enc Reaction", no AAD).
function encryptReaction(secret: Buffer, origin: string, reactor: string, text: string, id = TARGET) {
  const plaintext = proto.Message.ReactionMessage.encode(
    proto.Message.ReactionMessage.fromObject({
      key: { remoteJid: GROUP, fromMe: false, id, participant: origin },
      text,
      senderTimestampMs: 1796717946973,
    }),
  ).finish();
  const key = Buffer.from(
    hkdfSync('sha256', secret, Buffer.alloc(0), Buffer.from(`${id}${origin}${reactor}Enc Reaction`), 32),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  return {
    encIv: iv.toString('base64'),
    encPayload: Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]).toString('base64'),
    targetMessageKey: { id, fromMe: false, remoteJid: GROUP, participant: origin },
  };
}

function fixture(secret = randomBytes(32)) {
  const original = {
    key: { id: TARGET, fromMe: false, remoteJid: GROUP, participant: AUTHOR_LID, participantAlt: AUTHOR_PN },
    message: { conversation: 'Photo of passport', messageContextInfo: { messageSecret: secret.toString('base64') } },
  };
  const envelopeKey = {
    id: 'ENC-REACTION-1',
    fromMe: false,
    remoteJid: GROUP,
    participant: REACTOR_LID,
    participantAlt: REACTOR_PN,
  };
  return { secret, original, envelopeKey };
}

test('a participant reaction to another participant message opens to a plain reaction', () => {
  const { secret, original, envelopeKey } = fixture();
  const reaction = decryptWhatsappSecretReaction({
    envelopeKey,
    encrypted: encryptReaction(secret, AUTHOR_LID, REACTOR_LID, '👍'),
    original,
  });
  assert.deepEqual(reaction, {
    key: { id: TARGET, remoteJid: GROUP, fromMe: false, participant: AUTHOR_LID },
    text: '👍',
    senderTimestampMs: 1796717946973,
  });
});

test('PN spellings of author and reactor are tried as well', () => {
  const { secret, original, envelopeKey } = fixture();
  const reaction = decryptWhatsappSecretReaction({
    envelopeKey,
    encrypted: encryptReaction(secret, AUTHOR_PN, REACTOR_PN, '🙏'),
    original,
  });
  assert.equal(reaction.text, '🙏');
});

test('a reaction on our own message uses this account as the original author', () => {
  const secret = randomBytes(32);
  const me = '6280000000001@s.whatsapp.net';
  const original = {
    key: { id: TARGET, fromMe: true, remoteJid: GROUP },
    message: { conversation: 'Invoice', messageContextInfo: { messageSecret: secret.toString('base64') } },
  };
  const reaction = decryptWhatsappSecretReaction({
    envelopeKey: fixture().envelopeKey,
    encrypted: encryptReaction(secret, me, REACTOR_LID, '❤️'),
    original,
    ownJids: ['6280000000001:7@s.whatsapp.net'],
  });
  assert.deepEqual(reaction.key, { id: TARGET, remoteJid: GROUP, fromMe: true });
});

test('a removal (empty emoji) is kept; a wrong secret or target is refused', () => {
  const { secret, original, envelopeKey } = fixture();
  const removal = decryptWhatsappSecretReaction({
    envelopeKey,
    encrypted: encryptReaction(secret, AUTHOR_LID, REACTOR_LID, ''),
    original,
  });
  assert.equal(removal.text, '');
  assert.throws(
    () =>
      decryptWhatsappSecretReaction({
        envelopeKey,
        encrypted: encryptReaction(randomBytes(32), AUTHOR_LID, REACTOR_LID, '👍'),
        original,
      }),
    /authentication failed/,
  );
  assert.throws(
    () =>
      decryptWhatsappSecretReaction({
        envelopeKey,
        encrypted: encryptReaction(secret, AUTHOR_LID, REACTOR_LID, '👍', 'OTHER'),
        original,
      }),
    /target identity/,
  );
});

test('the live path opens encrypted reactions only while Baileys does not', () => {
  const message = { encReactionMessage: { targetMessageKey: { id: TARGET } } };
  assert.ok(liveEncryptedWhatsappReaction(message, false));
  assert.equal(liveEncryptedWhatsappReaction(message, true), null);
  assert.equal(liveEncryptedWhatsappReaction({ reactionMessage: {} }, false), null);
});

// Live wiring: literal service code.
const file = fs.readFileSync('src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts', 'utf8');
const ast = ts.createSourceFile('service.ts', file, ts.ScriptTarget.Latest, true);
const methods: Record<string, ts.MethodDeclaration> = {};
let upsert: ts.Expression;
let handler: ts.MethodDeclaration;
const visit = (node: ts.Node) => {
  if (ts.isMethodDeclaration(node)) methods[node.name.getText(ast)] = node;
  if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && node.name.text === 'messages.upsert')
    upsert = node.initializer;
  if (ts.isMethodDeclaration(node) && node.name.getText(ast) === 'eventHandler') handler = node;
  ts.forEachChild(node, visit);
};
visit(ast);
const compile = (name: string, bindings: Record<string, unknown>) => {
  const code = ts.transpileModule(
    `const fn = ${methods[name].getText(ast).replace(new RegExp(`^private (async )?${name}`), (_m, a) => `${a ?? ''}function`)};`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
  ).outputText;
  return new Function(...Object.keys(bindings), `${code}; return fn;`)(...Object.values(bindings));
};

test('messages.upsert opens an encrypted reaction before the message is stored and forwarded', () => {
  const body = upsert.getText(ast);
  const open = body.indexOf(
    'received.message = { reactionMessage: await this.openEncryptedWhatsappReaction(received) }',
  );
  assert.ok(open > 0 && body.indexOf('liveEncryptedWhatsappReaction(received?.message)') < open);
  assert.ok(open < body.indexOf('this.prepareMessage(received)'));
  assert.ok(body.indexOf('this.encryptedReactionEnvelopes.set(received.key.id') > 0);
  const events = handler.getText(ast);
  assert.ok(events.indexOf("events['messages.upsert']") < events.indexOf("events['messages.reaction']"));
});

function serviceContext(original: any) {
  const reads: any[] = [];
  const context: any = {
    instanceId: 'i-1',
    instance: { name: 'd-kitas', wuid: '6280000000001@s.whatsapp.net' },
    client: { user: { id: '6280000000001:3@s.whatsapp.net' } },
    prismaRepository: {
      message: {
        findMany: async ({ where }: any) => {
          reads.push(where);
          return [original];
        },
        updateMany: async (args: any) => {
          context.updates.push(args);
          return { count: 1 };
        },
      },
    },
    updates: [] as any[],
    admitted: [] as any[],
    encryptedReactionEnvelopes: new Map(),
    configService: { get: () => ({ ENABLED: true }) },
    localChatwoot: { enabled: true },
    logger: { warn: (line: string) => context.warnings.push(line) },
    warnings: [] as string[],
    prepareMessage: (message: any) => ({ ...message, messageType: Object.keys(message.message)[0] }),
    chatwootService: {
      admitWhatsappEvent: async (event: string, instance: any, body: any) => {
        context.admitted.push({ event, instance, body });
        return { delivery: Promise.resolve({}) };
      },
    },
  };
  context.findAddonOriginal = compile('findAddonOriginal', {}).bind(context);
  context.ownWhatsappJids = compile('ownWhatsappJids', {}).bind(context);
  return { context, reads };
}

test('older Baileys: openEncryptedWhatsappReaction returns the plain reactionMessage', async () => {
  const { secret, original, envelopeKey } = fixture();
  const { context, reads } = serviceContext({ id: 'row-1', ...original });
  const open = compile('openEncryptedWhatsappReaction', secretAddons);
  const reaction = await open.call(context, {
    key: envelopeKey,
    message: { encReactionMessage: encryptReaction(secret, AUTHOR_LID, REACTOR_LID, '👍') },
  });
  assert.equal(reaction.text, '👍');
  assert.deepEqual(reads[0].AND[0], { key: { path: ['id'], equals: TARGET } });
  assert.equal(reads[0].AND.length, 2); // a reaction may target anyone's message: no fromMe filter
});

test('newer Baileys: messages.reaction forwards only remembered encrypted envelopes, once', async () => {
  const { original, envelopeKey } = fixture();
  const { context } = serviceContext({ id: 'row-1', ...original });
  const runs: string[] = [];
  const forward = compile('forwardOpenedWhatsappReactions', {
    ...secretAddons,
    Events: { MESSAGES_UPSERT: 'messages.upsert' },
    whatsappIngestRunner: {
      run: async (key: string, work: () => Promise<unknown>) => {
        runs.push(key);
        await work();
      },
    },
  });
  context.encryptedReactionEnvelopes.set(envelopeKey.id, { pushName: 'Client', messageTimestamp: 1796717947 });
  const event = {
    key: { id: TARGET, fromMe: false, remoteJid: GROUP, participant: AUTHOR_LID },
    reaction: { key: envelopeKey, text: '👍', senderTimestampMs: 1796717946973 },
  };
  const plain = {
    key: { id: TARGET, fromMe: false, remoteJid: GROUP, participant: AUTHOR_LID },
    reaction: { key: { ...envelopeKey, id: 'PLAIN-REACTION' }, text: '😂' },
  };
  await forward.call(context, [event, plain]);
  await forward.call(context, [event]); // replayed event: already forwarded
  assert.equal(context.admitted.length, 1);
  assert.deepEqual(context.admitted[0].body.message, {
    reactionMessage: {
      key: { id: TARGET, remoteJid: GROUP, fromMe: false, participant: AUTHOR_LID },
      text: '👍',
      senderTimestampMs: 1796717946973,
    },
  });
  assert.equal(context.admitted[0].body.pushName, 'Client');
  assert.deepEqual(runs, [`i-1|${GROUP}`]);
  assert.equal(context.updates[0].where.messageType, 'encReactionMessage');
  assert.equal(context.updates[0].data.messageType, 'reactionMessage');
});

// Replay
function replayFixture() {
  const { secret, original, envelopeKey } = fixture();
  const target: reactionReplay.ReactionRow = {
    id: 'orig-1',
    instanceId: 'i-1',
    key: original.key,
    message: original.message,
    messageType: 'conversation',
    pushName: null,
    messageTimestamp: 1796717000,
    status: 'READ',
    chatwootMessageId: 777,
    chatwootConversationId: 55,
    chatwootInboxId: 108,
  };
  const envelope = (id: string, text: string, ts: number): reactionReplay.ReactionRow => ({
    id,
    instanceId: 'i-1',
    key: { ...envelopeKey, id },
    message: { encReactionMessage: encryptReaction(secret, AUTHOR_LID, REACTOR_LID, text) },
    messageType: 'encReactionMessage',
    pushName: 'Client',
    messageTimestamp: ts,
    status: 'READ',
    chatwootMessageId: null,
    chatwootConversationId: null,
    chatwootInboxId: null,
  });
  const rows = [envelope('R1', '👍', 1796717100), envelope('R2', '🙏', 1796717200)];
  let plain: reactionReplay.ReactionRow[] = [];
  const reader: reactionReplay.ReactionReplayReader = {
    instances: async () => [{ id: 'i-1', name: 'p-instance', ownerJid: null }],
    envelopes: async () => rows,
    originals: async (_i, id) => (id === TARGET ? [structuredClone(target)] : []),
    plainReactions: async () => plain,
  };
  return { reader, rows, target, setPlain: (value: reactionReplay.ReactionRow[]) => (plain = value) };
}

test('reaction replay keeps the newest reaction per reactor and target', async () => {
  const { reader } = replayFixture();
  const plan = await reactionReplay.planEncryptedReactionReplay(reader, { since: new Date(0) });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].reaction.text, '🙏');
  assert.equal(plan.items[0].actor.actor_id, REACTOR_LID);
  assert.deepEqual(plan.skipped, { superseded_by_newer_encrypted_reaction: 1 });
  assert.deepEqual(reactionReplay.encryptedReactionReplayReport(plan).byInbox, { 'group:inbox_108': { reactions: 1 } });
});

test('reaction replay skips a reaction the same reactor later replaced with a plain one', async () => {
  const { reader, setPlain } = replayFixture();
  setPlain([
    {
      id: 'plain',
      instanceId: 'i-1',
      key: { id: 'P', fromMe: false, remoteJid: GROUP, participant: REACTOR_LID },
      message: { reactionMessage: { key: { id: TARGET }, text: '' } },
      messageType: 'reactionMessage',
      messageTimestamp: 1796717300,
      status: 'READ',
      chatwootMessageId: null,
      chatwootConversationId: null,
      chatwootInboxId: null,
    },
  ]);
  const plan = await reactionReplay.planEncryptedReactionReplay(reader, { since: new Date(0) });
  assert.equal(plan.items.length, 0);
  assert.equal(plan.skipped.superseded_by_newer_plain_reaction, 2);
});

test('reaction replay apply reacts in Chatwoot, then rewrites the envelope; changed rows are left', async () => {
  const { reader, rows } = replayFixture();
  const plan = await reactionReplay.planEncryptedReactionReplay(reader, { since: new Date(0) });
  const calls: any[] = [];
  let current = [structuredClone(rows[1])];
  const writer: reactionReplay.ReactionReplayWriter = {
    current: async () => current,
    accountId: async () => 1,
    reactChatwoot: async (instanceId, request) => {
      calls.push(['react', instanceId, request]);
    },
    persist: async (item) => {
      calls.push(['persist', item.envelope.id]);
      return true;
    },
  };
  assert.equal((await reactionReplay.applyEncryptedReactionReplay(plan, writer)).applied, 1);
  assert.equal(calls[0][2].path, '/api/v1/accounts/1/conversations/55/messages/777/react');
  assert.equal(calls[0][2].data.emoji, '🙏');
  assert.equal(calls[0][2].data.skip_native, true);
  assert.equal(calls[0][2].data.actor_name, 'Client');
  assert.deepEqual(calls[1], ['persist', 'R2']);
  current = [{ ...structuredClone(rows[1]), messageType: 'reactionMessage' }];
  calls.length = 0;
  assert.equal((await reactionReplay.applyEncryptedReactionReplay(plan, writer)).changedSincePlan, 1);
  assert.equal(calls.length, 0);
});
