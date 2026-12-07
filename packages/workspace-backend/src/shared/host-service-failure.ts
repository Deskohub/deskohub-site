import type { Cause, Config } from "effect";

/**
 * A failure of a service a host builds or reaches, such as missing
 * configuration or an unavailable remote backend, which a request answers as
 * unavailable.
 */
export type HostServiceFailure = Cause.YieldableError | Config.ConfigError;
