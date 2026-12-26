import {
  AdministrationStandaloneAccessCodeAttemptId,
  AdministrationStandaloneAccessCodeCleanupTarget,
  AdministrationStandaloneAccessCodeCreateInput,
  AdministrationStandaloneAccessCodeCreationOutcome,
} from "@deskohub/workspace-admin-api/standalone-access-codes";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "../cache-tags";
import { CallerContext, RequireAdministrator } from "../caller";

/**
 * The standalone access-code service couldn't answer: its attempt log or
 * the outcome it reached could not be read back.
 */
export class StandaloneAccessCodeUnavailable extends Schema.TaggedError<StandaloneAccessCodeUnavailable>()(
  "StandaloneAccessCodeUnavailable",
  {}
) {}

export const CreateStandaloneAccessCodeRequest = Schema.Struct({
  attemptId: AdministrationStandaloneAccessCodeAttemptId,
  // The service checks the window's length, so the fields come without it.
  ...AdministrationStandaloneAccessCodeCreateInput.fields,
  providerCredentialRemovedAttemptId: Schema.optionalKey(
    AdministrationStandaloneAccessCodeAttemptId
  ),
});

const TargetBearingFailure = (outcome: "ambiguous" | "cleanup-required") =>
  Schema.Struct({
    outcome: Schema.Literal(outcome),
    cleanupTarget: AdministrationStandaloneAccessCodeCleanupTarget,
  });

const TargetFreeFailure = Schema.Struct({
  outcome: Schema.Literals([
    "rejected",
    "in-progress",
    "unavailable",
    "reconciled",
  ]),
});

/**
 * A creation attempt that did not issue a code. Target-bearing outcomes name
 * the exact earlier attempt the operator must clean up at the lock.
 */
export const StandaloneAccessCodeCreationFailure = Schema.Union([
  TargetBearingFailure("ambiguous"),
  TargetBearingFailure("cleanup-required"),
  TargetFreeFailure,
]);

/** The issued code, or the attempt's failure, as plain transportable data. */
export const CreateStandaloneAccessCodeResponse = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("succeeded"),
    outcome: AdministrationStandaloneAccessCodeCreationOutcome,
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    outcome: StandaloneAccessCodeCreationFailure,
  }),
]);

/** Door codes an administrator issues outside a reservation. */
export class StandaloneAccessCodeRpcs extends RpcGroup.make(
  Rpc.make("AdminAccess.createStandaloneAccessCode", {
    payload: CreateStandaloneAccessCodeRequest,
    success: Mutation(CreateStandaloneAccessCodeResponse),
    error: StandaloneAccessCodeUnavailable,
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
