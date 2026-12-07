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
   * Admits every start and verifies nothing. Use it only on a runtime whose
   * sole ingress is the forwarding edge, which already ran the rate-limit
   * gate on `POST /api/v1/cli/auth`.
   */
  static AdmittedAtEdge = Layer.succeed(this, {
    isStartAllowed: Effect.succeed(true),
  });
}
