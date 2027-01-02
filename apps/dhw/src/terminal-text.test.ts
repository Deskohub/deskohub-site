import { describe, expect, test } from "bun:test";
import {
  escapeNonAnsiControls,
  readSafeServerText,
  sanitizeTerminalLine,
} from "./terminal-text";

describe("readSafeServerText", () => {
  test.each([
    ["English", "Choose a date from 2027-01-02 to 2027-07-02."],
    ["Czech", "Vyber datum od 2027-01-02 do 2027-07-02."],
    ["German", "Wähle ein Datum zwischen 2027-01-02 und 2027-07-02."],
    ["Slovak", "Vyber dátum od 2027-01-02 do 2027-07-02."],
    ["Ukrainian", "Оберіть дату з 2027-01-02 до 2027-07-02."],
    ["Vietnamese", "Chọn ngày từ 2027-01-02 đến 2027-07-02."],
    ["Hindi", "2027-01-02 से 2027-07-02 तक कोई तारीख चुनें।"],
  ])("accepts localized %s server text", (_, text) => {
    expect(readSafeServerText(`  ${text}  `)).toBe(text);
  });

  test.each([
    ["empty string", ""],
    ["spaces only", "   "],
    ["punctuation only", "..."],
    ["ANSI escape and CR", "bad\u001b[2K\rline"],
    ["embedded newline", "first\nsecond"],
    ["trailing newline", "message\n"],
    ["DEL", "sample\u007f"],
    ["C1 CSI", "sample\u009b2K"],
    ["bidi override", "Coffee \u202e05\u202c CZK"],
    ["bidi isolate", "Coffee \u206705\u2069 CZK"],
    ["zero-width space", "sam\u200bple"],
    ["soft hyphen", "sam\u00adple"],
    ["invisible Hangul filler", "\u3164"],
  ])("rejects %s", (_, input) => {
    expect(readSafeServerText(input)).toBeUndefined();
  });
});

describe("sanitizeTerminalLine", () => {
  test("flattens multi-line messages and removes unsafe control sequences", () => {
    expect(
      sanitizeTerminalLine(
        "Line one\n\tLine two\r\nLine\u001b\u009b\u202ethree"
      )
    ).toBe("Line one Line two Linethree");
  });
});

describe("escapeNonAnsiControls", () => {
  test("preserves ANSI color codes while escaping C1 and bidi controls", () => {
    const colored = "\u001b[31mERROR\u001b[0m bad\u009b2K \u202e05";
    const escaped = escapeNonAnsiControls(colored);
    expect(escaped).toContain("\u001b[31mERROR\u001b[0m");
    expect(escaped).not.toContain("\u009b");
    expect(escaped).not.toContain("\u202e");
  });
});
