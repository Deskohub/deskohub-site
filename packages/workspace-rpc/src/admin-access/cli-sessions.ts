import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "../cache-tags";
import { CallerContext, RequireAdministrator } from "../caller";
import { cliSessionLifetimeSchema } from "./cli-session-lifetime";

// The Admin CLI wire schemas, mirrored so this contract bundles without the
// admin API package; the brands match, so values pass between the two.
const base64UrlSecret = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)
);
const uuid = Schema.String.check(
  Schema.isPattern(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  )
);
const CliAuthenticationCode = base64UrlSecret
  .pipe(Schema.brand("CliAuthenticationCode"))
  .annotate({ identifier: "CliAuthenticationCode", credential: true });
const CliSessionId = uuid.pipe(Schema.brand("CliSessionId"));
const CliClientName = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(80)
);
const CliBuildTarget = Schema.Literals([
  "development",
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64-baseline",
]);
const CliSession = Schema.Struct({
  id: CliSessionId,
  approvedBy: Schema.NullOr(
    Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(80)).pipe(
      Schema.brand("AdministrationActorName")
    )
  ),
  approvedByEmail: Schema.NullOr(
    Schema.Trim.check(Schema.isNonEmpty()).pipe(
      Schema.brand("AdministrationActorEmail")
    )
  ),
  clientName: CliClientName,
  cliVersion: Schema.String,
  buildTarget: CliBuildTarget,
  createdAt: Schema.String,
  lastUsedAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
});

/** The Admin CLI storage couldn't serve the operation. */
export class AdminCliUnavailable extends Schema.TaggedError<AdminCliUnavailable>()(
  "AdminCliUnavailable",
  {}
) {}

/**
 * The CLI request can't be approved: it is unknown or expired, or the
 * approving account no longer holds the administrator role.
 */
export class CliApprovalUnavailable extends Schema.TaggedError<CliApprovalUnavailable>()(
  "CliApprovalUnavailable",
  { message: Schema.String }
) {}

/** A waiting CLI's authentication request as the approval page shows it. */
export const CliApprovalRequest = Schema.Struct({
  id: Schema.String,
  clientName: Schema.String,
  cliVersion: Schema.String,
  buildTarget: CliBuildTarget,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  state: Schema.Literals([
    "pending",
    "approved",
    "granted",
    "expired",
    "revoked",
  ]),
});
export type CliApprovalRequest = typeof CliApprovalRequest.Type;

/** One of the administrator's CLI sessions, with its lifecycle. */
export const CliSessionAdministrationItem = Schema.Struct({
  ...CliSession.fields,
  revokedAt: Schema.NullOr(Schema.String),
  status: Schema.Literals(["active", "expired", "revoked"]),
});
export type CliSessionAdministrationItem =
  typeof CliSessionAdministrationItem.Type;

/** The code reaches the backend only in this request body. */
export const DescribeCliApprovalRequest = Schema.Struct({
  code: CliAuthenticationCode,
});

export const ApproveCliAuthenticationRequest = Schema.Struct({
  code: CliAuthenticationCode,
  sessionLifetime: cliSessionLifetimeSchema,
});

export const RevokeCliSessionRequest = Schema.Struct({
  sessionId: CliSessionId,
});

export const RenameCliSessionRequest = Schema.Struct({
  sessionId: CliSessionId,
  clientName: CliClientName,
});

/**
 * The administrator's own Admin CLI sessions and browser approvals.
 * `CallerContext` repeats the merged group's, so the handlers built from
 * this group alone see the caller the gate reads; middleware is a set, so
 * each still runs once.
 */
export class AdminCliSessionRpcs extends RpcGroup.make(
  Rpc.make("AdminCli.describeApproval", {
    payload: DescribeCliApprovalRequest,
    success: Schema.Struct({
      administratorEmail: Schema.String,
      request: Schema.NullOr(CliApprovalRequest),
    }),
    error: AdminCliUnavailable,
  }),
  Rpc.make("AdminCli.approveAuthentication", {
    payload: ApproveCliAuthenticationRequest,
    success: Mutation(CliApprovalRequest),
    error: Schema.Union([AdminCliUnavailable, CliApprovalUnavailable]),
  }),
  Rpc.make("AdminCli.listSessions", {
    success: Schema.Struct({
      administratorEmail: Schema.String,
      sessions: Schema.Array(CliSessionAdministrationItem),
    }),
    error: AdminCliUnavailable,
  }),
  Rpc.make("AdminCli.revokeSession", {
    payload: RevokeCliSessionRequest,
    success: Mutation(Schema.Struct({ revoked: Schema.Boolean })),
    error: AdminCliUnavailable,
  }),
  Rpc.make("AdminCli.renameSession", {
    payload: RenameCliSessionRequest,
    success: Mutation(Schema.Struct({ renamed: Schema.Boolean })),
    error: AdminCliUnavailable,
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
