import { toStandaloneAccessCodeCreationFailure } from "@deskohub/workspace-domain/features/access-codes/standalone-access-code-creation-failure";
import { reportAnsweredFailure } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import {
  StandaloneAccessCodeRpcs,
  StandaloneAccessCodeUnavailable,
} from "@deskohub/workspace-rpc";
import { Cause, Effect, Layer } from "effect";
import {
  answerUnavailable,
  logUnavailableCause,
} from "../../shared/answer-unavailable";
import { ContainerIgloohome } from "../../shared/container-igloohome";
import { currentAdministrationProvenance } from "../administration/administration-provenance";
import { StandaloneAccessCodeAdministration } from "./backend/standalone-access-code-administration.service";
import { StandaloneAccessCodeAttemptLogRepository } from "./backend/standalone-access-code-attempt-log.repository";

/**
 * The handlers with each call scoped to the access-code administration the
 * caller provides. The acting administrator and source come from the gate,
 * never from the payload.
 */
const handlersWith = <Provided = never, ProvisionError = never>(
  withAdministration: <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<
    A,
    E | ProvisionError,
    Exclude<R, StandaloneAccessCodeAdministration> | Provided
  >
) =>
  StandaloneAccessCodeRpcs.toLayer(
    StandaloneAccessCodeRpcs.of({
      "AdminAccess.createStandaloneAccessCode": Effect.fn(
        "AdminAccess.createStandaloneAccessCode"
      )(function* ({
        attemptId,
        name,
        startsAt,
        endsAt,
        providerCredentialRemovedAttemptId,
      }) {
        const provenance = yield* currentAdministrationProvenance;
        const result = yield* withAdministration(
          Effect.gen(function* () {
            const service = yield* StandaloneAccessCodeAdministration;
            return yield* service
              .create({
                attemptId,
                ...provenance,
                request: { name, startsAt, endsAt },
                ...(providerCredentialRemovedAttemptId !== undefined && {
                  providerCredentialRemovedAttemptId,
                }),
              })
              .pipe(
                Effect.map((outcome) => ({
                  status: "succeeded" as const,
                  outcome,
                })),
                Effect.catch((error) => {
                  const failure = toStandaloneAccessCodeCreationFailure(error);
                  if (failure === null) return Effect.fail(error);
                  // The answer carries no cause; the attempt log records
                  // every other outcome.
                  return logUnavailableCause(error, Cause.fail(error)).pipe(
                    Effect.when(
                      Effect.succeed(failure.outcome === "unavailable")
                    ),
                    Effect.andThen(reportAnsweredFailure(failure.outcome)),
                    Effect.as({ status: "failed" as const, outcome: failure })
                  );
                })
              );
          })
        ).pipe(answerUnavailable(() => new StandaloneAccessCodeUnavailable()));
        return { result, invalidated: [] };
      }),
    })
  );

/** The handlers over the access-code administration already in context. */
export const StandaloneAccessCodeRpcHandlersOver = Layer.unwrap(
  Effect.map(StandaloneAccessCodeAdministration, (service) =>
    handlersWith((effect) =>
      Effect.provideService(effect, StandaloneAccessCodeAdministration, service)
    )
  )
);

/**
 * The lock provider is configured per call, as reservation access does, so
 * a missing or broken igloohome setting refuses this RPC as unavailable
 * instead of stopping the whole Workspace API at startup.
 */
const administrationLive = StandaloneAccessCodeAdministration.Default.pipe(
  Layer.provide(
    Layer.merge(
      StandaloneAccessCodeAttemptLogRepository.Default,
      ContainerIgloohome
    )
  )
);

export const StandaloneAccessCodeRpcHandlers = handlersWith<
  Layer.Services<typeof administrationLive>,
  Layer.Error<typeof administrationLive>
>((effect) => Effect.provide(effect, administrationLive));
