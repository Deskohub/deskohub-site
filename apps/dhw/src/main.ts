import { BunRuntime } from "@effect/platform-bun";
import { type Cause, Effect, Exit, Layer, Logger } from "effect";
import { Command } from "effect/cli";
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  type HttpClientRequest,
} from "effect/http";
import { AccessCodeAttemptStore } from "./access-codes/access-code-attempt-store.service";
import { WorkspaceAdminApiClient } from "./api/workspace-admin-api-client.service";
import { AuthenticationService } from "./authentication/authentication.service";
import { ClientIdentity } from "./authentication/client-identity.service";
import { DHW_VERSION } from "./build-info";
import { CliConfigLive } from "./cli-config";
import { dhwCommand } from "./command";
import { DhwConfig } from "./config/dhw-config.service";
import {
  rememberProcessSecret,
  rememberSentText,
  rememberSentValue,
  reportFailureCause,
} from "./error-reporting";
import { PlatformLive } from "./platform";
import { ExecutableInstaller } from "./update/executable-installer.service";
import { GithubReleaseService } from "./update/github-release.service";
import { UpdateService } from "./update/update.service";
import { UpdateStateStore } from "./update/update-state-store.service";

const textDecoder = new TextDecoder();

const trackOutgoingHttpRequest = (
  request: HttpClientRequest.HttpClientRequest
): HttpClientRequest.HttpClientRequest => {
  const authorization = request.headers.authorization;
  if (typeof authorization === "string") {
    rememberProcessSecret(authorization);
  }
  if (request.body._tag === "Uint8Array") {
    const raw = textDecoder.decode(request.body.body);
    rememberSentText(raw);
    try {
      rememberSentValue(JSON.parse(raw));
    } catch {
      // Non-JSON bodies are still tracked as raw text above.
    }
  }
  return request;
};

const TrackedHttpClientLive = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(
    HttpClient.HttpClient,
    HttpClient.mapRequest(trackOutgoingHttpRequest)
  )
).pipe(Layer.provide(FetchHttpClient.layer));

const UpdateLive = UpdateService.Default.pipe(
  Layer.provide(UpdateStateStore.Default),
  Layer.provide(GithubReleaseService.Default),
  Layer.provide(ExecutableInstaller.Default)
);

const ApplicationLive = Layer.mergeAll(
  WorkspaceAdminApiClient.Default,
  AccessCodeAttemptStore.Default,
  AuthenticationService.Live,
  ClientIdentity.Default,
  UpdateLive
).pipe(
  Layer.provideMerge(DhwConfig.Default),
  Layer.provide(TrackedHttpClientLive)
);

let failureReported = false;
const reportFailureOnce = (cause: Cause.Cause<unknown>) =>
  Effect.suspend(() => {
    if (failureReported) return Effect.void;
    return reportFailureCause(cause).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          failureReported = true;
        })
      )
    );
  });

/**
 * Observes command and config-layer failures inside `Command.run`, where
 * `--log-level` has already been applied to `References.MinimumLogLevel`.
 */
const CommandFailureReportingLive = Layer.effectDiscard(
  Effect.addFinalizer((exit) =>
    Exit.isFailure(exit) ? reportFailureOnce(exit.cause) : Effect.void
  )
);

Command.run(
  dhwCommand.pipe(
    Command.provide(ApplicationLive),
    Command.provide(CommandFailureReportingLive)
  ),
  { version: DHW_VERSION }
).pipe(
  Effect.tapCause(reportFailureOnce),
  Effect.provide(
    Layer.mergeAll(
      PlatformLive,
      CliConfigLive,
      Layer.succeed(Logger.LogToStderr, true)
    )
  ),
  Effect.updateService(Headers.CurrentRedactedNames, (names) => [
    ...names,
    "x-vercel-protection-bypass",
  ]),
  BunRuntime.runMain({ disableErrorReporting: true })
);
