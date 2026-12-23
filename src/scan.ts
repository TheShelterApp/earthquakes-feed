/**
 * Reading markup a source answers (RSS, HTML pages) in time that grows with the length of the text: every search here
 * goes forward from where the last one ended. What one answer may hold is bounded by the caller: rows, and the length
 * of one row or field.
 */

import { AnswerTooLargeError } from './fetch-body.js';

export interface BlockLimits {
  /** The most blocks a text may hold: one more throws AnswerTooLargeError. */
  maxItems: number;
  /** The most one block may hold between its opener and its closer. A longer one is left out. */
  maxChars: number;
  /** Told of every block left out, for the caller to count. */
  onSkip?: () => void;
}

/** What stands between each `open` and the first `close` after it, in order. An `open` with no `close` after it ends the
 *  text. */
export function* blocks(s: string, open: string, close: string, { maxItems, maxChars, onSkip }: BlockLimits): Generator<string> {
  let from = 0;
  for (let n = 1; ; n++) {
    const at = s.indexOf(open, from);
    if (at < 0) return;
    const start = at + open.length;
    const end = s.indexOf(close, start);
    if (end < 0) return;
    if (n > maxItems) throw new AnswerTooLargeError(`answer over ${maxItems} items`);
    if (end - start > maxChars) onSkip?.();
    else yield s.slice(start, end);
    from = end + close.length;
  }
}

/** What stands between the first `open` and the first `close` after it, or null. */
export function between(s: string, open: string, close: string): string | null {
  const at = s.indexOf(open);
  if (at < 0) return null;
  const start = at + open.length;
  const end = s.indexOf(close, start);
  return end < 0 ? null : s.slice(start, end);
}

/** What each `<name …>` element of an HTML page holds, from the end of its opening tag to the first `</name>` after it,
 *  in order. An opening tag with no end ends the text. */
export function* tagBlocks(html: string, name: string, { maxItems, maxChars, onSkip, ignoreCase }: BlockLimits & { ignoreCase?: boolean }): Generator<string> {
  const open = new RegExp(`<${name}`, ignoreCase ? 'gi' : 'g');
  const close = new RegExp(`</${name}>`, ignoreCase ? 'gi' : 'g');
  let from = 0;
  for (let n = 1; ; n++) {
    open.lastIndex = from;
    if (!open.exec(html)) return;
    const openEnd = html.indexOf('>', open.lastIndex);
    if (openEnd < 0) return;
    close.lastIndex = openEnd + 1;
    const end = close.exec(html);
    if (!end) return;
    if (n > maxItems) throw new AnswerTooLargeError(`answer over ${maxItems} <${name}> elements`);
    if (end.index - openEnd - 1 > maxChars) onSkip?.();
    else yield html.slice(openEnd + 1, end.index);
    from = close.lastIndex;
  }
}

/** The text inside the first `<name …>` element of an HTML page, the tag in any case; later ones are not read. Throws
 *  when the page has no whole such element, or when it holds more than `maxChars`. */
export function firstBlock(html: string, name: string, { maxChars }: { maxChars: number }): string {
  // The page is searched as it is: a lower-cased copy can differ in length from it.
  const find = (tag: string, from: number): RegExpExecArray | null => {
    const re = new RegExp(tag, 'gi');
    re.lastIndex = from;
    return re.exec(html);
  };
  const open = find(`<${name}`, 0);
  const openEnd = open ? html.indexOf('>', open.index + open[0].length) : -1;
  const close = openEnd < 0 ? null : find(`</${name}>`, openEnd + 1);
  if (!close) throw new Error(`no <${name}> block in the answer`);
  if (close.index - openEnd - 1 > maxChars) throw new AnswerTooLargeError(`<${name}> block over ${maxChars} characters`);
  return html.slice(openEnd + 1, close.index);
}

/** `s` with every tag, a `<` up to the next `>` with something between them, replaced by `replacement`. */
export function stripTags(s: string, replacement = ''): string {
  let out = '';
  let copied = 0;
  let from = 0;
  for (;;) {
    const at = s.indexOf('<', from);
    if (at < 0) break;
    const end = s.indexOf('>', at + 1);
    if (end < 0) break;
    from = end + 1;
    if (end === at + 1) continue; // "<>" is text
    out += s.slice(copied, at) + replacement;
    copied = from;
  }
  return out + s.slice(copied);
}

/** At most the first `max` characters of `s`, never half of a surrogate pair. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const last = s.charCodeAt(max - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
