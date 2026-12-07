import {
  baseLocale,
  type SupportedLocale as Locale,
  supportedLocales,
} from "@deskohub/i18n/locale-registry";
import { Option, Schema } from "effect";

/** The optional `locale` every tool accepts; messages default to English. */
export const agentToolLocaleField = Schema.optionalKey(
  Schema.Literals(supportedLocales).annotate({
    description: `Language of messages and product names in the result. Defaults to ${baseLocale}.`,
  })
);

export const getAgentToolLocale = (input: { readonly locale?: Locale }) =>
  input.locale ?? baseLocale;

const agentToolLocaleInputSchema = Schema.Struct({
  locale: Schema.optionalKey(Schema.Literals(supportedLocales)),
});

/**
 * The locale raw tool arguments ask for, for messages about arguments that
 * failed validation as a whole.
 */
export const getRequestedAgentToolLocale = (args: Schema.Json): Locale =>
  Option.match(Schema.decodeUnknownOption(agentToolLocaleInputSchema)(args), {
    onNone: () => baseLocale,
    onSome: getAgentToolLocale,
  });
