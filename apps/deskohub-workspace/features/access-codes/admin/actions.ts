"use server";

import { reportAnsweredFailure } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { Effect, Layer, Predicate, Result } from "effect";
import { StandaloneAccessCodeAdministration } from "@/features/access-codes";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import { currentAdministrationProvenance } from "@/features/administration/administration-provenance";
import { m } from "@/features/administration/i18n";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import { AdministratorUnauthorizedError } from "@/features/administrators/server/administrator-authorization.server";
import type { Locale } from "@/features/i18n";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import {
  type CreateStandaloneAccessCodeInput,
  createStandaloneAccessCodeInputSchema,
  encodeCreateStandaloneAccessCodeResult,
  toStandaloneAccessCodeCreationFailure,
} from "./create-access-code";

const createStandaloneAccessCodeLocally = Effect.fn(
  "access-codes.createStandaloneAccessCode"
)(function* (input: CreateStandaloneAccessCodeInput) {
  const provenance = yield* currentAdministrationProvenance;
  const administration = yield* StandaloneAccessCodeAdministration;
  const attempted = yield* administration
    .create({
      attemptId: input.attemptId,
      ...provenance,
      request: {
        name: input.name,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
      },
      ...(input.providerCredentialRemovedAttemptId !== undefined && {
        providerCredentialRemovedAttemptId:
          input.providerCredentialRemovedAttemptId,
      }),
    })
    .pipe(Effect.result);
  if (Result.isFailure(attempted)) {
    const failure = toStandaloneAccessCodeCreationFailure(attempted.failure);
    if (failure === null) {
      return yield* Effect.die(
        new Error(
          `The ${attempted.failure.outcome} outcome is missing its cleanup target.`
        )
      );
    }
    yield* reportAnsweredFailure(failure.outcome);
    return encodeCreateStandaloneAccessCodeResult(Result.fail(failure));
  }
  return encodeCreateStandaloneAccessCodeResult(
    Result.succeed(attempted.success)
  );
});

const createStandaloneAccessCodeRemotely = (
  client: Pick<WorkspaceRpcClient, "createStandaloneAccessCode">,
  input: CreateStandaloneAccessCodeInput
) =>
  client
    .createStandaloneAccessCode(input)
    .pipe(Effect.map(({ result }) => result));

const refusedAdministrator = () =>
  Effect.fail(
    new AdministratorUnauthorizedError({
      message: "The Workspace backend refused the administrator.",
    })
  );

/**
 * Creates the code here or on the Workspace backend. The backend takes the
 * acting administrator from its own grant check; a caller it refuses gets
 * the same sign-in copy as the website's own gate.
 */
const createStandaloneAccessCodeWorkflow = (
  input: CreateStandaloneAccessCodeInput,
  { locale }: { readonly locale: Locale }
) =>
  withAdministrationTransport(
    locale,
    createStandaloneAccessCodeLocally(input).pipe(
      Effect.provide(StandaloneAccessCodeAdministration.Live)
    ),
    (client) =>
      createStandaloneAccessCodeRemotely(client, input).pipe(
        Effect.catchTags({
          CallerUnauthenticated: refusedAdministrator,
          CallerForbidden: refusedAdministrator,
        })
      )
  );

const createStandaloneAccessCodeAction = defineAdministrationAction(
  {
    operation: "access-codes.create-standalone",
    change: (input) =>
      administrationRpcChange("AdminAccess.createStandaloneAccessCode", input),
    schema: createStandaloneAccessCodeInputSchema,
    logInput: false,
    failureCopy: {
      timeout: m.accessCodesActionTimedOut,
      unexpected: m.accessCodesActionFailedUnexpectedly,
    },
    fallback: m.accessCodesCreateFailed,
    capabilities: Layer.empty,
    installed: (input, _context, client) =>
      createStandaloneAccessCodeRemotely(client, input),
    publicFailure: (cause, locale) => {
      if (Predicate.isTagged(cause, "AdministratorUnauthorizedError"))
        return m.accessCodesAuthenticationRequired({}, { locale });
      // The backend's answer for what fails here as a server defect.
      if (Predicate.isTagged(cause, "StandaloneAccessCodeUnavailable"))
        return m.accessCodesActionFailedUnexpectedly({}, { locale });
      return undefined;
    },
  },
  createStandaloneAccessCodeWorkflow
);

export const createStandaloneAccessCode: typeof createStandaloneAccessCodeAction =
  async (...args: Parameters<typeof createStandaloneAccessCodeAction>) => {
    "use server";
    return await createStandaloneAccessCodeAction(...args);
  };
