import type { AppLocale } from "./app-locale";
import { readCatalog } from "./message-catalogs";
import type { m as compiledMessages } from "./paraglide/messages.js";

type Messages = typeof compiledMessages;
type Message = (inputs?: object, options?: { locale?: AppLocale }) => string;

/**
 * The name a locale's compiled file exports a message under: a key with
 * capitals in lower case with their count, as in Paraglide's
 * `toSafeModuleId`. Only its index has the keys as written. `messages.test.ts`
 * holds every message to the index, so it fails if an upgrade changes this.
 */
const compiledName = (key: string): string => {
  const capitals = key.match(/[A-Z]/g)?.length;
  return capitals === undefined ? key : `${key.toLowerCase()}${capitals}`;
};

const readMessage = (key: string): Message => {
  const name = compiledName(key);
  const message: Message = (inputs = {}, { locale } = {}) => {
    const catalog = locale && readCatalog(locale);
    if (!catalog) throw new Error(`No ${locale} messages loaded for ${key}.`);
    return (catalog as unknown as Record<string, Message>)[name]!(inputs);
  };
  return message;
};

const messages = new Map<string, Message>();

/**
 * The app's copy, compiled by Paraglide from `messages/*.json`
 * (`bun run i18n:compile`). Pass the locale on every call,
 * `m.account_sign_out({}, { locale })`: the runtime's own detection strategies read
 * cookies, URLs and `window`, which don't exist on native.
 *
 * It reads each locale's compiled file through `message-catalogs.ts` rather
 * than Paraglide's index, which imports every locale into the app's startup.
 */
export const m = new Proxy({} as Messages, {
  get: (_target, key) => {
    if (typeof key !== "string") return undefined;
    const known = messages.get(key);
    if (known !== undefined) return known;
    const message = readMessage(key);
    messages.set(key, message);
    return message;
  },
});
