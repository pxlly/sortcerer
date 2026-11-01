import { Encodings } from '@pdf-lib/standard-fonts';

/**
 * Text helpers for pdf-lib's StandardFonts (Helvetica, Times, Courier).
 *
 * Those fonts use the WinAnsi (cp1252) encoding and throw
 * `WinAnsi cannot encode "ō" (0x014d)` from drawText / widthOfTextAtSize when
 * given any character outside it. Everything drawn with a StandardFont must
 * pass through `toWinAnsiSafe` first. This is for PDF rendering only; never use
 * it to rewrite what is stored or shown in the UI.
 */

const WIN_ANSI = Encodings.WinAnsi;

const canEncode = (codePoint: number): boolean => WIN_ANSI.canEncodeUnicodeCodePoint(codePoint);

/**
 * Explicit replacements, applied before the encodability check so typographic
 * punctuation becomes plain ASCII and letters with no Unicode decomposition
 * get a readable Latin equivalent. (® and © are in WinAnsi, so they pass through.)
 */
const CHAR_MAP: Readonly<Record<string, string>> = {
  // Quotes / primes
  '\u2018': "'",
  '\u2019': "'",
  '\u201A': "'",
  '\u201B': "'",
  '\u2032': "'",
  '\u2035': "'",
  '\u201C': '"',
  '\u201D': '"',
  '\u201E': '"',
  '\u201F': '"',
  '\u2033': '"',
  '\u2036': '"',
  '\u00AB': '"',
  '\u00BB': '"',
  '\u2039': "'",
  '\u203A': "'",
  // Dashes / minus
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '-',
  '\u2015': '-',
  '\u2212': '-',
  // Ellipsis
  '\u2026': '...',
  // Spaces
  '\u00A0': ' ',
  '\u2002': ' ',
  '\u2003': ' ',
  '\u2007': ' ',
  '\u2009': ' ',
  '\u200A': ' ',
  '\u202F': ' ',
  '\u205F': ' ',
  '\u3000': ' ',
  // Invisible formatting characters: drop
  '\u200B': '',
  '\u200C': '',
  '\u200D': '',
  '\u2060': '',
  '\uFEFF': '',
  // Symbols
  '\u2122': 'TM',
  '\u2044': '/',
  '\u2215': '/',
  '\u2217': '*',
  '\u2219': '.',
  '\u00D7': 'x',
  // Letters without a canonical decomposition
  ø: 'o',
  Ø: 'O',
  đ: 'd',
  Đ: 'D',
  ł: 'l',
  Ł: 'L',
  ß: 'ss',
  æ: 'ae',
  Æ: 'AE',
  œ: 'oe',
  Œ: 'OE',
  ı: 'i',
  ð: 'd',
  Ð: 'D',
  þ: 'th',
  Þ: 'Th',
  ħ: 'h',
  Ħ: 'H',
  ŧ: 't',
  Ŧ: 'T',
  ŋ: 'n',
  Ŋ: 'N',
  ĸ: 'k',
  ſ: 's',
};

const COMBINING_MARKS = /\p{M}+/gu;
/** Runs of horizontal whitespace (newlines are preserved for callers that draw multi-line text). */
const HORIZONTAL_WHITESPACE_RUN = /[^\S\r\n]+/g;

/**
 * Make `text` safe to pass to a pdf-lib StandardFont (WinAnsi encoding):
 *  - characters already in WinAnsi are kept as-is (é, ñ, ©, ®, ½ ...)
 *  - typographic punctuation is mapped to ASCII (curly quotes, en/em dashes, ellipsis, ™ ...)
 *  - letters with no decomposition are transliterated (ø→o, ł→l, ß→ss, æ→ae ...)
 *  - everything else is NFKD-decomposed and stripped of combining marks (ō→o, ş→s)
 *  - whatever still cannot be encoded (emoji, CJK, Cyrillic ...) is dropped
 *  - repeated horizontal whitespace is collapsed and the result trimmed
 *
 * Idempotent: toWinAnsiSafe(toWinAnsiSafe(s)) === toWinAnsiSafe(s).
 */
export function toWinAnsiSafe(text: string): string {
  if (!text) return '';
  let out = '';
  for (const ch of text) {
    const mapped = CHAR_MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    const codePoint = ch.codePointAt(0) ?? 0;
    if (canEncode(codePoint)) {
      out += ch;
      continue;
    }
    const decomposed = ch.normalize('NFKD').replace(COMBINING_MARKS, '');
    for (const part of decomposed) {
      const partMapped = CHAR_MAP[part];
      if (partMapped !== undefined) {
        out += partMapped;
      } else if (canEncode(part.codePointAt(0) ?? 0)) {
        out += part;
      }
      // otherwise drop it
    }
  }
  return out.replace(HORIZONTAL_WHITESPACE_RUN, ' ').trim();
}

/**
 * Last-resort fallback: printable ASCII only. Used when `toWinAnsiSafe` output
 * still fails to encode for some unexpected reason.
 */
export function toAsciiOnly(text: string): string {
  return (text || '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(HORIZONTAL_WHITESPACE_RUN, ' ')
    .trim();
}
