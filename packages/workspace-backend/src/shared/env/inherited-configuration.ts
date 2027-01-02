import { Config, ConfigProvider, Context, Effect, type Layer } from "effect";

/** Where effects read their settings from. */
export type Configuration = Layer.Layer<never>;

/**
 * The configuration the current effect reads, to provide to effects that run
 * later outside it. It is a layer so its holder can pass it on but not read
 * a setting from it: settings are read through `Config`, where the
 * production settings test sees them.
 */
export const inheritedConfiguration: Effect.Effect<Configuration> = Effect.map(
  ConfigProvider.ConfigProvider,
  ConfigProvider.layer
);

/**
 * Hand off only the settings supplied by the host. A normal reference
 * lookup would load the process environment when the host supplied none.
 */
export const explicitConfiguration = (
  services: Context.Context<never>
): Configuration => {
  const provider = Context.getOrUndefined(
    services,
    ConfigProvider.ConfigProvider
  );
  return ConfigProvider.layer(provider ?? ConfigProvider.fromUnknown({}));
};

/** The names at or below `path`; a name can also be the start of others. */
const namesFrom = (
  provider: ConfigProvider.ConfigProvider,
  path: ReadonlyArray<string>
): Effect.Effect<ReadonlyArray<string>, ConfigProvider.SourceError> =>
  Effect.flatMap(provider.load(path), (node) => {
    const name = path.join("_");
    // The parent listed this name, so it is set even when it reads as empty.
    if (node === undefined || node._tag === "Value") {
      return Effect.succeed([name]);
    }
    const own = node.value === undefined ? [] : [name];
    return node._tag === "Array"
      ? Effect.succeed([...own, `${name}_<number>`])
      : Effect.map(
          Effect.forEach(node.keys, (key) =>
            namesFrom(provider, [...path, key])
          ),
          (below) => [...own, ...below.flat()]
        );
  });

/**
 * The names of every setting this host has that starts with `prefix`, known to
 * the code or not, in order. An empty setting counts. It returns names alone,
 * never a value, so nothing can read a setting through it.
 */
export const settingNamesStartingWith = Effect.fnUntraced(
  function* (prefix: `${string}_`) {
    const provider = yield* ConfigProvider.ConfigProvider;
    // A record lists whole names. The environment splits them at each `_`.
    const root = yield* provider.load([]);
    const whole = root?._tag === "Record" ? [...root.keys] : [];
    const split = yield* namesFrom(provider, prefix.slice(0, -1).split("_"));
    return [...new Set([...whole, ...split])]
      .filter((name) => name.startsWith(prefix))
      .sort();
  },
  Effect.mapError((cause) => new Config.ConfigError(cause))
);

/** Report unavailable host settings without exposing the provider to callers. */
export const configurationSourceError = (message: string) =>
  new Config.ConfigError(new ConfigProvider.SourceError({ message }));
