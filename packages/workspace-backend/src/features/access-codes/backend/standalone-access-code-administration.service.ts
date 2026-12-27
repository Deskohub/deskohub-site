import {
  IgloohomeDeviceIdSchema,
  type IgloohomeRequestError,
  IgloohomeService,
} from "@deskohub/igloohome";
import {
  AdministrationInstant,
  AdministrationProviderCredentialId,
  type AdministrationStandaloneAccessCodeAttemptId,
  type AdministrationStandaloneAccessCodeCleanupTarget,
  type AdministrationStandaloneAccessCodeCreateInput,
  type AdministrationStandaloneAccessCodeCreationOutcome,
  AdministrationStandaloneAccessCodePin,
} from "@deskohub/workspace-admin-api";
import type {
  StandaloneAccessCodeCreationOutcome,
  StandaloneAccessCodeFailureCode,
  StandaloneAccessCodeProviderVariance,
} from "@deskohub/workspace-domain/features/access-codes/standalone-access-code";
import { standaloneAccessCodeAttemptStaleAfterMilliseconds } from "@deskohub/workspace-domain/features/access-codes/standalone-access-code";
import { reportAnswer } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { AdministratorAccountActor } from "@deskohub/workspace-domain/features/administrators/account-role";
import type { AdministrationSource } from "@deskohub/workspace-domain/features/administrators/administration-source";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  localDateTimeToInstant,
  localDateTimeToOffsetInstantString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  Config,
  Context,
  Data,
  Effect,
  Fiber,
  Layer,
  Match,
  Result,
  Schedule,
  Schema,
} from "effect";
import { WorkspaceIgloohomeLayer } from "../../../shared/backend/config/igloohome.config";
import {
  type StandaloneAccessCodeAttempt,
  StandaloneAccessCodeAttemptLogRepository,
  type StandaloneAccessCodeAttemptTerminalResolution,
  type StandaloneAccessCodeCreatedAttemptTerminal,
} from "./standalone-access-code-attempt-log.repository";

/**
 * How long a creation keeps trying to save the provider's answer. The caller
 * waits for it with a one-time PIN, and the admin page gives up on the whole
 * request after 45 seconds in production and 25 in previews, so a save that
 * hangs must not use that up.
 */
const outcomeSaveBudget = "5 seconds";
const outcomeSaveRetry = {
  schedule: Schedule.exponential("200 millis"),
  times: 4,
};

export class StandaloneAccessCodeCreationError extends Data.TaggedError(
  "StandaloneAccessCodeCreationError"
)<{
  readonly attemptId: AdministrationStandaloneAccessCodeAttemptId;
  readonly outcome: StandaloneAccessCodeCreationOutcome;
  readonly failureCode?: StandaloneAccessCodeFailureCode;
  readonly cleanupTarget?: AdministrationStandaloneAccessCodeCleanupTarget;
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface IStandaloneAccessCodeAdministration {
  readonly create: (input: {
    readonly attemptId: AdministrationStandaloneAccessCodeAttemptId;
    readonly actor: AdministratorAccountActor;
    readonly source: AdministrationSource;
    readonly request: AdministrationStandaloneAccessCodeCreateInput;
    readonly providerCredentialRemovedAttemptId?: AdministrationStandaloneAccessCodeAttemptId;
  }) => Effect.Effect<
    AdministrationStandaloneAccessCodeCreationOutcome,
    StandaloneAccessCodeCreationError
  >;
}

interface StandaloneAccessCodeCreationRequest {
  readonly attemptId: AdministrationStandaloneAccessCodeAttemptId;
  readonly request: AdministrationStandaloneAccessCodeCreateInput;
}

export class StandaloneAccessCodeAdministration extends Context.Service<
  StandaloneAccessCodeAdministration,
  IStandaloneAccessCodeAdministration
>()("@deskohub-workspace/access-codes/StandaloneAccessCodeAdministration") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const attempts = yield* StandaloneAccessCodeAttemptLogRepository;
      const igloohome = yield* IgloohomeService;
      const deviceId = yield* Config.schema(
        IgloohomeDeviceIdSchema,
        "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID"
      ).pipe(Effect.orDie);
      const timeZone = workspaceSiteConstants.location.timeZone;

      const failCreation = (
        input: StandaloneAccessCodeCreationRequest,
        outcome: StandaloneAccessCodeCreationOutcome,
        message: string,
        details: {
          readonly failureCode?: StandaloneAccessCodeFailureCode;
          readonly cleanupTarget?: AdministrationStandaloneAccessCodeCleanupTarget;
          readonly cause?: unknown;
        } = {}
      ) =>
        new StandaloneAccessCodeCreationError({
          attemptId: input.attemptId,
          outcome,
          ...(details.failureCode !== undefined && {
            failureCode: details.failureCode,
          }),
          ...(details.cleanupTarget !== undefined && {
            cleanupTarget: details.cleanupTarget,
          }),
          message,
          ...(details.cause !== undefined && { cause: details.cause }),
        });

      const ambiguousTargetOf = (input: StandaloneAccessCodeCreationRequest) =>
        ({
          attemptId: input.attemptId,
          name: input.request.name,
        }) as const;

      const createdOutcome = (input: {
        readonly request: StandaloneAccessCodeCreationRequest;
        readonly providerCredentialId: AdministrationProviderCredentialId;
        readonly pin: AdministrationStandaloneAccessCodePin;
        readonly issuedAt: Temporal.Instant;
      }): AdministrationStandaloneAccessCodeCreationOutcome => ({
        outcome: "created",
        attemptId: input.request.attemptId,
        providerCredentialId: input.providerCredentialId,
        name: input.request.request.name,
        startsAt: input.request.request.startsAt,
        endsAt: input.request.request.endsAt,
        issuedAt: AdministrationInstant.make(input.issuedAt.toString()),
        pin: input.pin,
      });

      const alreadyCreatedOutcome = (
        input: StandaloneAccessCodeCreationRequest,
        terminal: StandaloneAccessCodeCreatedAttemptTerminal
      ): AdministrationStandaloneAccessCodeCreationOutcome => ({
        outcome: "already-created",
        attemptId: input.attemptId,
        providerCredentialId: terminal.providerCredentialId,
        name: terminal.name,
        startsAt: terminal.startsAtLocal,
        endsAt: terminal.endsAtLocal,
        issuedAt: AdministrationInstant.make(terminal.occurredAt.toString()),
      });

      const storedTerminalOutcome = (
        input: StandaloneAccessCodeCreationRequest,
        terminal: StandaloneAccessCodeAttemptTerminalResolution
      ) =>
        Match.value(terminal).pipe(
          Match.discriminatorsExhaustive("kind")({
            created: (stored) =>
              Effect.succeed(alreadyCreatedOutcome(input, stored.terminal)),
            ambiguous: (stored) =>
              Effect.fail(
                failCreation(
                  input,
                  "ambiguous",
                  "The standalone access-code creation outcome is ambiguous.",
                  {
                    failureCode: stored.failureCode,
                    cleanupTarget: ambiguousTargetOf(input),
                  }
                )
              ),
            rejected: (stored) =>
              Effect.fail(
                failCreation(
                  input,
                  "rejected",
                  "The standalone access-code request was rejected.",
                  { failureCode: stored.failureCode }
                )
              ),
          })
        );

      const providerTimestamps = (
        request: AdministrationStandaloneAccessCodeCreateInput
      ) => ({
        startsAt: localDateTimeToOffsetInstantString({
          dateTime: request.startsAt,
          timeZone,
        }),
        endsAt: localDateTimeToOffsetInstantString({
          dateTime: request.endsAt,
          timeZone,
        }),
      });

      /**
       * Saves the provider's answer, trying again after a failure. The log
       * keeps one terminal event per attempt, so a save that was stored but
       * reported a failure answers `already-terminal` the next time. The save
       * is detached: past the budget, or when the caller leaves, it finishes
       * on its own.
       */
      const saveOutcome = Effect.fn(
        "StandaloneAccessCodeAdministration.saveOutcome"
      )(function* (terminal: Parameters<typeof attempts.appendTerminal>[0]) {
        const saving = yield* attempts
          .appendTerminal(terminal)
          .pipe(Effect.retry(outcomeSaveRetry), Effect.forkDetach);
        return yield* Fiber.join(saving).pipe(
          Effect.timeout(outcomeSaveBudget),
          Effect.result
        );
      });

      const logTerminalAuditFailure = Effect.fn(
        "StandaloneAccessCodeAdministration.logTerminalAuditFailure"
      )(function* (input: {
        readonly attemptId: AdministrationStandaloneAccessCodeAttemptId;
        readonly eventKind: "created" | "rejected" | "ambiguous";
        readonly cause: unknown;
      }) {
        yield* Effect.logError(
          "Standalone access-code terminal event could not be audited",
          {
            attemptId: input.attemptId,
            eventKind: input.eventKind,
            cause: input.cause,
          }
        );
      });

      const recordProviderRejection = Effect.fn(
        "StandaloneAccessCodeAdministration.recordProviderRejection"
      )(function* (input: {
        readonly request: StandaloneAccessCodeCreationRequest;
        readonly attempt: StandaloneAccessCodeAttempt;
        readonly variance: StandaloneAccessCodeProviderVariance;
        readonly error: IgloohomeRequestError;
      }) {
        const eventKind = input.error.outcome;
        const failureCode =
          eventKind === "rejected"
            ? "standalone_provider_rejected"
            : "standalone_provider_ambiguous";
        const outcomeFailure = () =>
          failCreation(
            input.request,
            eventKind,
            eventKind === "rejected"
              ? "The standalone access-code request was rejected."
              : "The standalone access-code creation outcome is ambiguous.",
            {
              failureCode,
              ...(eventKind === "ambiguous" && {
                cleanupTarget: ambiguousTargetOf(input.request),
              }),
            }
          );
        const appended = yield* saveOutcome({
          attempt: input.attempt,
          variance: input.variance,
          eventKind,
          occurredAt: Temporal.Now.instant(),
          providerStatusCode: input.error.statusCode,
          failureCode,
        });
        if (Result.isFailure(appended)) {
          yield* logTerminalAuditFailure({
            attemptId: input.request.attemptId,
            eventKind,
            cause: appended.failure,
          });
          return yield* outcomeFailure();
        }
        return yield* Match.value(appended.success).pipe(
          Match.discriminatorsExhaustive("kind")({
            appended: () => Effect.fail(outcomeFailure()),
            "already-terminal": ({ terminal }) =>
              storedTerminalOutcome(input.request, terminal),
          })
        );
      });

      const recordCreated = Effect.fn(
        "StandaloneAccessCodeAdministration.recordCreated"
      )(function* (input: {
        readonly request: StandaloneAccessCodeCreationRequest;
        readonly attempt: StandaloneAccessCodeAttempt;
        readonly variance: StandaloneAccessCodeProviderVariance;
        readonly issued: { readonly pin: string; readonly pinId: string };
      }) {
        const issuedAt = Temporal.Now.instant();
        const pin = Schema.decodeSync(AdministrationStandaloneAccessCodePin)(
          input.issued.pin
        );
        const providerCredentialId = Schema.decodeSync(
          AdministrationProviderCredentialId
        )(input.issued.pinId);
        const created = createdOutcome({
          request: input.request,
          providerCredentialId,
          pin,
          issuedAt,
        });
        const appended = yield* saveOutcome({
          attempt: input.attempt,
          variance: input.variance,
          eventKind: "created",
          occurredAt: issuedAt,
          providerCredentialId,
        });
        if (Result.isFailure(appended)) {
          yield* logTerminalAuditFailure({
            attemptId: input.request.attemptId,
            eventKind: "created",
            cause: appended.failure,
          });
          return created;
        }
        return yield* Match.value(appended.success).pipe(
          Match.discriminatorsExhaustive("kind")({
            appended: () => Effect.succeed(created),
            // The stored event can be this call's own earlier save.
            "already-terminal": ({ terminal }) =>
              terminal.kind === "created" &&
              terminal.terminal.providerCredentialId === providerCredentialId
                ? Effect.succeed(created)
                : storedTerminalOutcome(input.request, terminal),
          })
        );
      });

      return StandaloneAccessCodeAdministration.of({
        create: Effect.fn("StandaloneAccessCodeAdministration.create")(
          function* (input) {
            const attempt: StandaloneAccessCodeAttempt = {
              attemptId: input.attemptId,
              actor: input.actor,
              source: input.source,
              name: input.request.name,
              deviceId,
              startsAtLocal: input.request.startsAt,
              endsAtLocal: input.request.endsAt,
              startsAt: localDateTimeToInstant({
                dateTime: input.request.startsAt,
                timeZone,
              }),
              endsAt: localDateTimeToInstant({
                dateTime: input.request.endsAt,
                timeZone,
              }),
            };
            const claimedAt = Temporal.Now.instant();

            const claimed = yield* attempts
              .claim({
                attempt,
                claimedAt,
                staleBefore: claimedAt.subtract({
                  milliseconds:
                    standaloneAccessCodeAttemptStaleAfterMilliseconds,
                }),
                providerCredentialRemovedAttemptId:
                  input.providerCredentialRemovedAttemptId,
              })
              .pipe(
                Effect.mapError((cause) =>
                  failCreation(
                    input,
                    "unavailable",
                    "Standalone access-code creation is temporarily unavailable.",
                    { cause }
                  )
                )
              );

            return yield* Match.value(claimed).pipe(
              Match.discriminatorsExhaustive("kind")({
                claimed: Effect.fn(function* ({ variance }) {
                  const issued = yield* Effect.result(
                    igloohome.issueHourlyAlgoPin({
                      deviceId,
                      variance,
                      ...providerTimestamps(input.request),
                      accessName: input.request.name,
                    })
                  );
                  if (Result.isSuccess(issued)) {
                    return yield* recordCreated({
                      request: input,
                      attempt,
                      variance,
                      issued: issued.success,
                    });
                  }
                  return yield* recordProviderRejection({
                    request: input,
                    attempt,
                    variance,
                    error: issued.failure,
                  });
                }),
                created: ({ terminal }) =>
                  Effect.succeed(alreadyCreatedOutcome(input, terminal)),
                rejected: ({ failureCode }) =>
                  Effect.fail(
                    failCreation(
                      input,
                      "rejected",
                      "The standalone access-code request was rejected.",
                      { failureCode }
                    )
                  ),
                ambiguous: ({ failureCode }) =>
                  Effect.fail(
                    failCreation(
                      input,
                      "ambiguous",
                      "The standalone access-code creation outcome is ambiguous.",
                      {
                        failureCode,
                        cleanupTarget: ambiguousTargetOf(input),
                      }
                    )
                  ),
                "in-progress": () =>
                  Effect.fail(
                    failCreation(
                      input,
                      "in-progress",
                      "Standalone access-code creation is already in progress."
                    )
                  ),
                "cleanup-required": ({ cleanupTarget }) =>
                  Effect.fail(
                    failCreation(
                      input,
                      "cleanup-required",
                      "A previous attempt for this window is ambiguous. Remove the access code in the Igloohome app over Bluetooth, or verify it is absent, then confirm the cleanup before creating another code.",
                      { cleanupTarget }
                    )
                  ),
                reconciled: () =>
                  Effect.fail(
                    failCreation(
                      input,
                      "reconciled",
                      "Your confirmed cleanup was recorded for the earlier ambiguous attempt, which created no access code. Run the same command again to create the code."
                    )
                  ),
                mismatch: () =>
                  Effect.fail(
                    failCreation(
                      input,
                      "rejected",
                      "The attempt identifier was already used with different input, actor, or source."
                    )
                  ),
                exhausted: () =>
                  Effect.fail(
                    failCreation(
                      input,
                      "rejected",
                      "Both standalone access codes are in use for this device and window."
                    )
                  ),
              }),
              Effect.tap(({ outcome }) =>
                reportAnswer(outcome, {
                  created: "changed",
                  "already-created": "unchanged",
                })
              )
            );
          }
        ),
      });
    })
  );

  static Live = this.Default.pipe(
    Layer.provide(StandaloneAccessCodeAttemptLogRepository.Live),
    Layer.provide(WorkspaceIgloohomeLayer)
  );
}
