import {
  CliAuthenticationAdmission as Admission,
  CliAuthenticationAdmissionError,
} from "@deskohub/workspace-backend/features/admin-cli/cli-authentication-admission.service";
import { checkRateLimit } from "@vercel/firewall";
import { Effect, Layer } from "effect";
import { HttpServerRequest } from "effect/http";

const cliAuthenticationStartRateLimitId = "cli-authentication-start";

/** CLI authentication admission gated by the Vercel Firewall rate limit. */
export class CliAuthenticationAdmission extends Admission {
  static Default = Layer.succeed(this, {
    isStartAllowed: HttpServerRequest.HttpServerRequest.pipe(
      Effect.flatMap((request) =>
        Effect.tryPromise({
          try: () =>
            checkRateLimit(cliAuthenticationStartRateLimitId, {
              headers: request.headers,
            }),
          catch: () => new CliAuthenticationAdmissionError(),
        })
      ),
      Effect.flatMap(({ error, rateLimited }) =>
        error === "not-found"
          ? Effect.fail(new CliAuthenticationAdmissionError())
          : Effect.succeed(!rateLimited)
      )
    ),
  });
}
