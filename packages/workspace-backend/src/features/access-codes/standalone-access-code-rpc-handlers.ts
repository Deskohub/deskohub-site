import { toStandaloneAccessCodeCreationFailure } from "@deskohub/workspace-domain/features/access-codes/standalone-access-code-creation-failure";
import {
  StandaloneAccessCodeRpcs,
  StandaloneAccessCodeUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { ContainerIgloohome } from "../../shared/container-igloohome";
import { currentAdministrationProvenance } from "../administration/administration-provenance";
import { StandaloneAccessCodeAdministration } from "./backend/standalone-access-code-administration.service";
import { StandaloneAccessCodeAttemptLogRepository } from "./backend/standalone-access-code-attempt-log.repository";

/**
 * The handlers over whichever access-code administration the caller
 * provides. The acting administrator and source come from the gate, never
 * from the payload.
 */
const handlersOver = <R>(
  administration: Effect.Effect<
    StandaloneAccessCodeAdministration["Service"],
    StandaloneAccessCodeUnavailable,
    R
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
        const service = yield* administration;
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
              return failure === null
                ? Effect.fail(new StandaloneAccessCodeUnavailable())
                : Effect.succeed({
                    status: "failed" as const,
                    outcome: failure,
                  });
            })
          );
      }),
    })
  );

/** The handlers over the access-code administration already in context. */
export const standaloneAccessCodeRpcHandlers = Layer.unwrap(
  Effect.map(StandaloneAccessCodeAdministration, (service) =>
    handlersOver(Effect.succeed(service))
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

export const StandaloneAccessCodeRpcHandlers = handlersOver(
  Effect.service(StandaloneAccessCodeAdministration).pipe(
    Effect.provide(administrationLive),
    Effect.catchCause(() => Effect.fail(new StandaloneAccessCodeUnavailable()))
  )
);
