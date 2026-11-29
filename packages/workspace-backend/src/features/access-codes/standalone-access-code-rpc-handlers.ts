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
export const standaloneAccessCodeRpcHandlers = StandaloneAccessCodeRpcs.toLayer(
  Effect.gen(function* () {
    const administration = yield* StandaloneAccessCodeAdministration;
    return StandaloneAccessCodeRpcs.of({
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
        return yield* administration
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
    });
  })
);

export const StandaloneAccessCodeRpcHandlers =
  standaloneAccessCodeRpcHandlers.pipe(
    Layer.provide(
      StandaloneAccessCodeAdministration.Default.pipe(
        Layer.provide(
          Layer.merge(
            StandaloneAccessCodeAttemptLogRepository.Default,
            ContainerIgloohome
          )
        )
      )
    )
  );
