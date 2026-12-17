/**
 * What WhatsApp answers while a number is not linked yet, as one short log line per step
 * (2026-12-17: a phone said "Couldn't link device" and nothing here showed why).
 * Names, types and error numbers only: never a code, a key, a phone number or content.
 */
const NAME = /^[a-z0-9_:-]{1,40}$/i;
const name = (value: unknown) => (typeof value === 'string' && NAME.test(value) ? value : undefined);
const REASON = /^\d{1,4}$/;
const reason = (value: unknown) => (REASON.test(String(value ?? '')) ? String(value) : undefined);

export type PairingStep = { tag: string; type?: string; children?: string; reason?: string };

/** The safe part of a stanza, or null when it says nothing about linking (keep-alive, presence). */
export function pairingStep(frame: any): PairingStep | null {
  const tag = name(frame?.tag);
  if (!tag || tag === 'presence' || tag === 'chatstate') return null;
  const content: any[] = Array.isArray(frame.content) ? frame.content : [];
  const tags = content.map((child) => name(child?.tag)).filter(Boolean) as string[];
  const deeper = content
    .flatMap((child) => (Array.isArray(child?.content) ? child.content : []))
    .map((child) => name(child?.tag))
    .filter(Boolean) as string[];
  if (tag === 'iq' && !tags.length) return null;
  const children = [...new Set([...tags, ...deeper])].slice(0, 12).join(',');
  const why =
    reason(frame.attrs?.reason) ??
    reason(frame.attrs?.code) ??
    content.map((child) => reason(child?.attrs?.code)).find(Boolean);
  return {
    tag,
    ...(name(frame.attrs?.type) ? { type: frame.attrs.type } : {}),
    ...(children ? { children } : {}),
    ...(why ? { reason: why } : {}),
  };
}

/** Logs the steps of one socket. A linked number logs nothing, except that WhatsApp refuses its login. */
export class PairingLog {
  private codes = 0;
  private readonly startedAt: number;

  constructor(
    private readonly linked: boolean,
    private readonly emit: (line: string) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  private line(data: object) {
    this.emit(JSON.stringify({ event: 'whatsapp_pairing', ms: this.now() - this.startedAt, ...data }));
  }

  inbound(frame: any) {
    try {
      if (this.linked && frame?.tag !== 'failure') return;
      const step = pairingStep(frame);
      if (step) this.line({ step: 'received', ...step });
    } catch {
      // the log never breaks the socket
    }
  }

  update(update: { qr?: string; isNewLogin?: boolean; connection?: string; lastDisconnect?: { error?: any } }) {
    try {
      if (this.linked) return;
      if (update.qr) this.line({ step: 'code shown', number: ++this.codes });
      if (update.isNewLogin) this.line({ step: 'linked' });
      if (update.connection === 'close') {
        const error = update.lastDisconnect?.error;
        const text = String(error?.message ?? '').replace(/[^\w .:'()-]|\d{5,}/g, '');
        this.line({ step: 'closed', reason: reason(error?.output?.statusCode), text: text.slice(0, 80) });
      }
    } catch {
      // the log never breaks the socket
    }
  }
}
