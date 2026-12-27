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

/** Report unavailable host settings without exposing the provider to callers. */
export const configurationSourceError = (message: string) =>
  new Config.ConfigError(new ConfigProvider.SourceError({ message }));
