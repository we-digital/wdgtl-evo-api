// WhatsApp message kinds that are not plain text or a file, as readable text for
// Chatwoot (owner decision 2026-12-17: every message is visible there).
type Value = Record<string, any>;

// Written by a company's system, not by a person: in the chat, but not unread.
const COMPANY_KINDS = [
  'templateMessage',
  'buttonsMessage',
  'interactiveMessage',
  'listMessage',
  'highlyStructuredMessage',
];
const CLIENT_KINDS = [
  'groupInviteMessage',
  'pollCreationMessage',
  'pollCreationMessageV2',
  'pollCreationMessageV3',
  'pollCreationMessageV5',
  'productMessage',
  'orderMessage',
  'lottieStickerMessage',
  'eventMessage',
  'buttonsResponseMessage',
  'templateButtonReplyMessage',
  'interactiveResponseMessage',
  'listResponseMessage',
];
// Another message inside, usually a text (a mention of the whole group, a message to a bot, a comment).
const WRAPPED_KINDS = [
  'pollCreationMessageV4',
  'groupMentionedMessage',
  'botInvokeMessage',
  'botForwardedMessage',
  'commentMessage',
  'questionMessage',
  'questionReplyMessage',
];
// Written by a person, without a text we can show. Named one by one: an unnamed kind may be a technical message,
// and then staff would get a line for nothing.
const NAMELESS_KINDS = [
  'sendPaymentMessage',
  'requestPaymentMessage',
  'declinePaymentRequestMessage',
  'cancelPaymentRequestMessage',
  'paymentInviteMessage',
  'invoiceMessage',
  'scheduledCallCreationMessage',
  'stickerPackMessage',
  'pollResultSnapshotMessage',
  'pollResultSnapshotMessageV3',
  'newsletterAdminInviteMessage',
  'newsletterFollowerInviteMessageV2',
  'richResponseMessage',
  'questionResponseMessage',
];
// WhatsApp sends this instead of a message it shows only on the phone (owner decision 2026-12-17: one line for it).
export const ONLY_ON_PHONE = 'Message only visible on the phone. Open it on the phone.';
export const CANNOT_SHOW = "Message of a kind Chatwoot can't show. Open it on the phone.";

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const lines = (...parts: unknown[]): string | undefined => parts.map(text).filter(Boolean).join('\n') || undefined;
const titled = (title: string, ...parts: unknown[]) => lines(`*${title}*`, ...parts);
const list = (value: unknown): Value[] =>
  Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : [];

// A number of WhatsApp: plain or as a Long. NaN when there is none.
const number = (value: any): number =>
  value && typeof value === 'object'
    ? (value.high || 0) * 4294967296 + ((value.low || 0) >>> 0)
    : Number(value ?? undefined);

// Staff and clients are on Bali.
const baliTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Makassar',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
function time(seconds: any): string {
  const at = new Date(number(seconds) * 1000);
  return at.getTime() > 0 ? `${baliTime.format(at)} (Bali time)` : '';
}

// WhatsApp sends prices multiplied by 1000.
function price(value: any, currency: unknown): string {
  const amount = number(value);
  if (!(amount > 0)) return '';
  return `${(amount / 1000).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${text(currency)}`.trim();
}

const button = (label: unknown, target?: unknown) =>
  text(label) ? `[${text(label)}]${text(target) ? ` ${text(target)}` : ''}` : '';

function flowButtons(flow: Value | undefined): string[] {
  return list(flow?.buttons).map((item) => {
    try {
      const params = JSON.parse(item.buttonParamsJson);
      return button(params?.display_text, params?.url ?? params?.phone_number);
    } catch {
      return '';
    }
  });
}

function interactive(value: Value): string | undefined {
  return lines(
    value.header?.title,
    value.header?.subtitle,
    value.body?.text,
    value.footer?.text,
    ...flowButtons(value.nativeFlowMessage),
    ...list(value.carouselMessage?.cards).map((card) => interactive(card)),
  );
}

function template(value: Value): string | undefined {
  const filled = value.hydratedTemplate ?? value.hydratedFourRowTemplate;
  if (!filled) return value.interactiveMessageTemplate ? interactive(value.interactiveMessageTemplate) : undefined;
  return lines(
    filled.hydratedTitleText,
    filled.hydratedContentText,
    filled.hydratedFooterText,
    ...list(filled.hydratedButtons).map(({ quickReplyButton, urlButton, callButton }) =>
      button((quickReplyButton ?? urlButton ?? callButton)?.displayText, urlButton?.url ?? callButton?.phoneNumber),
    ),
  );
}

const poll = (value: Value) =>
  titled(
    'Poll',
    value.name,
    ...list(value.options).map((option) => (text(option.optionName) ? `- ${text(option.optionName)}` : '')),
  );

function wrapped(value: Value): string {
  const inner = value.message;
  return lines(inner?.conversation ?? inner?.extendedTextMessage?.text) ?? messageKindText(inner) ?? CANNOT_SHOW;
}

const render: Record<string, (value: Value) => string | undefined> = {
  templateMessage: (value) => template(value) ?? 'Company message without text',
  interactiveMessage: (value) => interactive(value) ?? 'Company message without text',
  buttonsMessage: (value) =>
    lines(
      value.text,
      value.contentText,
      value.footerText,
      ...list(value.buttons).map((item) => button(item.buttonText?.displayText)),
    ) ?? 'Company message without text',
  // The code of an invitation sent as a message works only inside WhatsApp: it is not a chat.whatsapp.com link.
  groupInviteMessage: (value) => titled('Invitation to a WhatsApp group', value.groupName, value.caption),
  pollCreationMessage: poll,
  pollCreationMessageV2: poll,
  pollCreationMessageV3: poll,
  pollCreationMessageV5: poll,
  productMessage: (value) =>
    titled(
      'Product',
      value.product?.title,
      price(value.product?.priceAmount1000, value.product?.currencyCode),
      value.product?.description,
      value.product?.url,
      value.body,
      value.footer,
    ),
  orderMessage: (value) =>
    titled(
      'Order',
      value.orderTitle,
      Number(value.itemCount) > 0 ? `Items: ${Number(value.itemCount)}` : '',
      price(value.totalAmount1000, value.totalCurrencyCode),
      value.message,
    ),
  lottieStickerMessage: () => 'Animated sticker',
  eventMessage: (value) =>
    titled(
      value.isCanceled === true ? 'Cancelled event' : 'Event',
      value.name,
      time(value.startTime),
      value.location?.name,
      value.location?.address,
      value.description,
      value.joinLink,
    ),
  listMessage: (value) =>
    lines(
      value.title,
      value.description,
      ...list(value.sections).flatMap((section) => [
        section.title,
        ...list(section.rows).map((row) => (text(row.title) ? `- ${text(row.title)}` : '')),
      ]),
      value.footerText,
    ) ?? 'Company message without text',
  highlyStructuredMessage: (value) =>
    (value.hydratedHsm ? template(value.hydratedHsm) : undefined) ?? 'Company message without text',
  buttonsResponseMessage: (value) => lines(value.selectedDisplayText) ?? CANNOT_SHOW,
  templateButtonReplyMessage: (value) => lines(value.selectedDisplayText) ?? CANNOT_SHOW,
  interactiveResponseMessage: (value) => lines(value.body?.text) ?? CANNOT_SHOW,
  listResponseMessage: (value) => lines(value.title, value.description) ?? CANNOT_SHOW,
  placeholderMessage: () => ONLY_ON_PHONE,
  ...Object.fromEntries(WRAPPED_KINDS.map((kind) => [kind, wrapped])),
  ...Object.fromEntries(NAMELESS_KINDS.map((kind) => [kind, () => CANNOT_SHOW])),
};

/** Every kind that has a text here. */
export const MESSAGE_KINDS: ReadonlySet<string> = new Set([
  ...COMPANY_KINDS,
  ...CLIENT_KINDS,
  ...WRAPPED_KINDS,
  ...NAMELESS_KINDS,
  'placeholderMessage',
]);

// Disappearing-message chats wrap the message once more.
const unwrap = (message: any) => message?.ephemeralMessage?.message ?? message;

function kindOf(wrapped: any): string | undefined {
  const message = unwrap(wrapped);
  if (!message || typeof message !== 'object') return undefined;
  return [...MESSAGE_KINDS].find((kind) => message[kind] && typeof message[kind] === 'object');
}

/** A message WhatsApp shows only on the phone. */
export const isPhoneOnly = (body: any): boolean => kindOf(body?.message) === 'placeholderMessage';

/** What replaces the line above when the message itself comes after all; a file can't be added to it. */
export function phoneOnlyReplacement(message: any): string | undefined {
  const real = unwrap(message);
  const content = lines(real?.conversation ?? real?.extendedTextMessage?.text) ?? messageKindText(real);
  if (content) return chatwootMarkdown(content);
  const caption = lines((real?.imageMessage ?? real?.videoMessage ?? real?.documentMessage)?.caption);
  return caption && chatwootMarkdown(`${caption}\n${ONLY_ON_PHONE}`);
}

/** Readable text of such a message; undefined for every other kind. */
export function messageKindText(message: any): string | undefined {
  const kind = kindOf(message);
  return kind ? render[kind](unwrap(message)[kind]) : undefined;
}

/**
 * Marks for Chatwoot (Messages::ProviderNotice): nothing automatic may answer
 * these kinds, and a company's message makes no chat unread.
 */
export function messageKindMarks(message: any): { no_auto_reply?: true; quiet?: true } {
  const kind = kindOf(message);
  if (!kind) return {};
  if (WRAPPED_KINDS.includes(kind)) return { no_auto_reply: true, ...messageKindMarks(unwrap(message)[kind].message) };
  return { no_auto_reply: true, ...(COMPANY_KINDS.includes(kind) ? { quiet: true as const } : {}) };
}

// Owner decision 2026-12-17: such a message that arrives late (EVO restarted, number offline) is shown too, but an
// import of old history brings no old ones. So it must have reached EVO within a day after it was sent.
export const LATE_KIND_MAX_MS = 24 * 3_600_000;
export const kindArrivedSoon = (sentSeconds: unknown, arrivedMs: number) =>
  Number.isFinite(arrivedMs) && arrivedMs - Number(sentSeconds) * 1000 <= LATE_KIND_MAX_MS;

/** When EVO stored a message: its id is a cuid, which starts with the time. NaN for any other id. */
export const storedAt = (id: unknown) =>
  typeof id === 'string' && /^c[0-9a-z]{8}/.test(id) ? parseInt(id.slice(1, 9), 36) : NaN;

/** The message as plain text for the history importer, written as the live lane writes it; others stay as they are. */
export function messageKindAsText<T extends { messageType?: any; message?: any }>(message: T): T {
  const content = messageKindText(message.message);
  if (content === undefined) return message;
  return { ...message, messageType: 'conversation', message: { conversation: chatwootMarkdown(content) } };
}

/** WhatsApp's *bold*, _italic_ and ~strike~ in Chatwoot's markdown. */
export const chatwootMarkdown = (value: string) =>
  value
    .replace(/\*((?!\s)([^\n*]+?)(?<!\s))\*/g, '**$1**')
    .replace(/_((?!\s)([^\n_]+?)(?<!\s))_/g, '*$1*')
    .replace(/~((?!\s)([^\n~]+?)(?<!\s))~/g, '~~$1~~');
