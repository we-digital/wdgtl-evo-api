import { createDecipheriv, hkdfSync } from 'node:crypto';

import * as baileys from 'baileys';
import { proto } from 'baileys';

// WhatsApp clients now send many edits as a secretEncryptedMessage (secretEncType
// MESSAGE_EDIT) instead of a plaintext protocolMessage. Baileys does not open them,
// so EVO must: AES-256-GCM with a key derived (HKDF-SHA256, empty salt) from the
// original's messageSecret and info = targetId + originalSender + editor + "Message Edit"
// (whatsmeow msgsecret.go). The GCM tag authenticates the result, so trying each
// explicit PN/LID spelling of the same author cannot accept a forged or wrong edit.
export const WHATSAPP_SECRET_EDIT_TYPE = 2;
// Reactions use the same derivation with use case "Enc Reaction" (encReactionMessage).
const PROTOCOL_MESSAGE_EDIT = 14;

type Key = {
  id?: string;
  remoteJid?: string;
  remoteJidAlt?: string;
  fromMe?: boolean;
  participant?: string;
  participantAlt?: string;
};

export type DecryptedWhatsappSecretEdit = {
  // The original's identity in this receiver's view, as applyNativeWhatsappEdit expects.
  key: { id: string; remoteJid: string; fromMe: boolean; participant?: string };
  message: Record<string, any>;
  timestamp: number;
};

export function encryptedWhatsappEdit(message: unknown): Record<string, any> | null {
  const encrypted = (message as any)?.secretEncryptedMessage;
  return encrypted && Number(encrypted.secretEncType) === WHATSAPP_SECRET_EDIT_TYPE ? encrypted : null;
}

// Baileys >= upstream v7.1.0 (we-digital fork 7.0.0-rc14-wdgtl.6) opens message-secret
// add-ons itself (Utils/message-addon.ts) and emits edits on messages.update as
// editedMessage, which applyNativeWhatsappEdit already handles. Then EVO must not open
// the same envelope a second time.
export const BAILEYS_OPENS_MESSAGE_ADDONS = typeof (baileys as any).decryptMessageAddon === 'function';

/** An encrypted edit EVO must open itself on the live path (older Baileys only). */
export function liveEncryptedWhatsappEdit(
  message: unknown,
  baileysOpensAddons = BAILEYS_OPENS_MESSAGE_ADDONS,
): Record<string, any> | null {
  return baileysOpensAddons ? null : encryptedWhatsappEdit(message);
}

export function secretEditBytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'base64');
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  const saved = value as { type?: unknown; data?: unknown };
  if (saved?.type === 'Buffer' && Array.isArray(saved.data)) return Buffer.from(saved.data as number[]);
  // A Uint8Array serialized to JSON becomes {"0":..,"1":..}.
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length && entries.every(([k, v], i) => k === String(i) && Number.isInteger(v)))
      return Buffer.from(entries.map(([, v]) => v as number));
  }
  throw new Error('Encrypted edit bytes are unavailable');
}

function userJid(jid: unknown): string | null {
  if (typeof jid !== 'string' || !/^\d+(?::\d+)?@(s\.whatsapp\.net|lid)$/.test(jid)) return null;
  return jid.replace(/:\d+@/, '@');
}

function jids(...values: unknown[]): string[] {
  return [...new Set(values.map(userJid).filter((jid): jid is string => !!jid))];
}

/** Every explicit spelling (PN, LID) this receiver stored for the author of `key`. */
function authorJids(key: Key, group: boolean, ownJids: string[]): string[] {
  if (key.fromMe) return jids(...ownJids, key.participant, key.participantAlt);
  return group ? jids(key.participant, key.participantAlt) : jids(key.remoteJid, key.remoteJidAlt);
}

/**
 * Open a message-secret add-on: HKDF-SHA256 (empty salt = 32 zero bytes) over
 * `targetId + originalSender + addonSender + useCase`, then AES-256-GCM, as upstream
 * Baileys `nodeMessageSecretCrypto.decryptAddon` (no AAD for edits and reactions).
 * Every explicit spelling pair is tried; the GCM tag accepts only the right one.
 */
function openSecretAddon(
  secret: Buffer,
  iv: Buffer,
  payload: Buffer,
  targetId: string,
  origins: string[],
  senders: string[],
  useCase: 'Message Edit' | 'Enc Reaction',
): Buffer | undefined {
  for (const origin of origins) {
    for (const sender of senders) {
      const info = Buffer.from(`${targetId}${origin}${sender}${useCase}`);
      const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), info, 32));
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(payload.subarray(-16));
        return Buffer.concat([decipher.update(payload.subarray(0, -16)), decipher.final()]);
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

export function decryptWhatsappSecretEdit(input: {
  envelopeKey: Key;
  encrypted: Record<string, any>;
  envelopeTimestamp?: number;
  original: { key: Key; message: Record<string, any> | null };
  ownJids?: string[];
}): DecryptedWhatsappSecretEdit {
  const { envelopeKey, encrypted, original } = input;
  const target = encrypted?.targetMessageKey as Key | undefined;
  const originalKey = original.key || {};
  if (
    Number(encrypted?.secretEncType) !== WHATSAPP_SECRET_EDIT_TYPE ||
    !target?.id ||
    target.id !== originalKey.id ||
    typeof envelopeKey?.fromMe !== 'boolean' ||
    envelopeKey.fromMe !== originalKey.fromMe ||
    typeof envelopeKey.remoteJid !== 'string' ||
    ![originalKey.remoteJid, originalKey.remoteJidAlt].includes(envelopeKey.remoteJid)
  )
    throw new Error('Encrypted edit target identity differs');
  const group = envelopeKey.remoteJid.endsWith('@g.us');
  const ownJids = input.ownJids || [];
  const authors = authorJids(originalKey, group, ownJids);
  const editors = authorJids(envelopeKey, group, ownJids);
  // Only the original author can edit; the two keys must share an explicit PN/LID spelling.
  if (!authors.some((jid) => editors.includes(jid))) throw new Error('Encrypted edit author differs');
  const candidates = [...new Set([...authors, ...editors])];

  const secret = secretEditBytes(original.message?.messageContextInfo?.messageSecret);
  const iv = secretEditBytes(encrypted.encIv);
  const payload = secretEditBytes(encrypted.encPayload);
  if (secret.length !== 32 || iv.length !== 12 || payload.length < 16)
    throw new Error('Encrypted edit secret or payload is unavailable');

  const plaintext = openSecretAddon(secret, iv, payload, target.id, candidates, candidates, 'Message Edit');
  if (!plaintext) throw new Error('Encrypted edit authentication failed');

  const inner = proto.Message.toObject(proto.Message.decode(plaintext), {
    bytes: String,
    longs: Number,
    enums: Number,
  }) as Record<string, any>;
  const protocol = inner.protocolMessage;
  if (
    protocol?.type !== PROTOCOL_MESSAGE_EDIT ||
    protocol.key?.id !== target.id ||
    !protocol.editedMessage ||
    typeof protocol.editedMessage !== 'object'
  )
    throw new Error('Encrypted edit inner message is not an edit of the target');
  const stamp = Number(protocol.timestampMs);
  const timestamp =
    Number.isSafeInteger(stamp) && stamp > 0 ? Math.floor(stamp / 1000) : Number(input.envelopeTimestamp);
  return {
    key: {
      id: target.id,
      remoteJid: envelopeKey.remoteJid,
      fromMe: envelopeKey.fromMe,
      // Our own edit: the original (often sent from Chatwoot) may carry no participant.
      ...(envelopeKey.participant && !envelopeKey.fromMe ? { participant: envelopeKey.participant } : {}),
    },
    message: protocol.editedMessage,
    timestamp,
  };
}

export function encryptedWhatsappReaction(message: unknown): Record<string, any> | null {
  const encrypted = (message as any)?.encReactionMessage;
  return encrypted && typeof encrypted === 'object' ? encrypted : null;
}

/** An encrypted reaction EVO must open itself on the live path (older Baileys only). */
export function liveEncryptedWhatsappReaction(
  message: unknown,
  baileysOpensAddons = BAILEYS_OPENS_MESSAGE_ADDONS,
): Record<string, any> | null {
  return baileysOpensAddons ? null : encryptedWhatsappReaction(message);
}

export type OpenedWhatsappReaction = {
  key: { id: string; remoteJid: string; fromMe: boolean; participant?: string };
  text: string;
  senderTimestampMs?: number;
};

/**
 * The plain reactionMessage an encReactionMessage stands for, keyed to the stored
 * original in this receiver's view, so it takes the plain reaction path.
 */
export function plainWhatsappReaction(
  envelopeKey: Key,
  original: Key,
  reaction: { text?: unknown; senderTimestampMs?: unknown },
) {
  if (typeof reaction?.text !== 'string') throw new Error('Encrypted reaction text is unavailable');
  const stamp = Number(reaction.senderTimestampMs);
  const opened: OpenedWhatsappReaction = {
    key: {
      id: original.id!,
      remoteJid: envelopeKey.remoteJid!,
      fromMe: !!original.fromMe,
      ...(original.participant && !original.fromMe ? { participant: original.participant } : {}),
    },
    text: reaction.text,
    ...(Number.isSafeInteger(stamp) && stamp > 0 ? { senderTimestampMs: stamp } : {}),
  };
  return opened;
}

export function decryptWhatsappSecretReaction(input: {
  envelopeKey: Key;
  encrypted: Record<string, any>;
  original: { key: Key; message: Record<string, any> | null };
  ownJids?: string[];
}): OpenedWhatsappReaction {
  const { envelopeKey, encrypted, original } = input;
  const target = encrypted?.targetMessageKey as Key | undefined;
  const originalKey = original.key || {};
  if (
    !target?.id ||
    target.id !== originalKey.id ||
    typeof envelopeKey?.fromMe !== 'boolean' ||
    typeof envelopeKey.remoteJid !== 'string' ||
    ![originalKey.remoteJid, originalKey.remoteJidAlt].includes(envelopeKey.remoteJid)
  )
    throw new Error('Encrypted reaction target identity differs');
  const group = envelopeKey.remoteJid.endsWith('@g.us');
  const ownJids = input.ownJids || [];
  const authors = authorJids(originalKey, group, ownJids);
  const reactors = authorJids(envelopeKey, group, ownJids);
  if (!authors.length || !reactors.length) throw new Error('Encrypted reaction sender is unavailable');
  const secret = secretEditBytes(original.message?.messageContextInfo?.messageSecret);
  const iv = secretEditBytes(encrypted.encIv);
  const payload = secretEditBytes(encrypted.encPayload);
  if (secret.length !== 32 || iv.length !== 12 || payload.length < 16)
    throw new Error('Encrypted reaction secret or payload is unavailable');
  const plaintext = openSecretAddon(secret, iv, payload, target.id, authors, reactors, 'Enc Reaction');
  if (!plaintext) throw new Error('Encrypted reaction authentication failed');
  const reaction = proto.Message.ReactionMessage.toObject(proto.Message.ReactionMessage.decode(plaintext), {
    longs: Number,
  }) as Record<string, any>;
  if (reaction.key?.id && reaction.key.id !== target.id) throw new Error('Encrypted reaction inner target differs');
  return plainWhatsappReaction(envelopeKey, originalKey, reaction);
}
