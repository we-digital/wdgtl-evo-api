import { WAMessage } from 'baileys';

const isLid = (jid: string) => jid.endsWith('@lid');
const isPerson = (jid: string) => isLid(jid) || jid.endsWith('@s.whatsapp.net');

/**
 * A client has two addresses, the phone number and the LID. A reply goes to one of
 * them while the quoted row can be stored under the other. Baileys compares the two
 * texts, takes them for two chats and marks the quote as coming from another chat
 * (contextInfo.remoteJid). When both addresses belong to the same client, the quote
 * gets the address of the reply. A quote from a group or from another client keeps
 * its mark. The author of the quote stays as it was.
 */
export async function quoteInReplyChat<Quoted extends Pick<WAMessage, 'key' | 'participant'> | undefined>(
  quoted: Quoted,
  replyTo: string,
  phoneJidForLid: (lid: string) => Promise<string | null>,
): Promise<Quoted> {
  const stored = quoted?.key?.remoteJid;
  if (!stored || stored === replyTo || !isPerson(stored) || !isPerson(replyTo)) return quoted;
  let same = (quoted.key as { remoteJidAlt?: string }).remoteJidAlt === replyTo;
  if (!same && isLid(stored) !== isLid(replyTo)) {
    const [lid, phone] = isLid(stored) ? [stored, replyTo] : [replyTo, stored];
    same = (await phoneJidForLid(lid).catch((): null => null)) === phone;
  }
  if (!same) return quoted;
  const author = quoted.key.fromMe ? quoted.participant : quoted.participant || quoted.key.participant || stored;
  return { ...quoted, participant: author, key: { ...quoted.key, remoteJid: replyTo } };
}
