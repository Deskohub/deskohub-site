import { Predicate } from "effect";
import { matchSupportedLocale, type SupportedLocale } from "./locale-registry";

type DisjunctivePattern = {
  readonly two: string;
  readonly end: string;
};

const disjunctivePatterns = {
  "en-US": { two: " or ", end: ", or " },
  "cs-CZ": { two: " nebo ", end: " nebo " },
  "de-DE": { two: " oder ", end: " oder " },
  "uk-UA": { two: " або ", end: " або " },
  "sk-SK": { two: " alebo ", end: " alebo " },
  "vi-VN": { two: " hoặc ", end: " hoặc " },
  "hi-IN": { two: " या ", end: " या " },
} as const satisfies Record<SupportedLocale, DisjunctivePattern>;

/**
 * Formats a list of items as a localized disjunction (for example, "2 or 4"
 * or "2, 4, or 6" in `en-US`, "2 nebo 4" in `cs-CZ`). Uses `Intl.ListFormat`
 * when the runtime provides it, and falls back to locale-matched ICU patterns
 * on runtimes without `Intl.ListFormat` (such as Hermes).
 */
export function formatDisjunctiveList(
  items: ReadonlyArray<string>,
  locale: string
): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0] ?? "";

  if (Predicate.isFunction(Intl.ListFormat)) {
    return new Intl.ListFormat(locale, { type: "disjunction" }).format(items);
  }

  const matchedLocale = matchSupportedLocale(locale) ?? "en-US";
  const pattern = disjunctivePatterns[matchedLocale];
  if (items.length === 2) {
    return `${items[0]}${pattern.two}${items[1]}`;
  }
  return `${items.slice(0, -1).join(", ")}${pattern.end}${items[items.length - 1]}`;
}
