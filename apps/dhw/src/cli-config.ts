import { Console, Effect, Layer } from "effect";
import { CliConfig, type CliError, CliOutput, GlobalFlag } from "effect/cli";
import { sanitizeTerminalLine } from "./terminal-text";

const baseFormatter = CliOutput.defaultFormatter();

const cutAtEquals = (value: string): string => {
  const index = value.indexOf("=");
  return index === -1 ? value : value.slice(0, index);
};

const formatSuggestions = (suggestions: ReadonlyArray<string>): string => {
  const clean = suggestions
    .map((item) => sanitizeTerminalLine(item))
    .filter((item) => item.length > 0);
  return clean.length > 0 ? ` Did you mean ${clean.join(", ")}?` : "";
};

const normalizeExpected = (
  expected: string,
  option: string,
  rawValue: string
): string | undefined => {
  const clean = sanitizeTerminalLine(expected)
    .replace(/^Schema validation failed:\s*/i, "")
    .replace(/^Expected:?\s+/i, "")
    .replace(/\.+$/, "")
    .trim();
  if (clean.length === 0) return undefined;
  if (/^omit the value and use\s+/i.test(clean)) {
    return `omit the value to set --${option} to false`;
  }
  if (/^(?:Path|File) (?:does not exist|is not a )/i.test(clean)) {
    return undefined;
  }
  if (rawValue.length >= 2 && clean.includes(rawValue)) {
    return undefined;
  }
  return clean;
};

/**
 * Formats one CLI argument or option error without echoing user-supplied values.
 */
const formatSafeCliError = (error: CliError.CliError): string => {
  switch (error._tag) {
    case "UnrecognizedOption": {
      const option = sanitizeTerminalLine(cutAtEquals(error.option));
      const label = option.length > 0 ? ` ${option}` : "";
      return `Unknown option${label}.${formatSuggestions(error.suggestions)}`;
    }
    case "InvalidValue": {
      const option = sanitizeTerminalLine(error.option);
      const target = error.kind === "argument" ? `<${option}>` : `--${option}`;
      const expected = normalizeExpected(error.expected, option, error.value);
      const prefix =
        error.kind === "flag" && error.value.length === 0
          ? `Missing or invalid value for ${target}.`
          : `Invalid value for ${target}.`;
      return expected !== undefined
        ? `${prefix} Expected ${expected}.`
        : prefix;
    }
    case "MissingOption":
      return `Missing required option --${sanitizeTerminalLine(error.option)}.`;
    case "MissingArgument":
      return `Missing required argument <${sanitizeTerminalLine(error.argument)}>.`;
    case "UnexpectedArgument":
      return error.arguments.length === 1
        ? "Unexpected argument."
        : "Unexpected arguments.";
    case "UnknownSubcommand":
      return `Unknown subcommand.${formatSuggestions(error.suggestions)}`;
    case "DuplicateOption":
      return `Duplicate option --${sanitizeTerminalLine(error.option)}.`;
    case "ValidationError": {
      const message = sanitizeTerminalLine(error.message);
      return message.length > 0 ? message : "Invalid arguments.";
    }
    case "ShowHelp":
      return "";
    case "UserError":
      return "Command failed.";
  }
};

const formatSafeCliErrors = (errors: ReadonlyArray<CliError.CliError>) =>
  errors
    .map(formatSafeCliError)
    .filter((line) => line.length > 0)
    .join("; ");

const formatter: CliOutput.Formatter = {
  ...baseFormatter,
  formatHelpDoc: ({ inheritedFlags = [], ...doc }) =>
    baseFormatter.formatHelpDoc({
      ...doc,
      flags: [...inheritedFlags, ...doc.flags],
    }),
  formatCliError: formatSafeCliError,
  formatError: formatSafeCliError,
  formatErrors: formatSafeCliErrors,
};

/**
 * Keeps requested help, implicit group help, and version output on stdout, and
 * writes invalid-invocation errors to stderr as one error line plus a `--help`
 * pointer so stdout stays empty on every failure.
 */
const presenter: CliOutput.Presenter = {
  present: Effect.fnUntraced(function* (event) {
    const activeFormatter = yield* CliOutput.Formatter;
    switch (event._tag) {
      case "Help":
        return yield* Console.log(activeFormatter.formatHelpDoc(event.helpDoc));
      case "InvalidInvocation": {
        const summary = activeFormatter.formatErrors(event.errors);
        if (summary.length > 0) {
          yield* Console.error(summary);
        }
        const command =
          event.commandPath.length > 0 ? event.commandPath.join(" ") : "dhw";
        return yield* Console.error(`Run '${command} --help' for usage.`);
      }
      case "Version":
        return yield* Console.log(
          activeFormatter.formatVersion(event.name, event.version)
        );
    }
  }),
};

/**
 * How `dhw` presents its commands: the global flags offer no interactive
 * wizard mode, a subcommand's help lists the flags it inherits (such as
 * `--json`) first among its own flags, and invalid invocations print two
 * concise lines on stderr.
 */
export const CliConfigLive = Layer.mergeAll(
  CliConfig.layer({
    builtIns: [
      GlobalFlag.Help,
      GlobalFlag.Version,
      GlobalFlag.Completions,
      GlobalFlag.LogLevel,
    ],
  }),
  CliOutput.layer(formatter),
  CliOutput.layerPresenter(presenter)
);
