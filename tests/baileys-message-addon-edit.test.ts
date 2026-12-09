import assert from 'node:assert/strict';
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import test from 'node:test';

import * as baileys from 'baileys';

import {
  normalizedWhatsappEdit,
  qualifyNativeWhatsappEditKey,
} from '../src/api/integrations/channel/whatsapp/normalized-whatsapp-edit';
import {
  BAILEYS_OPENS_MESSAGE_ADDONS,
  plainWhatsappReaction,
} from '../src/api/integrations/channel/whatsapp/whatsapp-secret-edit';

// Runs once Baileys opens message-secret add-ons itself (fork 7.0.0-rc14-wdgtl.6+):
// the encrypted group edit from task 45 must reach messages.update in the shape the
// EVO messages.update handler hands to applyNativeWhatsappEdit.
const GROUP = '120363000000001@g.us';
const LID = '247700000000001@lid';
const PN = '33600000001@s.whatsapp.net';
const ID = '3B3D65EB4A792C175327';

test(
  'Baileys opens an encrypted group edit into an EVO-compatible messages.update',
  {
    skip: !BAILEYS_OPENS_MESSAGE_ADDONS && 'this Baileys build does not open message-secret add-ons',
  },
  async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const processMessage = require('baileys/lib/Utils/process-message.js').default;
    const { cleanMessage, proto } = baileys as any;
    const secret = randomBytes(32);
    const originalKey = { id: ID, fromMe: false, remoteJid: GROUP, participant: LID, participantAlt: PN };
    // EVO getMessage returns the stored JSON message: the secret is base64 text.
    const stored = { conversation: 'How long?', messageContextInfo: { messageSecret: secret.toString('base64') } };
    const plaintext = proto.Message.encode(
      proto.Message.fromObject({
        protocolMessage: {
          type: 14,
          key: { remoteJid: GROUP, fromMe: true, id: ID },
          editedMessage: { conversation: 'new text' },
          timestampMs: 1796717946973,
        },
      }),
    ).finish();
    const key = Buffer.from(
      hkdfSync('sha256', secret, Buffer.alloc(0), Buffer.from(`${ID}${LID}${LID}Message Edit`), 32),
    );
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const payload = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    const envelope: any = {
      key: { ...originalKey, id: 'ENVELOPE', addressingMode: 'lid' },
      messageTimestamp: 1796717947,
      message: {
        secretEncryptedMessage: {
          secretEncType: 2,
          encIv: iv,
          encPayload: payload,
          targetMessageKey: { id: ID, fromMe: true, remoteJid: GROUP },
        },
      },
    };
    const me = { id: '6280000000001:3@s.whatsapp.net', lid: '6280000000001:3@lid' };
    cleanMessage(envelope, me.id, me.lid);
    const events: any[] = [];
    const quiet = () => undefined;
    const logger: any = { debug: quiet, info: quiet, trace: quiet, warn: quiet, error: quiet };
    logger.child = () => logger;
    await processMessage(envelope, {
      shouldProcessHistoryMsg: false,
      ev: { emit: (name: string, data: any) => events.push([name, data]) },
      creds: { me },
      signalRepository: { lidMapping: { getPNForLID: async () => PN, getLIDForPN: async () => LID } },
      keyStore: {},
      logger,
      options: {},
      getMessage: async (target: any) => (target.id === ID ? stored : undefined),
    });
    const update = events.find(([name]) => name === 'messages.update')?.[1]?.[0];
    assert.ok(update, 'messages.update was not emitted');
    const edit = normalizedWhatsappEdit(
      update.key,
      update.update.message.editedMessage.message,
      Number(update.update.messageTimestamp),
    );
    qualifyNativeWhatsappEditKey(originalKey, edit.key);
    assert.equal(edit.key.id, ID);
    assert.deepEqual(edit.message, { conversation: 'new text' });
    assert.equal(edit.timestamp, 1796717946);
  },
);

test(
  'Baileys opens an encrypted reaction into the messages.reaction event EVO forwards',
  { skip: !BAILEYS_OPENS_MESSAGE_ADDONS && 'this Baileys build does not open message-secret add-ons' },
  async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const processMessage = require('baileys/lib/Utils/process-message.js').default;
    const { cleanMessage, proto } = baileys as any;
    const secret = randomBytes(32);
    const REACTOR = '188800000000002@lid';
    const originalKey = { id: ID, fromMe: false, remoteJid: GROUP, participant: LID, participantAlt: PN };
    const stored = { conversation: 'Passport', messageContextInfo: { messageSecret: secret.toString('base64') } };
    const plaintext = proto.Message.ReactionMessage.encode(
      proto.Message.ReactionMessage.fromObject({
        key: { remoteJid: GROUP, fromMe: false, id: ID, participant: LID },
        text: '👍',
        senderTimestampMs: 1796717946973,
      }),
    ).finish();
    const key = Buffer.from(
      hkdfSync('sha256', secret, Buffer.alloc(0), Buffer.from(`${ID}${LID}${REACTOR}Enc Reaction`), 32),
    );
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const payload = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    const envelope: any = {
      key: { id: 'ENC-REACTION', fromMe: false, remoteJid: GROUP, participant: REACTOR, addressingMode: 'lid' },
      messageTimestamp: 1796717947,
      message: {
        encReactionMessage: {
          encIv: iv,
          encPayload: payload,
          targetMessageKey: { id: ID, fromMe: false, remoteJid: GROUP, participant: LID },
        },
      },
    };
    const me = { id: '6280000000001:3@s.whatsapp.net', lid: '6280000000001:3@lid' };
    cleanMessage(envelope, me.id, me.lid);
    const events: any[] = [];
    const quiet = () => undefined;
    const logger: any = { debug: quiet, info: quiet, trace: quiet, warn: quiet, error: quiet };
    logger.child = () => logger;
    await processMessage(envelope, {
      shouldProcessHistoryMsg: false,
      ev: { emit: (name: string, data: any) => events.push([name, data]) },
      creds: { me },
      signalRepository: { lidMapping: { getPNForLID: async () => undefined, getLIDForPN: async () => undefined } },
      keyStore: {},
      logger,
      options: {},
      getMessage: async (target: any) => (target.id === ID ? stored : undefined),
    });
    const item = events.find(([name]) => name === 'messages.reaction')?.[1]?.[0];
    assert.ok(item, 'messages.reaction was not emitted');
    assert.equal(item.key.id, ID);
    assert.equal(item.reaction.key.id, 'ENC-REACTION');
    const reaction = plainWhatsappReaction(item.reaction.key, originalKey, item.reaction);
    assert.deepEqual(reaction, {
      key: { id: ID, remoteJid: GROUP, fromMe: false, participant: LID },
      text: '👍',
      senderTimestampMs: 1796717946973,
    });
  },
);
