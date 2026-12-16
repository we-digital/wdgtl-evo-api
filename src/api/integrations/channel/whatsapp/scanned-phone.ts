import { isLidUser, jidDecode } from 'baileys';

/**
 * Whose phone scanned the QR code (owner, 2026-12-17). A phone is refused only when both sides are numbers WhatsApp itself
 * gave us and they clearly differ. Everything less certain passes and is reported, so the right phone is never refused.
 *
 * - same: the saved phone
 * - wrong: another phone
 * - first: no phone was connected before, so there is nothing to compare with
 * - unverified: can't be told for sure
 */
export type ScannedPhone = 'same' | 'wrong' | 'first' | 'unverified';

type Scanned = { id?: string | null; lid?: string | null };
type Saved = { ownerJid?: string | null; number?: string | null };

/** Two spellings of one number (0812…, 62812…, the extra 9 of Brazil) share their last digits. */
const COMMON_TAIL = 8;

const user = (jid?: string | null) => jidDecode(jid ?? undefined)?.user.split('_')[0];

/** The digits of a phone JID in any spelling; undefined for a LID or anything that is not a phone number. */
function phoneOf(jid?: string | null): string | undefined {
  const decoded = jidDecode(jid ?? undefined);
  if (decoded ? !['s.whatsapp.net', 'c.us'].includes(decoded.server) : jid?.includes('@')) return undefined;
  const digits = (decoded ? user(jid) : jid)?.replace(/\D/g, '');
  return digits && digits.length >= COMMON_TAIL ? digits : undefined;
}

const alike = (a: string, b: string) => a.slice(-COMMON_TAIL) === b.slice(-COMMON_TAIL);

export function compareScannedPhone(scanned: Scanned, saved: Saved | null | undefined): ScannedPhone {
  if (!saved) return 'unverified'; // the saved number could not be read
  const now = phoneOf(scanned.id);
  if (!saved.ownerJid) {
    // Never connected. A number typed by hand is only a hint.
    const typed = phoneOf(saved.number);
    return !typed || (now && alike(now, typed)) ? 'first' : 'unverified';
  }
  if (isLidUser(saved.ownerJid)) {
    const lids = [scanned.lid, scanned.id].filter((jid) => isLidUser(jid ?? undefined)).map(user);
    return lids.includes(user(saved.ownerJid)) ? 'same' : 'unverified';
  }
  const before = phoneOf(saved.ownerJid);
  if (!now || !before) return 'unverified';
  if (now === before) return 'same';
  return alike(now, before) ? 'unverified' : 'wrong';
}
