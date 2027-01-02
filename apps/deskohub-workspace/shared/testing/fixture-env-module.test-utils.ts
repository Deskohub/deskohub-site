/**
 * The source of a fixture app's stand-in for `@/env`, holding only `settings`.
 * As in the real module, `env` and `backendEnv` read the same settings, so
 * the fixture builds whichever of the two its modules import.
 */
export const fixtureEnvModule = (
  settings: Readonly<Record<string, string>> = {}
) => `
const settings: Record<string, string | undefined> = ${JSON.stringify(settings, null, 2)};
export const env = settings;
export const backendEnv = settings;
`;
