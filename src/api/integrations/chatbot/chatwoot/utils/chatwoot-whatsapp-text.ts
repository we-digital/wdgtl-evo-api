import { stripWhatsappMentionMarkdown } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-channel-mentions';

/**
 * WhatsApp is expected to show the marks themselves when bold or strike touches
 * a letter or a digit ("**Total:**5"), so only the words are sent there.
 * `false` sends the marks, as before.
 */
const DROP_MARKS_INSIDE_WORDS = true;

/**
 * Chatwoot editor markdown -> WhatsApp text. One conversion for new sends and
 * native edits, so an edited message reads exactly like a freshly sent one.
 * Chatwoot already strips the editor's hard line breaks (`\` + newline) from
 * the webhook content (Messages::WebhookContentNormalizer).
 *
 * WhatsApp has its own rules, and text that can't follow them shows the marks
 * themselves to the customer:
 * - `*bold*`, `_italic_` and `~strike~` end with their line and don't work
 *   against a letter or a digit;
 * - there are no `[text](url)` links, only addresses;
 * - list lines (`- a`, `* a`, `3. a`) and line breaks are sent as they are.
 * The editor doesn't escape what people type, so a `*` may just be a star
 * ("5*6", "3* hotel"): when in doubt the text stays as typed.
 */
export function chatwootMarkdownToWhatsapp(content: string | null | undefined): string {
  const text = stripWhatsappMentionMarkdown(content).replace(/[\uFDD0\uFDD1]/g, '');
  if (!text) return text;

  // Code and addresses are opaque: nothing inside them is formatting. U+FDD0 and
  // U+FDD1 never stand for a character, so they are free to mark their places.
  const kept: string[] = [];
  const keep = (value: string) => `\uFDD0${kept.push(value) - 1}\uFDD0`;
  // The address of a `[text](url)` link: only `.,!?;:` may touch its end, WhatsApp
  // leaves them out of the link.
  const keepLink = (value: string) => `\uFDD1${kept.push(value) - 1}\uFDD1`;

  const prepared = text
    .replace(/```[\s\S]+?```/g, keep)
    .replace(INLINE_CODE, (match, code: string) => keep(code.includes('*') ? match : `\`\`\`${code}\`\`\``))
    .replace(LINK, (_match, label: string, url: string) => linkText(label, unescapeMarkdown(url), keepLink))
    .replace(BARE_URL, (match) => {
      const url = match.replace(/[*~_.,;:!?)\]'"»”]+$/, '');
      return keep(url) + match.slice(url.length);
    })
    // A heading is a bold line. A single `#` stays: people type "# 5" for a number.
    .replace(/^ {0,3}#{2,6}[ \t]+(\S[^\n]*?)(?:[ \t]+#+)?[ \t]*$/gm, (_match, title: string) =>
      title.includes('**') ? title : `**${title}**`,
    );

  return convertEmphasis(prepared)
    .replace(/(\uFDD1\d+\uFDD1)(?![.,!?;:]*(?:\s|$))/g, '$1 ')
    .replace(/[\uFDD0\uFDD1](\d+)[\uFDD0\uFDD1]/g, (_match, index) => kept[Number(index)]);
}

const INLINE_CODE = /(?<![`\p{L}\p{N}])`(?!\s)([^`\n]+?)(?<!\s)`(?![`\p{L}\p{N}])/gu;
const LINK =
  /(?<!!)\[((?:\\.|[^\]\\\n])*)\]\(<?(https?:(?:\\.|[^\s()\\<>\uFDD0\uFDD1]|\([^\s()]*\))+)>?(?:[ \t]+"[^"\n]*")?\)/gi;
const BARE_URL = /https?:\/\/[^\s<>\uFDD0\uFDD1]+/gi;

const unescapeMarkdown = (value: string) => value.replace(/\\([!-/:-@[-`{-~])/g, '$1');

/** `[text](url)` -> "text: url", or just the address when the text already is the address. */
function linkText(rawLabel: string, url: string, keep: (value: string) => string): string {
  const label = rawLabel.replace(/\\([[\]])/g, '$1').trim();
  const comparable = (value: string) =>
    unescapeMarkdown(value)
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .replace(/\/$/, '')
      .replace(/[\s*]/g, '')
      .toLowerCase();

  if (!label || comparable(label) === comparable(url)) return keep(url);
  return `${label}${label.endsWith(':') ? '' : ':'} ${keep(url)}`;
}

type DelimiterRun = {
  char: string;
  start: number;
  length: number;
  /** Characters still free: openers are used from the right end, closers from the left. */
  free: number;
  usedLeft: number;
  before: string;
  after: string;
  canOpen: boolean;
  canClose: boolean;
};

type Emphasis = {
  mark: string;
  openStart: number;
  innerStart: number;
  innerEnd: number;
  closeEnd: number;
};

const isWord = (char: string) => /[\p{L}\p{N}]/u.test(char);
const isDigit = (char: string) => /\p{N}/u.test(char);
const isSpace = (char: string) => !char || /\s/.test(char);

function convertEmphasis(text: string): string {
  const spans = findEmphasis(text).sort((a, b) => a.openStart - b.openStart);
  return spans.length ? renderEmphasis(text, spans, 0, text.length, '') : text;
}

/** Pairs `*`, `**` and `~~` the way markdown does, so nested marks keep their order. */
function findEmphasis(text: string): Emphasis[] {
  const spans: Emphasis[] = [];
  const openers: DelimiterRun[] = [];

  for (const match of text.matchAll(/\*+|~+/g)) {
    const run = delimiterRun(text, match[0], match.index);
    if (!run) continue;

    for (let i = openers.length - 1; run.canClose && run.free && i >= 0; ) {
      const opener = openers[i];
      const span = opener.char === run.char ? pairRuns(text, opener, run) : null;
      if (!span) {
        i -= 1;
        continue;
      }
      spans.push(span);
      openers.length = opener.free ? i + 1 : i;
      i = openers.length - 1;
    }
    if (run.canOpen && run.free) openers.push(run);
  }
  return spans;
}

function delimiterRun(text: string, run: string, start: number): DelimiterRun | null {
  const char = run[0];
  if (char === '*' ? run.length > 3 : run.length !== 2) return null;

  // Code points, so an emoji or a rare letter next to the mark is read whole.
  const before = [...text.slice(Math.max(0, start - 2), start)].pop() ?? '';
  const after = [...text.slice(start + run.length, start + run.length + 2)][0] ?? '';
  const canOpen = !isSpace(after);
  const canClose = !isSpace(before);
  if (!canOpen && !canClose) return null;
  return { char, start, length: run.length, free: run.length, usedLeft: 0, before, after, canOpen, canClose };
}

function pairRuns(text: string, opener: DelimiterRun, closer: DelimiterRun): Emphasis | null {
  // `*a**` and `**a*` are a star too many, not emphasis.
  if (opener.length !== closer.length && opener.length < 3 && closer.length < 3) return null;

  const size = Math.min(opener.free, closer.free, 2);
  const innerStart = opener.start + opener.free;
  const innerEnd = closer.start + closer.usedLeft;
  const insideWord = isWord(opener.before) || isWord(closer.after);

  const overLines = text.slice(innerStart, innerEnd).includes('\n');
  if (closer.char === '~' && overLines) return null;

  let mark = closer.char === '~' ? '~' : '*';
  if (size === 1) {
    if (insideWord || /[)\],.;:!?]/.test(opener.after)) return null;
    // Only bold may run over lines; a single star further down is most likely just a star.
    if (overLines && !(opener.length === 3 && closer.length === 3)) return null;
    mark = '_';
  } else if (insideWord) {
    const isMath =
      (isDigit(opener.before) && isDigit(opener.after)) || (isDigit(closer.before) && isDigit(closer.after));
    if (isMath) return null;
    if (DROP_MARKS_INSIDE_WORDS) mark = '';
  }

  opener.free -= size;
  closer.free -= size;
  closer.usedLeft += size;
  return { mark, openStart: innerStart - size, innerStart, innerEnd, closeEnd: innerEnd + size };
}

function renderEmphasis(text: string, spans: Emphasis[], start: number, end: number, active: string): string {
  let output = '';
  let position = start;
  for (const span of spans) {
    if (span.openStart < position || span.closeEnd > end) continue;
    const mark = active.includes(span.mark) ? '' : span.mark;
    const inner = renderEmphasis(text, spans, span.innerStart, span.innerEnd, active + mark);
    output += text.slice(position, span.openStart) + wrapLines(inner, mark);
    position = span.closeEnd;
  }
  return output + text.slice(position, end);
}

/** WhatsApp formatting ends with the line, so every line gets its own marks. */
function wrapLines(inner: string, mark: string): string {
  if (!mark) return inner;
  if (!inner.includes('\n')) return wrapWords(inner, mark);
  return inner.replace(
    /^([ \t]*(?:(?:[-*+]|\d+[.)]|>)[ \t]+)?)(\S(?:[^\n]*\S)?)/gm,
    (_match, lead: string, words: string) => lead + wrapWords(words, mark),
  );
}

/** Marks end before a closing link address: "*Open:* https://..." keeps it clickable. */
function wrapWords(words: string, mark: string): string {
  const [, text, link] = /^([\s\S]*?)(\s*\uFDD1\d+\uFDD1[.,!?;:]*)?$/.exec(words);
  return text ? `${mark}${text}${mark}${link ?? ''}` : words;
}
