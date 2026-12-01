import { Context, Data, Effect, Layer } from "effect";
import type { HttpServerRequest } from "effect/http";

export class CliAuthenticationAdmissionError extends Data.TaggedError(
  "CliAuthenticationAdmissionError"
) {}

interface ICliAuthenticationAdmission {
  readonly isStartAllowed: Effect.Effect<
    boolean,
    CliAuthenticationAdmissionError,
    HttpServerRequest.HttpServerRequest
  >;
}

/**
 * Whether a request may start a CLI authentication. The hosting runtime
 * supplies the rate-limit gate.
 */
export class CliAuthenticationAdmission extends Context.Service<
  CliAuthenticationAdmission,
  ICliAuthenticationAdmission
>()("@deskohub-workspace/admin-cli/CliAuthenticationAdmission") {
  /**
   * Admits every start, for a runtime that only receives requests the
   * forwarding edge already passed through its gate.
   */
  static AdmittedAtEdge = Layer.succeed(this, {
    isStartAllowed: Effect.succeed(true),
  });
}
