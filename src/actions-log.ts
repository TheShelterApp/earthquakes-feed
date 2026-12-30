/**
 * What a run prints. The GitHub Actions runner reads every line of a step's output for workflow commands: `::name::` at
 * the start of a line (after white space) and `##[name]` anywhere in it. Text this repository did not write (a source's
 * error, an event id, a place name, a stored `lastError`) is therefore printed, and written into the `*-blocked.txt`
 * markers a workflow step prints, as one bounded line that holds neither form:
 *
 *   logSafe / errorLine   the text itself, to store or to put into a line
 *   logLine               a plain log line
 *   markerText            a marker file
 *   annotate              an annotation (`::error::`, `::warning::`, `::notice::`), for console.log / warn / error
 *   crashText             an error that ends the run, with its stack
 *
 * An annotation is printed as it is: through logLine it would be plain text.
 *
 * tests/actions-log.test.ts keeps every hand-written `::level::` line out of the other files. scripts/ has a copy of the
 * annotation (reconcile.mjs annotation: the scripts there import nothing from src); the same test holds the two equal for a text of
 * one line (a longer one becomes one line here, and `%0A` there).
 */
import { inspect } from 'node:util';
import { clip } from './scan.js';

/** The length of a stored or quoted text. */
export const LOG_TEXT_CHARS = 500;
/** The length of a whole log line or annotation: a run's summary fits, a list that has grown is cut. */
export const LOG_LINE_CHARS = 8_000;
/** The length of a line of a `*-blocked.txt` marker, which the health check reads in full. */
export const MARKER_LINE_CHARS = 2_000;
/** The lines crashText prints. */
const CRASH_LINES = 100;

/** Splits nothing visible: it only keeps the runner from reading the characters around it as a command. */
const ZWSP = '\u200b';
const SPACES = /[\s\p{Cc}]+/gu;
const BREAK = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** `text` as one line of at most `max` characters that holds no workflow command. A run of white space with a line break
 *  or another control character in it becomes one space, and nothing at either end; plain spaces stay (indentation). */
export function logSafe(text: unknown, max = LOG_TEXT_CHARS): string {
  const s = String(text);
  const line = s.replace(SPACES, (run, at: number) => (!BREAK.test(run) ? run : at === 0 || at + run.length === s.length ? '' : ' '));
  return clip(line.replace(/##\[/g, `##${ZWSP}[`).replace(/^(\s*):(?=:)/, `$1:${ZWSP}`), max);
}

/** An error's message through logSafe. */
export const errorLine = (err: unknown, max = LOG_TEXT_CHARS): string => logSafe(err instanceof Error ? err.message : err, max);

/** Print `text` as one plain line. */
export const logLine = (text: string): void => console.log(logSafe(text, LOG_LINE_CHARS));

/** The text of a `*-blocked.txt` marker: one line per block, whatever its text holds. */
export const markerText = (blocks: readonly string[]): string => blocks.map((b) => `${logSafe(b, MARKER_LINE_CHARS)}\n`).join('');

/** The line of an annotation, with the runner's escaping; no title when `title` is not given. */
export function annotate(level: 'error' | 'warning' | 'notice', message: string, title?: string): string {
  const esc = (s: string): string => logSafe(s, LOG_LINE_CHARS).replace(/%/g, '%25');
  const prop = title === undefined ? '' : ` title=${esc(title).replace(/:/g, '%3A').replace(/,/g, '%2C')}`;
  return `::${level}${prop}::${esc(message)}`;
}

/** `label` and an error as console.error prints them (message, stack, cause), each line through logSafe. */
export const crashText = (label: string, err: unknown): string =>
  `${label} ${inspect(err)}`.split(/\r\n|[\n\r]/, CRASH_LINES).map((l) => logSafe(l, LOG_LINE_CHARS)).join('\n');
