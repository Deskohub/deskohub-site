import { Console, Effect, Layer } from "effect";
import { CliConfig, CliOutput, GlobalFlag } from "effect/cli";
import { escapeNonAnsiControls } from "./terminal-text";

const baseFormatter = CliOutput.defaultFormatter();

const formatter: CliOutput.Formatter = {
  ...baseFormatter,
  formatHelpDoc: ({ inheritedFlags = [], ...doc }) =>
    baseFormatter.formatHelpDoc({
      ...doc,
      flags: [...inheritedFlags, ...doc.flags],
    }),
  formatCliError: (error) =>
    escapeNonAnsiControls(baseFormatter.formatCliError(error)),
  formatError: (error) =>
    escapeNonAnsiControls(baseFormatter.formatError(error)),
  formatErrors: (errors) =>
    escapeNonAnsiControls(baseFormatter.formatErrors(errors)),
};

/**
 * Keeps requested help and version output on stdout, and routes help shown
 * because of a flag or argument error to stderr so stdout stays empty on every
 * failure.
 */
const presenter: CliOutput.Presenter = {
  present: Effect.fnUntraced(function* (event) {
    const activeFormatter = yield* CliOutput.Formatter;
    switch (event._tag) {
      case "Help":
        return yield* Console.log(activeFormatter.formatHelpDoc(event.helpDoc));
      case "InvalidInvocation":
        yield* Console.error(activeFormatter.formatHelpDoc(event.helpDoc));
        return yield* Console.error(activeFormatter.formatErrors(event.errors));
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
 * `--json`) first among its own flags, and error help goes to stderr.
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
