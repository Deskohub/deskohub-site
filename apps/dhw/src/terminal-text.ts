import { Schema } from "effect";

const hasVisibleContent = /[\p{L}\p{N}]/u;

// Disallowed in terminal output: C0/C1/DEL controls, format/bidi controls,
// surrogates, private-use/unassigned code points, Unicode line/paragraph
// separators, and default-ignorable fillers (e.g. U+3164, U+200B, U+00AD).
const unsafeTerminalChar =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
const safeTerminalTextPattern =
  /^[^\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2028\u2029]+$/u;

// Non-ANSI unsafe controls (everything unsafe except C0 \u0000-\u001f and DEL
// \u007f, which Effect's CLI formatter already escapes before adding ANSI color
// sequences).
const unsafeNonAnsiChar =
  /[\u0080-\u009f\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;

/**
 * Plain English/Latin text, punctuation and currency signs safe to print in a
 * terminal from an untrusted server, with no invisible, cursor-moving or
 * digit-reversing characters.
 */
export const PrintableLatinText = Schema.String.check(
  Schema.isPattern(hasVisibleContent),
  Schema.isPattern(
    /^[\u0020-\u007e\u00a0-\u00ac\u00ae-\u024f\u2000-\u200a\u2010-\u2027\u202f-\u205e\u20a0-\u20cf]*$/u
  )
);

/**
 * Localized single-line text from a server safe to print in a terminal: has
 * visible letters or digits and contains no control, bidi or invisible
 * characters. Accepts every Workspace locale (Latin, Cyrillic, Devanagari).
 */
const SafeTerminalText = Schema.String.check(
  Schema.isPattern(hasVisibleContent),
  Schema.isPattern(safeTerminalTextPattern)
);

const isSafeTerminalText = Schema.is(SafeTerminalText);

/**
 * Validates server-provided single-line text for terminal printing. Rejects
 * blank text and any control, newline, bidi or invisible character instead of
 * printing untrusted sequences.
 */
export const readSafeServerText = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  // Trim only ordinary ASCII spaces so edge newlines or controls stay rejected.
  const trimmed = value.replace(/^ +| +$/g, "");
  return isSafeTerminalText(trimmed) ? trimmed : undefined;
};

/**
 * Flattens a message into one safe terminal line by collapsing line breaks and
 * tabs into spaces and stripping any control, bidi or invisible characters.
 */
export const sanitizeTerminalLine = (text: string): string =>
  text
    .replace(/[\r\n\t]+/g, " ")
    .replace(unsafeTerminalChar, "")
    .replace(/ {2,}/g, " ")
    .trim();

/**
 * Escapes non-ANSI unsafe characters (C1 controls, bidi overrides, invisible
 * code points) while preserving ANSI SGR color sequences emitted by the CLI
 * formatter.
 */
export const escapeNonAnsiControls = (text: string): string =>
  text.replace(
    unsafeNonAnsiChar,
    (character) =>
      `\\u{${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}}`
  );
