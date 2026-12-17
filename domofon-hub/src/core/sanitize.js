// Cleaning short free-text labels that travel into action sources, log lines and config metadata
// (DESIGN.md §13.2.8 X-Domofon-Actor, §13.2.4 `source`).

// control characters, Unicode format characters (bidi overrides and isolates, zero-width
// characters, U+FEFF…) and the line/paragraph separators
const UNSAFE_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/**
 * Returns the label with control/bidi/format characters removed, whitespace collapsed and at most
 * `max` code points, or null when nothing is left (or the input is not a string).
 * A header value that carried UTF-8 bytes (Node exposes them as latin1 characters) is decoded first.
 */
export function sanitizeLabel(value, max = 64) {
  if (typeof value !== 'string') return null;
  let s = value;
  if (/[\u0080-\u00ff]/.test(s) && !/[^\u0000-\u00ff]/.test(s)) {
    const utf8 = Buffer.from(s, 'latin1').toString('utf8');
    if (!utf8.includes('\ufffd')) s = utf8;
  }
  s = s.replace(/[\t\n\r\v\f\u0085\u2028\u2029]+/g, ' ').replace(UNSAFE_RE, '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const cps = [...s];
  if (cps.length > max) s = cps.slice(0, max).join('').trim();
  return s || null;
}
