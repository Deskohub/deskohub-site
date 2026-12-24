import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Temporal } from "@js-temporal/polyfill";
import { Context, Effect, Option, Schema, Struct } from "effect";
import type { HttpMethod } from "effect/http";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
} from "effect/http-api";
import { administrationInputParseOptions } from "./administration-input-parse-options";
import {
  AdministrationOperationBehavior,
  AdministrationOperationVariants,
  CliOnly,
  destructiveOperation,
  dryRunPreview,
  readOperation,
  readPreview,
  readPreviewWithArguments,
  writeOperation,
} from "./administration-operation";
import { administrationSources } from "./administration-source";
import { administrationCalendarDate } from "./calendar-date";
import {
  DhwVersion,
  MinimumDhwVersion,
  OutdatedDhwRefusal,
} from "./dhw-version";
import {
  AdministrationReservationAuditPage,
  AdministrationReservationAuditQuery,
} from "./reservation-audit";
import { fieldWithDefault, nullableField } from "./response-fields";
import { WORKSPACE_SITE_TIME_ZONE } from "./site-time-zone";

export const WORKSPACE_ADMIN_API_VERSION = "v1" as const;

const base64UrlSecretSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)
);

const uuidSchema = Schema.String.check(
  Schema.isPattern(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  )
);

export const CliAuthenticationCode = base64UrlSecretSchema
  .pipe(Schema.brand("CliAuthenticationCode"))
  .annotate({ identifier: "CliAuthenticationCode", credential: true });
export type CliAuthenticationCode = typeof CliAuthenticationCode.Type;

export const CliAuthenticationVerifier = base64UrlSecretSchema
  .pipe(Schema.brand("CliAuthenticationVerifier"))
  .annotate({ identifier: "CliAuthenticationVerifier", credential: true });
export type CliAuthenticationVerifier = typeof CliAuthenticationVerifier.Type;

export const CliAuthenticationChallenge = base64UrlSecretSchema
  .pipe(Schema.brand("CliAuthenticationChallenge"))
  .annotate({ identifier: "CliAuthenticationChallenge" });
export type CliAuthenticationChallenge = typeof CliAuthenticationChallenge.Type;

export const CliGrantToken = base64UrlSecretSchema
  .pipe(Schema.brand("CliGrantToken"))
  .annotate({ identifier: "CliGrantToken", credential: true });
export type CliGrantToken = typeof CliGrantToken.Type;

export const CliAccessToken = base64UrlSecretSchema
  .pipe(Schema.brand("CliAccessToken"))
  .annotate({ identifier: "CliAccessToken", credential: true });
export type CliAccessToken = typeof CliAccessToken.Type;

export const CliSessionId = uuidSchema
  .pipe(Schema.brand("CliSessionId"))
  .annotate({ identifier: "CliSessionId" });
export type CliSessionId = typeof CliSessionId.Type;

export const AdministrationAssistantConnectionId = uuidSchema
  .pipe(Schema.brand("AdministrationAssistantConnectionId"))
  .annotate({
    identifier: "AdministrationAssistantConnectionId",
    description:
      "An administrator's connection of one AI assistant (OAuth client).",
  });
export type AdministrationAssistantConnectionId =
  typeof AdministrationAssistantConnectionId.Type;

export const CliMutationRequestId = uuidSchema
  .pipe(Schema.brand("CliMutationRequestId"))
  .annotate({ identifier: "CliMutationRequestId", changeKey: true });
export type CliMutationRequestId = typeof CliMutationRequestId.Type;

export const AdministrationStandaloneAccessCodeAttemptId = uuidSchema
  .pipe(Schema.brand("StandaloneAccessCodeAttemptId"))
  .annotate({
    identifier: "AdministrationStandaloneAccessCodeAttemptId",
    description:
      "Client-supplied identifier that keeps standalone access-code creation idempotent across retries.",
  });
export type AdministrationStandaloneAccessCodeAttemptId =
  typeof AdministrationStandaloneAccessCodeAttemptId.Type;

export const AdministrationStandaloneAccessCodeName = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(60)
)
  .pipe(Schema.brand("StandaloneAccessCodeName"))
  .annotate({
    identifier: "AdministrationStandaloneAccessCodeName",
    description:
      "Trimmed access label of at most 60 characters, matching the lock provider's access-name bound.",
  });
export type AdministrationStandaloneAccessCodeName =
  typeof AdministrationStandaloneAccessCodeName.Type;

export const AdministrationStandaloneAccessCodeCleanupTarget = Schema.Struct({
  attemptId: AdministrationStandaloneAccessCodeAttemptId,
  name: AdministrationStandaloneAccessCodeName,
}).annotate({
  identifier: "AdministrationStandaloneAccessCodeCleanupTarget",
  description:
    "The single ambiguous standalone access-code creation attempt the operator must inspect in the lock provider, identified by attempt id and stored access-code name; a later confirmation names this exact attempt.",
});
export type AdministrationStandaloneAccessCodeCleanupTarget =
  typeof AdministrationStandaloneAccessCodeCleanupTarget.Type;

export const AdministrationLegacyUsername = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(80)
)
  .pipe(Schema.brand("AdministrationLegacyUsername"))
  .annotate({
    identifier: "AdministrationLegacyUsername",
    description:
      "Basic-auth username an administrator used before administrator accounts; only records written before then carry it.",
  });
export type AdministrationLegacyUsername =
  typeof AdministrationLegacyUsername.Type;

export const AdministrationActorEmail = Schema.Trim.check(Schema.isNonEmpty())
  .pipe(Schema.brand("AdministrationActorEmail"))
  .annotate({
    identifier: "AdministrationActorEmail",
    description:
      "Login email of the administrator account that approved or performed an action, as it was at that time.",
  });
export type AdministrationActorEmail = typeof AdministrationActorEmail.Type;

const maxActorNameLength = 80;

export const AdministrationActorName = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(maxActorNameLength)
)
  .pipe(Schema.brand("AdministrationActorName"))
  .annotate({
    identifier: "AdministrationActorName",
    description:
      "Short name of the administrator that approved an action: the account email, shortened to 80 characters, or the Basic-auth username from servers that predate administrator accounts.",
  });
export type AdministrationActorName = typeof AdministrationActorName.Type;

/** The account email as an actor name, ending in an ellipsis when too long. */
export const toAdministrationActorName = (email: AdministrationActorEmail) =>
  AdministrationActorName.make(
    email.length <= maxActorNameLength
      ? email
      : `${email.slice(0, maxActorNameLength - 1).replace(/[\uD800-\uDBFF]$/, "")}…`
  );

export const CLI_BUILD_TARGETS = [
  "development",
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64-baseline",
] as const;

export const CliBuildTarget = Schema.Literals(CLI_BUILD_TARGETS);
export type CliBuildTarget = typeof CliBuildTarget.Type;

export const CliClientName = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(80)
);
export type CliClientName = typeof CliClientName.Type;

export const AdminCliInfo = Schema.Struct({
  apiVersion: Schema.Literal(WORKSPACE_ADMIN_API_VERSION),
  service: Schema.Literal("deskohub-workspace"),
  /**
   * The oldest `dhw` each restricted operation accepts, keyed by
   * `<group>.<endpoint>`, for diagnostics. Older servers omit it.
   */
  minimumDhwVersions: Schema.Record(Schema.String, DhwVersion).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed({}))
  ),
});
export type AdminCliInfo = typeof AdminCliInfo.Type;

export const StartCliAuthentication = Schema.Struct({
  challenge: CliAuthenticationChallenge,
  clientName: CliClientName,
  cliVersion: Schema.String.check(Schema.isMinLength(1)).check(
    Schema.isMaxLength(32)
  ),
  buildTarget: CliBuildTarget,
});
export type StartCliAuthentication = typeof StartCliAuthentication.Type;

export const StartedCliAuthentication = Schema.Struct({
  code: CliAuthenticationCode,
  approvalPath: Schema.String,
  expiresAt: Schema.String,
}).pipe(HttpApiSchema.status("Created"));
export type StartedCliAuthentication = typeof StartedCliAuthentication.Type;

const PendingCliAuthentication = Schema.Struct({
  authStatus: Schema.Literal("pending"),
  expiresAt: Schema.String,
});

const ApprovedCliAuthentication = Schema.Struct({
  authStatus: Schema.Literal("approved"),
  grantToken: CliGrantToken,
  expiresAt: Schema.String,
});

const GrantedCliAuthentication = Schema.Struct({
  authStatus: Schema.Literal("granted"),
});

const ExpiredCliAuthentication = Schema.Struct({
  authStatus: Schema.Literal("expired"),
});

const RevokedCliAuthentication = Schema.Struct({
  authStatus: Schema.Literal("revoked"),
});

export const CliAuthenticationStatus = Schema.Union([
  PendingCliAuthentication,
  ApprovedCliAuthentication,
  GrantedCliAuthentication,
  ExpiredCliAuthentication,
  RevokedCliAuthentication,
]);
export type CliAuthenticationStatus = typeof CliAuthenticationStatus.Type;

export const ExchangeCliGrant = Schema.Struct({
  code: CliAuthenticationCode,
  grantToken: CliGrantToken,
  verifier: CliAuthenticationVerifier,
});
export type ExchangeCliGrant = typeof ExchangeCliGrant.Type;

export const CliSession = Schema.Struct({
  id: CliSessionId,
  /**
   * Released dhw versions cap the approver at 80 characters and read null as a
   * legacy session, so this stays a short name.
   */
  approvedBy: Schema.NullOr(AdministrationActorName).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  /** Null only from servers that predate administrator accounts. */
  approvedByEmail: Schema.NullOr(AdministrationActorEmail).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  clientName: CliClientName,
  cliVersion: Schema.String,
  buildTarget: CliBuildTarget,
  createdAt: Schema.String,
  lastUsedAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
});
export type CliSession = typeof CliSession.Type;

export class CurrentCliSession extends Context.Service<
  CurrentCliSession,
  CliSession
>()("@deskohub/workspace-admin-api/CurrentCliSession") {}

export const GrantedCliSession = Schema.Struct({
  accessToken: CliAccessToken,
  session: CliSession,
}).pipe(HttpApiSchema.status("Created"));
export type GrantedCliSession = typeof GrantedCliSession.Type;

export class CliGrantRejected extends Schema.TaggedError<CliGrantRejected>()(
  "CliGrantRejected",
  { message: Schema.String }
) {
  static schema = this.pipe(HttpApiSchema.status("Unauthorized"));
}

export class CliAuthenticationRateLimited extends Schema.TaggedError<CliAuthenticationRateLimited>()(
  "CliAuthenticationRateLimited",
  { message: Schema.String }
) {
  static schema = this.pipe(HttpApiSchema.status("TooManyRequests"));
}

export class CliSessionUnauthorized extends Schema.TaggedError<CliSessionUnauthorized>()(
  "CliSessionUnauthorized",
  { message: Schema.String }
) {
  static schema = this.pipe(HttpApiSchema.status("Unauthorized"));
}

/**
 * A stable error code, when the failure has one: the campaign port's, or an
 * invoice cancellation or archive refusal's. Older servers omit it.
 */
const cliErrorCode = Schema.optionalKey(Schema.String);

export class CliServiceUnavailable extends Schema.TaggedError<CliServiceUnavailable>()(
  "CliServiceUnavailable",
  { message: Schema.String, code: cliErrorCode }
) {
  static schema = this.pipe(HttpApiSchema.status("ServiceUnavailable"));
}

export class CliResourceNotFound extends Schema.TaggedError<CliResourceNotFound>()(
  "CliResourceNotFound",
  { message: Schema.String, code: cliErrorCode }
) {
  static schema = this.pipe(HttpApiSchema.status("NotFound"));
}

/** Request content the server can't accept, such as an unparsable body. */
export class CliInputInvalid extends Schema.TaggedError<CliInputInvalid>()(
  "CliInputInvalid",
  { message: Schema.String, code: cliErrorCode }
) {
  static schema = this.pipe(HttpApiSchema.status("BadRequest"));
}

export class CliMutationRejected extends Schema.TaggedError<CliMutationRejected>()(
  "CliMutationRejected",
  { message: Schema.String, code: cliErrorCode }
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

export class CliMutationInProgress extends Schema.TaggedError<CliMutationInProgress>()(
  "CliMutationInProgress",
  {
    message: Schema.String,
    requestId: CliMutationRequestId,
  }
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

export class CliMutationUncertain extends Schema.TaggedError<CliMutationUncertain>()(
  "CliMutationUncertain",
  { message: Schema.String }
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

export class CliStandaloneAccessCodeCleanupRequired extends Schema.TaggedError<CliStandaloneAccessCodeCleanupRequired>()(
  "CliStandaloneAccessCodeCleanupRequired",
  {
    message: Schema.String,
    cleanupTarget: AdministrationStandaloneAccessCodeCleanupTarget,
  }
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

export class CliStandaloneAccessCodeReconciled extends Schema.TaggedError<CliStandaloneAccessCodeReconciled>()(
  "CliStandaloneAccessCodeReconciled",
  { message: Schema.String }
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

export class CliBearerAuthentication extends HttpApiMiddleware.Service<
  CliBearerAuthentication,
  { provides: CurrentCliSession }
>()("@deskohub/workspace-admin-api/CliBearerAuthentication", {
  error: [CliSessionUnauthorized.schema, CliServiceUnavailable.schema],
  security: { bearer: HttpApiSecurity.bearer },
}) {}

/**
 * Rejects a `dhw` older than the operation's `MinimumDhwVersion` with the
 * error its `OutdatedDhwRefusal` names. The operation must have declared
 * that error since its first release, so released binaries decode and print
 * the rejection.
 */
export class CliClientCompatibility extends HttpApiMiddleware.Service<CliClientCompatibility>()(
  "@deskohub/workspace-admin-api/CliClientCompatibility",
  { error: [CliInputInvalid.schema, CliServiceUnavailable.schema] }
) {}

/**
 * A Workspace account id, as Better Auth assigns it. It carries the
 * Workspace's `CustomerAccountId` brand, so either side's ids pass unchanged.
 */
export const AdministrationAccountId = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(255)
)
  .pipe(Schema.brand("CustomerAccountId"))
  .annotate({
    identifier: "AdministrationAccountId",
    description: "Opaque Workspace account identifier.",
  });
export type AdministrationAccountId = typeof AdministrationAccountId.Type;

/**
 * The account an administrator acts as, with its login email at the time, so
 * provenance stays readable after the account is deleted.
 */
export type AdministratorActor = {
  readonly accountId: AdministrationAccountId;
  readonly email: string;
};

/**
 * How an administrator reached an administration operation: the Admin UI, a
 * `dhw` session, or an AI assistant the administrator connected, identified
 * by its OAuth client. Only the latter two reach the administration API.
 */
export type AdministrationChannel =
  | {
      readonly _tag: "AdminUi";
    }
  | {
      readonly _tag: "CliSession";
      readonly sessionId: CliSessionId;
    }
  | {
      readonly _tag: "AssistantConnection";
      readonly connectionId: AdministrationAssistantConnectionId;
      readonly oauthClientId: string;
    };

/**
 * Who calls an administration operation and through which channel. Handlers
 * take the actor for provenance and the channel for request scoping, and
 * never from request input.
 */
export class CurrentAdministrationCaller extends Context.Service<
  CurrentAdministrationCaller,
  {
    readonly actor: AdministratorActor;
    readonly channel: AdministrationChannel;
  }
>()("@deskohub/workspace-admin-api/CurrentAdministrationCaller") {}

/**
 * Authenticates an administration operation's bearer and provides its
 * caller. The bearer and the errors match `CliBearerAuthentication`, so
 * released `dhw` binaries call and decode it unchanged.
 */
export class AdministrationAuthentication extends HttpApiMiddleware.Service<
  AdministrationAuthentication,
  { provides: CurrentAdministrationCaller }
>()("@deskohub/workspace-admin-api/AdministrationAuthentication", {
  error: [CliSessionUnauthorized.schema, CliServiceUnavailable.schema],
  security: { bearer: HttpApiSecurity.bearer },
}) {}

/**
 * Records each `write` and `destructive` operation with its caller and
 * outcome. `administrationOperationGroup` runs it inside
 * `AdministrationAuthentication`, so it sees the caller. It fails with
 * `CliServiceUnavailable`, which every authenticated endpoint already
 * declares, when it can't record the call before the operation runs.
 */
export class AdministrationActionRecord extends HttpApiMiddleware.Service<
  AdministrationActionRecord,
  { requires: CurrentAdministrationCaller }
>()("@deskohub/workspace-admin-api/AdministrationActionRecord", {
  error: CliServiceUnavailable.schema,
}) {}

/**
 * Requires `minimum` of the calling `dhw` on an endpoint, refusing an older
 * one after authentication with `refusal`, or `OutdatedDhwRefusal`'s
 * default. An endpoint that gains a minimum after release refuses with
 * `CliServiceUnavailable` unless it declared `CliInputInvalid` from the start.
 */
export const requiresDhw =
  (minimum: DhwVersion, refusal?: (typeof OutdatedDhwRefusal)["Service"]) =>
  <
    Identifier extends string,
    Method extends HttpMethod.HttpMethod,
    Path extends string,
    Params extends Schema.Top,
    Query extends Schema.Top,
    Payload extends Schema.Top,
    Headers extends Schema.Top,
    Success extends Schema.Top,
    Failure extends Schema.Top,
    Middleware,
    MiddlewareServices,
  >(
    endpoint: HttpApiEndpoint.HttpApiEndpoint<
      Identifier,
      Method,
      Path,
      Params,
      Query,
      Payload,
      Headers,
      Success,
      Failure,
      Middleware,
      MiddlewareServices
    >
  ) => {
    const required = endpoint
      .annotate(MinimumDhwVersion, Option.some(minimum))
      .middleware(CliClientCompatibility);
    return refusal === undefined
      ? required
      : required.annotate(OutdatedDhwRefusal, refusal);
  };

const administrationOperationPrefix = "/api/v1/cli";

/**
 * Throws when an endpoint can't be an administration operation in its group:
 * it is CLI-only, or the group and the endpoint disagree on who checks the
 * minimum `dhw`.
 */
const assertAdministrationOperationEndpoint = (
  declared: Pick<HttpApiGroup.Top, "identifier" | "annotations">,
  endpoint: HttpApiEndpoint.Top,
  checksFirst: boolean
) => {
  const reference = `${declared.identifier}.${endpoint.identifier}`;
  const middlewares: ReadonlySet<unknown> = endpoint.middlewares;
  const checksOwn = middlewares.has(CliClientCompatibility);
  const annotations = Context.merge(declared.annotations, endpoint.annotations);
  const minimum = Context.get(annotations, MinimumDhwVersion);
  if (Option.isSome(Context.getOption(annotations, CliOnly))) {
    throw new Error(
      `${reference} is CLI-only and can't be an administration operation.`
    );
  }
  if (checksFirst && checksOwn) {
    throw new Error(
      `${reference} checks its dhw version after authentication in a group that checks it first.`
    );
  }
  if (!checksFirst && !checksOwn && Option.isSome(minimum)) {
    throw new Error(
      `${reference} requires a minimum dhw that nothing checks; declare it with requiresDhw.`
    );
  }
};

/**
 * Checks each endpoint of `group` can be an administration operation, then
 * records each change and runs it as the authenticated administrator's.
 */
const authenticatedOperationGroup = <
  Id extends string,
  Endpoints extends HttpApiEndpoint.Constraint,
  TopLevel extends boolean,
>(
  group: HttpApiGroup.HttpApiGroup<Id, Endpoints, TopLevel>,
  checksFirst: boolean
) => {
  const declared: unknown = group;
  if (!HttpApiGroup.isHttpApiGroup(declared)) {
    throw new Error(`${group.identifier} isn't an HttpApiGroup.`);
  }
  for (const endpoint of Object.values(declared.endpoints)) {
    assertAdministrationOperationEndpoint(group, endpoint, checksFirst);
  }
  // Each middleware added later runs outside the earlier ones.
  return group
    .middleware(AdministrationActionRecord)
    .middleware(AdministrationAuthentication);
};

/**
 * `group` served as administration operations under `/api/v1/cli`: each runs
 * as the authenticated administrator's, and each change is recorded. Add
 * every endpoint before declaring the group, since later ones get neither.
 * Throws on a CLI-only endpoint, which the CLI authenticates itself, on an
 * endpoint whose minimum `dhw` nothing checks, and on one that checks its
 * own in a group that checks every endpoint's first.
 */
export const administrationOperationGroup = <
  Id extends string,
  Endpoints extends HttpApiEndpoint.Constraint,
  TopLevel extends boolean,
>(
  group: HttpApiGroup.HttpApiGroup<Id, Endpoints, TopLevel>
) =>
  authenticatedOperationGroup(group, false).prefix(
    administrationOperationPrefix
  );

/**
 * `administrationOperationGroup` refusing a `dhw` older than an endpoint's
 * `MinimumDhwVersion` on every endpoint before reading its session, in
 * place of `requiresDhw`.
 */
export const administrationOperationGroupCheckingDhwFirst = <
  Id extends string,
  Endpoints extends HttpApiEndpoint.Constraint,
  TopLevel extends boolean,
>(
  group: HttpApiGroup.HttpApiGroup<Id, Endpoints, TopLevel>
) =>
  authenticatedOperationGroup(group, true)
    .middleware(CliClientCompatibility)
    .prefix(administrationOperationPrefix);

export const AdministrationOverviewMetric = Schema.Struct({
  completed: Schema.Number,
  unavailable: Schema.Boolean,
  value: Schema.Number,
});
export type AdministrationOverviewMetric =
  typeof AdministrationOverviewMetric.Type;

/** A count the overview reports, or `unavailable` when it couldn't. */
export const AdministrationOverviewCount = Schema.Struct({
  unavailable: Schema.Boolean,
  value: Schema.Number,
});
export type AdministrationOverviewCount =
  typeof AdministrationOverviewCount.Type;

export const AdministrationReservationSort = Schema.Literals([
  "created",
  "date",
  "reservation",
  "status",
]);
export type AdministrationReservationSort =
  typeof AdministrationReservationSort.Type;

export const AdministrationReservationSortDirection = Schema.Literals([
  "asc",
  "desc",
]);
export type AdministrationReservationSortDirection =
  typeof AdministrationReservationSortDirection.Type;

export const AdministrationReservationStatusGroup = Schema.Literals([
  "attention",
  "in_progress",
  "complete",
  "cancelled",
]);
export type AdministrationReservationStatusGroup =
  typeof AdministrationReservationStatusGroup.Type;

export const AdministrationWorkspaceReservationId = Schema.NonEmptyString.pipe(
  Schema.brand("WorkspaceReservationId")
).annotate({
  identifier: "WorkspaceReservationId",
  description: "Opaque identifier for a persisted Workspace reservation.",
});
export type AdministrationWorkspaceReservationId =
  typeof AdministrationWorkspaceReservationId.Type;

export const AdministrationPaymentAttemptId = Schema.NonEmptyString.pipe(
  Schema.brand("PaymentAttemptId")
).annotate({
  identifier: "PaymentAttemptId",
  description: "Opaque identifier for a persisted payment attempt.",
});
export type AdministrationPaymentAttemptId =
  typeof AdministrationPaymentAttemptId.Type;

export const AdministrationPassId = Schema.String.check(Schema.isUUID())
  .pipe(Schema.brand("OrderId"))
  .annotate({
    identifier: "AdministrationPassId",
    description: "Identifier of a pass and of the order that bought it.",
  });
export type AdministrationPassId = typeof AdministrationPassId.Type;

export const AdministrationNexiOrderId = Schema.NonEmptyString.pipe(
  Schema.brand("NexiOrderId")
).annotate({
  identifier: "NexiOrderId",
  description: "Opaque order identifier assigned by Nexi.",
});
export type AdministrationNexiOrderId = typeof AdministrationNexiOrderId.Type;

export const AdministrationNexiOperationId = Schema.NonEmptyString.pipe(
  Schema.brand("NexiOperationId")
).annotate({
  identifier: "NexiOperationId",
  description: "Opaque payment-operation identifier assigned by Nexi.",
});
export type AdministrationNexiOperationId =
  typeof AdministrationNexiOperationId.Type;

export const AdministrationDotyposCustomerId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposCustomerId")
).annotate({
  identifier: "DotyposCustomerId",
  description: "Opaque customer identifier assigned by Dotypos.",
});
export type AdministrationDotyposCustomerId =
  typeof AdministrationDotyposCustomerId.Type;

export const AdministrationDotyposReservationId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposReservationId")
).annotate({
  identifier: "DotyposReservationId",
  description: "Opaque reservation identifier assigned by Dotypos.",
});
export type AdministrationDotyposReservationId =
  typeof AdministrationDotyposReservationId.Type;

export const AdministrationDotyposTableId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposTableId")
).annotate({
  identifier: "DotyposTableId",
  description: "Opaque table identifier assigned by Dotypos.",
});
export type AdministrationDotyposTableId =
  typeof AdministrationDotyposTableId.Type;

export const AdministrationDotyposDiscountGroupId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposDiscountGroupId")
).annotate({
  identifier: "DotyposDiscountGroupId",
  description: "Opaque discount-group identifier assigned by Dotypos.",
});
export type AdministrationDotyposDiscountGroupId =
  typeof AdministrationDotyposDiscountGroupId.Type;

export const AdministrationDiscountApplicationId = Schema.NonEmptyString.pipe(
  Schema.brand("DiscountApplicationId")
).annotate({
  identifier: "DiscountApplicationId",
  description: "Opaque identifier for an immutable discount application.",
});
export type AdministrationDiscountApplicationId =
  typeof AdministrationDiscountApplicationId.Type;

export const AdministrationDiscountCodeClaimId = Schema.NonEmptyString.pipe(
  Schema.brand("DiscountCodeClaimId")
).annotate({
  identifier: "DiscountCodeClaimId",
  description: "Opaque identifier for a discount-code claim lifecycle.",
});
export type AdministrationDiscountCodeClaimId =
  typeof AdministrationDiscountCodeClaimId.Type;

export const AdministrationStoredDiscountId = uuidSchema
  .pipe(Schema.brand("DiscountId"))
  .pipe(Schema.brand("StoredDiscountId"))
  .annotate({ identifier: "StoredDiscountId" });
export type AdministrationStoredDiscountId =
  typeof AdministrationStoredDiscountId.Type;

export const AdministrationDiscountCodeId = Schema.NonEmptyString.pipe(
  Schema.brand("DiscountCodeId")
).annotate({ identifier: "DiscountCodeId" });
export type AdministrationDiscountCodeId =
  typeof AdministrationDiscountCodeId.Type;

export const AdministrationVoucherId = Schema.NonEmptyString.pipe(
  Schema.brand("VoucherId")
).annotate({ identifier: "VoucherId" });
export type AdministrationVoucherId = typeof AdministrationVoucherId.Type;

export const AdministrationVoucherClaimId = Schema.NonEmptyString.pipe(
  Schema.brand("VoucherClaimId")
).annotate({ identifier: "VoucherClaimId" });
export type AdministrationVoucherClaimId =
  typeof AdministrationVoucherClaimId.Type;

export const AdministrationGoogleCalendarEventId = Schema.NonEmptyString.pipe(
  Schema.brand("GoogleCalendarEventId")
).annotate({
  identifier: "GoogleCalendarEventId",
  description: "Opaque event identifier assigned by Google Calendar.",
});
export type AdministrationGoogleCalendarEventId =
  typeof AdministrationGoogleCalendarEventId.Type;

export const AdministrationGoogleCalendarICalUid = Schema.NonEmptyString.pipe(
  Schema.brand("GoogleCalendarICalUid")
).annotate({
  identifier: "GoogleCalendarICalUid",
  description: "iCalendar UID assigned to a Google Calendar event.",
});
export type AdministrationGoogleCalendarICalUid =
  typeof AdministrationGoogleCalendarICalUid.Type;

export const AdministrationInvoiceId = Schema.String.check(Schema.isUUID())
  .pipe(Schema.brand("AdministrationInvoiceId"))
  .annotate({ identifier: "AdministrationInvoiceId" });
export type AdministrationInvoiceId = typeof AdministrationInvoiceId.Type;

const administrationInvoiceText = (maximumLength: number) =>
  Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(maximumLength));

export const AdministrationInvoiceCustomerAddress = Schema.Struct({
  line1: administrationInvoiceText(180),
  line2: Schema.optional(administrationInvoiceText(180)),
  city: administrationInvoiceText(255),
  postalCode: administrationInvoiceText(20),
  country: Schema.Trim.check(Schema.isPattern(/^[A-Z]{2}$/)),
});
export type AdministrationInvoiceCustomerAddress =
  typeof AdministrationInvoiceCustomerAddress.Type;

const administrationInvoiceCustomerContact = {
  email: Schema.Trim.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(255),
    Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
  ),
  phone: Schema.optional(administrationInvoiceText(20)),
  address: AdministrationInvoiceCustomerAddress,
};

export const AdministrationInvoiceCustomerDetails = Schema.Union([
  Schema.Struct({
    ...administrationInvoiceCustomerContact,
    kind: Schema.Literal("person"),
    firstName: administrationInvoiceText(100),
    lastName: administrationInvoiceText(100),
  }),
  Schema.Struct({
    ...administrationInvoiceCustomerContact,
    kind: Schema.Literal("business"),
    companyName: administrationInvoiceText(180),
    companyId: administrationInvoiceText(255),
    vatId: Schema.optional(administrationInvoiceText(255)),
    firstName: Schema.optional(administrationInvoiceText(100)),
    lastName: Schema.optional(administrationInvoiceText(100)),
  }),
]);
export type AdministrationInvoiceCustomerDetails =
  typeof AdministrationInvoiceCustomerDetails.Type;

export const AdministrationInvoiceCustomerInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("existing"),
    customerId: AdministrationDotyposCustomerId,
    details: AdministrationInvoiceCustomerDetails,
  }),
  Schema.Struct({
    kind: Schema.Literal("new"),
    details: AdministrationInvoiceCustomerDetails,
  }),
]);
export type AdministrationInvoiceCustomerInput =
  typeof AdministrationInvoiceCustomerInput.Type;

export const AdministrationInvoiceCreateInput = Schema.Struct({
  /** Chosen by the caller, so a retried creation names the same invoice. */
  invoiceId: AdministrationInvoiceId.annotateKey({ changeKey: true }),
  customer: AdministrationInvoiceCustomerInput,
  locale: Schema.Literals(supportedLocales),
  serviceDate: administrationCalendarDate,
  payment: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("due"),
      date: administrationCalendarDate,
    }),
    Schema.Struct({
      status: Schema.Literal("paid"),
      date: administrationCalendarDate,
    }),
  ]),
  currency: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/)),
  variableSymbol: Schema.optional(
    Schema.Trim.check(Schema.isPattern(/^\d{1,10}$/))
  ),
  lines: Schema.Array(
    Schema.Struct({
      description: administrationInvoiceText(1000),
      price: Schema.Trim.check(Schema.isPattern(/^[+-]?\d+(?:\.\d+)?$/)),
    })
  ).check(Schema.isMinLength(1)),
});
export type AdministrationInvoiceCreateInput =
  typeof AdministrationInvoiceCreateInput.Type;

export const AdministrationInvoiceCreateFileInput = Schema.Struct({
  invoiceId: AdministrationInvoiceCreateInput.fields.invoiceId,
  customer: AdministrationInvoiceCustomerInput,
  locale: AdministrationInvoiceCreateInput.fields.locale,
  serviceDate: administrationCalendarDate,
  payment: AdministrationInvoiceCreateInput.fields.payment,
  currency: AdministrationInvoiceCreateInput.fields.currency,
  variableSymbol: AdministrationInvoiceCreateInput.fields.variableSymbol,
  lines: AdministrationInvoiceCreateInput.fields.lines,
});
export type AdministrationInvoiceCreateFileInput =
  typeof AdministrationInvoiceCreateFileInput.Type;

export const AdministrationInvoiceSort = Schema.Literals([
  "invoiceNumber",
  "issuedAt",
  "customer",
  "total",
  "paymentStatus",
  "source",
  "delivery",
]);
export type AdministrationInvoiceSort = typeof AdministrationInvoiceSort.Type;

export const AdministrationInvoiceQuery = Schema.Struct({
  /** Also list archived (hidden) invoices; the list leaves them out by default. */
  includeArchived: Schema.optional(Schema.Boolean),
  sort: Schema.optional(AdministrationInvoiceSort),
  direction: Schema.optional(AdministrationReservationSortDirection),
  page: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))
  ),
});
export type AdministrationInvoiceQuery = typeof AdministrationInvoiceQuery.Type;

const AdministrationInvoiceDeliveryState = Schema.Literals([
  "missing",
  "processing",
  "accepted",
  "failed",
]);

export const AdministrationInvoicePaymentStatus = Schema.Literals([
  "paid",
  "issued",
  "due",
  "overdue",
]);
export type AdministrationInvoicePaymentStatus =
  typeof AdministrationInvoicePaymentStatus.Type;

/** A cancellation notice's state per audience; `not_owed` until one is claimed. */
const AdministrationInvoiceNoticeState = Schema.Literals([
  "not_owed",
  "processing",
  "accepted",
  "failed",
]);

export const AdministrationInvoiceNotices = Schema.Struct({
  customer: AdministrationInvoiceNoticeState,
  internal: AdministrationInvoiceNoticeState,
  needsAttention: Schema.Boolean,
});
export type AdministrationInvoiceNotices =
  typeof AdministrationInvoiceNotices.Type;

/**
 * Who cancelled an invoice, when, through which channel and why, and the
 * corrective document (credit note) that reverses it.
 */
export const AdministrationInvoiceCancellation = Schema.Struct({
  cancelledAt: Schema.String,
  cause: Schema.Literals(["invoice_cancellation", "reservation_cancellation"]),
  source: Schema.Literals(administrationSources),
  /** The administrator's login email when they cancelled. */
  actor: Schema.String,
  correctiveDocumentNumber: Schema.String,
  correctiveDocumentIssuedAt: Schema.String,
  /** Unprefixed; the proxy opens it in the operator's language. */
  correctiveDocumentPdfUrl: Schema.String,
  notices: AdministrationInvoiceNotices,
});
export type AdministrationInvoiceCancellation =
  typeof AdministrationInvoiceCancellation.Type;

/** The products a pass purchase sells. */
export const AdministrationPassProduct = Schema.Literals([
  "entry-pack",
  "unlimited",
]);
export type AdministrationPassProduct = typeof AdministrationPassProduct.Type;

/** What cancelling a live invoice would do; the server rechecks it. */
export const AdministrationInvoiceCancellationPlan = Schema.Struct({
  /** `owed`: the invoice was sent to the customer, who gets a cancellation notice. */
  customerNotice: Schema.Literals(["owed", "not_owed"]),
  /**
   * `cancels_reservation`: the invoice bills a live reservation, which is
   * cancelled with it; `cancellation_in_progress` refuses until that ends.
   */
  reservation: Schema.Literals([
    "none",
    "cancels_reservation",
    "already_cancelled",
    "cancellation_in_progress",
  ]),
  /** The active pass the invoice bills. Null otherwise, and from servers that predate it. */
  passStaysActive: nullableField(AdministrationPassProduct).annotate({
    description:
      "Warn before cancelling when set: the invoice bills this active pass, which stays active, and the pass can't be invoiced again automatically.",
  }),
});
export type AdministrationInvoiceCancellationPlan =
  typeof AdministrationInvoiceCancellationPlan.Type;

export const AdministrationInvoiceListItem = Schema.Struct({
  id: AdministrationInvoiceId,
  invoiceNumber: Schema.String,
  issuedAt: Schema.String,
  customerId: Schema.NullOr(AdministrationDotyposCustomerId).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  customerName: Schema.String,
  reservationId: Schema.NullOr(AdministrationWorkspaceReservationId).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  total: Schema.String,
  currency: Schema.String,
  paymentStatus: AdministrationInvoicePaymentStatus,
  source: Schema.Literals([
    "reservation-request",
    "post-order-link",
    ...administrationSources,
    "legacy",
  ]),
  /**
   * Released `dhw` versions decode `source` as a closed list, so a pass
   * purchase reads `legacy` there. Null from servers that predate it.
   */
  passProduct: nullableField(AdministrationPassProduct).annotate({
    description:
      "The pass the invoice was issued for. When set, the invoice's source is that pass purchase, even though source reads legacy.",
  }),
  actor: Schema.NullOr(Schema.String),
  delivery: Schema.Struct({
    customer: AdministrationInvoiceDeliveryState,
    internal: AdministrationInvoiceDeliveryState,
  }),
  needsAttention: Schema.Boolean,
  /** Null while the invoice is live, and from servers that predate cancellation. */
  cancellation: nullableField(AdministrationInvoiceCancellation),
  /** When the cancelled invoice was hidden from the Admin UI list. */
  archivedAt: nullableField(Schema.String),
  /** The cancelled invoice of the same reservation that this one replaces. */
  replacesInvoiceId: nullableField(AdministrationInvoiceId),
  /** The invoice that replaced this cancelled one. */
  replacedByInvoiceId: nullableField(AdministrationInvoiceId),
});
export type AdministrationInvoiceListItem =
  typeof AdministrationInvoiceListItem.Type;

export const AdministrationInvoicePage = Schema.Struct({
  items: Schema.Array(AdministrationInvoiceListItem),
  total: Schema.Number,
  page: Schema.Number,
  pageSize: Schema.Number,
  pageCount: Schema.Number,
});
export type AdministrationInvoicePage = typeof AdministrationInvoicePage.Type;

const AdministrationInvoiceBuyer = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("person"),
    legalName: Schema.String,
    address: AdministrationInvoiceCustomerAddress,
  }),
  Schema.Struct({
    kind: Schema.Literal("business"),
    legalName: Schema.String,
    companyId: Schema.String,
    vatId: Schema.optional(Schema.String),
    address: AdministrationInvoiceCustomerAddress,
  }),
]);

export const AdministrationInvoiceDetail = Schema.Struct({
  ...AdministrationInvoiceListItem.fields,
  locale: Schema.Literals(supportedLocales),
  serviceDate: Schema.NullOr(administrationCalendarDate),
  dueDate: Schema.NullOr(administrationCalendarDate),
  paidOn: Schema.NullOr(administrationCalendarDate),
  variableSymbol: Schema.NullOr(Schema.String),
  lines: Schema.Array(
    Schema.Struct({ description: Schema.String, price: Schema.String })
  ),
  buyer: AdministrationInvoiceBuyer,
  pdfUrl: Schema.String,
  /** Null once the invoice is cancelled, and from servers that predate cancellation. */
  cancellationPlan: nullableField(AdministrationInvoiceCancellationPlan),
});
export type AdministrationInvoiceDetail =
  typeof AdministrationInvoiceDetail.Type;

export const AdministrationInvoiceCreateResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  invoiceNumber: Schema.String,
  changed: Schema.Boolean,
  needsAttention: Schema.Boolean,
}).pipe(HttpApiSchema.status("Created"));
export type AdministrationInvoiceCreateResult =
  typeof AdministrationInvoiceCreateResult.Type;

export const AdministrationInvoiceRetryResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  changed: Schema.Boolean,
  needsAttention: Schema.Boolean,
  /**
   * Set when the invoice is cancelled: its cancellation notices were retried
   * instead of the invoice email. Null when the invoice email was retried,
   * and from servers that predate cancellation.
   */
  notices: nullableField(AdministrationInvoiceNotices),
});
export type AdministrationInvoiceRetryResult =
  typeof AdministrationInvoiceRetryResult.Type;

/**
 * Cancels an invoice. `confirmedCustomerNotice` confirms the notice the plan
 * showed. An invoice billing a live reservation also needs `reservation`: the
 * choice a reservation cancellation takes, and both are cancelled together.
 */
export const AdministrationInvoiceCancellationInput = Schema.Struct({
  confirmedCustomerNotice: Schema.Boolean,
  reservation: Schema.optionalKey(
    Schema.Struct({
      sendCancellationEmail: Schema.Boolean,
    })
  ),
});
export type AdministrationInvoiceCancellationInput =
  typeof AdministrationInvoiceCancellationInput.Type;

export const AdministrationInvoiceCancellationResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  outcome: Schema.Literals(["cancelled", "already_cancelled"]),
  cancellation: AdministrationInvoiceCancellation,
  /** Set when the invoice's reservation was cancelled with it. */
  reservation: nullableField(
    Schema.Struct({
      reservationId: AdministrationWorkspaceReservationId,
      outcome: Schema.Literals(["cancelled", "already_cancelled"]),
      email: Schema.Literals(["not_requested", "sent", "failed"]),
    })
  ),
});
export type AdministrationInvoiceCancellationResult =
  typeof AdministrationInvoiceCancellationResult.Type;

export const AdministrationInvoiceArchiveResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  archivedAt: Schema.String,
  /** False when the invoice was already archived. */
  changed: Schema.Boolean,
});
export type AdministrationInvoiceArchiveResult =
  typeof AdministrationInvoiceArchiveResult.Type;

export const AdministrationInvoicePdf = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/pdf" })
);

/** What a new invoice starts from: payable currencies, dates, and a symbol. */
export const AdministrationInvoiceCreationDefaults = Schema.Struct({
  /** The currencies a receiving account is configured for. */
  currencies: Schema.Array(
    Schema.Struct({
      code: AdministrationInvoiceCreateInput.fields.currency,
      exponent: Schema.Number,
      name: Schema.String,
    })
  ),
  defaultCurrency: AdministrationInvoiceCreateInput.fields.currency,
  /** Today in the Workspace's time zone. */
  defaultServiceDate: administrationCalendarDate,
  defaultDueDate: administrationCalendarDate,
  suggestedVariableSymbol: Schema.String,
});
export type AdministrationInvoiceCreationDefaults =
  typeof AdministrationInvoiceCreationDefaults.Type;

/** The reservation product families. */
export const AdministrationReservationFamily = Schema.Literals([
  "cowork",
  "meeting-room",
  "office",
  "table",
]);
export type AdministrationReservationFamily =
  typeof AdministrationReservationFamily.Type;

/** The reservation states an admin list or campaign audience can filter by. */
export const AdministrationReservationStatusFilter = Schema.Literals([
  "in_progress",
  "complete",
  "cancelled",
  "needs_refund",
]);
export type AdministrationReservationStatusFilter =
  typeof AdministrationReservationStatusFilter.Type;

/**
 * The reservation states an admin list can filter by: every shared state,
 * plus `needs_attention`, the queue of everything staff have to act on: a
 * refund owed, a payment or late payment to review, or a cancellation,
 * confirmation, access update or withdrawal that is not getting through.
 * Campaign audiences keep the shared states, so stored audiences stay
 * readable by released `dhw` binaries.
 */
export const AdministrationReservationListStatusFilter = Schema.Literals([
  ...AdministrationReservationStatusFilter.literals,
  "needs_attention",
]);
export type AdministrationReservationListStatusFilter =
  typeof AdministrationReservationListStatusFilter.Type;

export const AdministrationReservationQuery = Schema.Struct({
  customerId: Schema.optional(AdministrationDotyposCustomerId),
  date: Schema.optional(administrationCalendarDate),
  direction: Schema.optional(AdministrationReservationSortDirection),
  page: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))
  ),
  sort: Schema.optional(AdministrationReservationSort),
  status: Schema.optional(AdministrationReservationListStatusFilter),
  type: Schema.optional(AdministrationReservationFamily),
});
export type AdministrationReservationQuery =
  typeof AdministrationReservationQuery.Type;

export const AdministrationReservationLookupQuery = Schema.Struct({
  identifier: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
});
export type AdministrationReservationLookupQuery =
  typeof AdministrationReservationLookupQuery.Type;

export const AdministrationReservationLookupResult = Schema.Struct({
  reservationId: Schema.NullOr(AdministrationWorkspaceReservationId),
});
export type AdministrationReservationLookupResult =
  typeof AdministrationReservationLookupResult.Type;

export const AdministrationCustomer = Schema.Struct({
  id: AdministrationDotyposCustomerId,
  displayName: Schema.String,
  email: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
});
export type AdministrationCustomer = typeof AdministrationCustomer.Type;

/** A customer count with up to three of the customers it counts. */
export const AdministrationOverviewCustomerMetric = Schema.Struct({
  customers: Schema.Array(
    Schema.Struct({
      customerId: AdministrationDotyposCustomerId,
      customer: Schema.NullOr(AdministrationCustomer),
    })
  ),
  unavailable: Schema.Boolean,
  value: Schema.Number,
});
export type AdministrationOverviewCustomerMetric =
  typeof AdministrationOverviewCustomerMetric.Type;

/** An older server omits the newer counts; they decode as unavailable. */
const unreportedOverviewCount = { unavailable: true, value: 0 };

export const AdministrationOverview = Schema.Struct({
  today: AdministrationOverviewMetric,
  upcoming: AdministrationOverviewMetric,
  lastSevenDays: AdministrationOverviewMetric,
  /** Distinct customers with a completed reservation in the last 7 days. */
  uniqueCustomers: fieldWithDefault(AdministrationOverviewCustomerMetric, {
    ...unreportedOverviewCount,
    customers: [],
  }),
  /** Those of `uniqueCustomers` whose first reservation is that recent. */
  newCustomers: fieldWithDefault(AdministrationOverviewCustomerMetric, {
    ...unreportedOverviewCount,
    customers: [],
  }),
  /** Reservations the `needs_attention` filter finds, refunds included. */
  attention: fieldWithDefault(
    AdministrationOverviewCount,
    unreportedOverviewCount
  ),
  /** Reservations the `needs_refund` filter finds. */
  refundAttention: fieldWithDefault(
    AdministrationOverviewCount,
    unreportedOverviewCount
  ),
  /** Customers' pass withdrawals that didn't finish in time and need staff. */
  passWithdrawalAttention: fieldWithDefault(
    AdministrationOverviewCount,
    unreportedOverviewCount
  ),
  /** Administrators' pass changes that didn't finish in time. */
  passChangeAttention: fieldWithDefault(
    AdministrationOverviewCount,
    unreportedOverviewCount
  ),
  /**
   * Ended passes whose Dotypos bookings should have been cancelled by now, as
   * Workspace has them. `listHeldPassChanges` checks each against Dotypos, so
   * it can show fewer.
   */
  passBookingAttention: fieldWithDefault(
    AdministrationOverviewCount,
    unreportedOverviewCount
  ),
});
export type AdministrationOverview = typeof AdministrationOverview.Type;

export const AdministrationMoney = Schema.Struct({
  value: Schema.Number,
  exponent: Schema.Number,
  currency: Schema.String,
});
export type AdministrationMoney = typeof AdministrationMoney.Type;

export const AdministrationPaymentAttempt = Schema.Struct({
  id: AdministrationPaymentAttemptId,
  state: Schema.Literals([
    "created",
    "pending",
    "paid",
    "failed",
    "cancelled",
    "expired",
  ]),
  refundState: Schema.Literals(["not_required", "required", "refunded"]),
  providerOrderId: Schema.NullOr(AdministrationNexiOrderId),
  providerLabel: Schema.String,
  stateLabel: Schema.String,
  amount: AdministrationMoney,
  /** Total Nexi reports as refunded; set only when `refundState` is `refunded`. */
  refundedAmount: Schema.NullOr(AdministrationMoney).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  refundedAt: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  createdAt: Schema.String,
  providerOrderCreatedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});
export type AdministrationPaymentAttempt =
  typeof AdministrationPaymentAttempt.Type;

const withdrawalSettlement = Schema.Literals([
  "settled",
  "in_progress",
  "needs_attention",
]);

const reservationWithdrawalSummary = Schema.Struct({
  refundAmount: AdministrationMoney,
  settlement: withdrawalSettlement,
});

export const AdministrationReservationSummary = Schema.Struct({
  id: AdministrationWorkspaceReservationId,
  customerId: AdministrationDotyposCustomerId,
  customer: Schema.NullOr(AdministrationCustomer),
  liveDetailsAvailable: Schema.Boolean,
  startsAt: Schema.NullOr(Schema.String),
  endsAt: Schema.NullOr(Schema.String),
  /** When a meeting room booked with early setup is held from, before `startsAt`. */
  setupStartsAt: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  date: Schema.NullOr(Schema.String),
  type: AdministrationReservationFamily,
  typeLabel: Schema.String,
  purpose: Schema.NullOr(Schema.Literals(["personal", "business"])).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  status: Schema.Struct({
    group: AdministrationReservationStatusGroup,
    label: Schema.String,
  }),
  withdrawal: Schema.optionalKey(reservationWithdrawalSummary),
  statusNote: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  latestPayment: Schema.NullOr(AdministrationPaymentAttempt),
  updatedAt: Schema.String,
});
export type AdministrationReservationSummary =
  typeof AdministrationReservationSummary.Type;

export const AdministrationReservationPage = Schema.Struct({
  items: Schema.Array(AdministrationReservationSummary),
  page: Schema.Number,
  pageCount: Schema.Number,
  total: Schema.Number,
  dateFilterUnavailable: Schema.Boolean,
  dateSortUnavailable: Schema.Boolean,
});
export type AdministrationReservationPage =
  typeof AdministrationReservationPage.Type;

export const AdministrationBookingSummary = Schema.Struct({
  id: AdministrationDotyposReservationId,
  customerId: Schema.NullOr(AdministrationDotyposCustomerId),
  customer: Schema.NullOr(AdministrationCustomer),
  startsAt: Schema.String,
  endsAt: Schema.String,
  seats: Schema.String,
  status: Schema.Literals(["NEW", "CONFIRMED", "CANCELLED"]),
  statusLabel: Schema.String,
  tableId: Schema.NullOr(AdministrationDotyposTableId),
  tableName: Schema.NullOr(Schema.String),
  tableLocation: Schema.NullOr(Schema.String),
  linkedReservation: Schema.NullOr(
    Schema.Struct({
      id: AdministrationWorkspaceReservationId,
      label: Schema.String,
    })
  ),
  createdAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
});
export type AdministrationBookingSummary =
  typeof AdministrationBookingSummary.Type;

export const AdministrationBookingPage = Schema.Struct({
  items: Schema.Array(AdministrationBookingSummary),
  page: Schema.Number,
  pageCount: Schema.Number,
  total: Schema.Number,
});
export type AdministrationBookingPage = typeof AdministrationBookingPage.Type;

export const AdministrationBookingQuery = Schema.Struct({
  date: Schema.optional(administrationCalendarDate),
  page: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))
  ),
});
export type AdministrationBookingQuery = typeof AdministrationBookingQuery.Type;

export const AdministrationBookingDetail = Schema.Struct({
  booking: AdministrationBookingSummary,
  references: Schema.Struct({
    bookingId: AdministrationDotyposReservationId,
    customerId: Schema.NullOr(AdministrationDotyposCustomerId),
    workspaceReservationId: Schema.NullOr(AdministrationWorkspaceReservationId),
  }),
});
export type AdministrationBookingDetail =
  typeof AdministrationBookingDetail.Type;

export const AdministrationNexiOperation = Schema.Struct({
  orderId: Schema.optional(AdministrationNexiOrderId),
  operationId: Schema.optional(AdministrationNexiOperationId),
  channel: Schema.optional(Schema.String),
  operationType: Schema.optional(Schema.String),
  operationResult: Schema.optional(Schema.String),
  operationTime: Schema.optional(Schema.String),
  amount: Schema.optional(Schema.String),
  currency: Schema.optional(Schema.String),
  cancelledOperationId: Schema.optional(AdministrationNexiOperationId),
});
export type AdministrationNexiOperation =
  typeof AdministrationNexiOperation.Type;

export const AdministrationNexiOrder = Schema.Struct({
  orderId: AdministrationNexiOrderId,
  amount: Schema.optional(Schema.String),
  currency: Schema.optional(Schema.String),
  authorizedAmount: Schema.optional(Schema.String),
  capturedAmount: Schema.optional(Schema.String),
  lastOperationTime: Schema.optional(Schema.String),
  lastOperationType: Schema.optional(Schema.String),
  operations: Schema.Array(AdministrationNexiOperation),
});
export type AdministrationNexiOrder = typeof AdministrationNexiOrder.Type;

export const AdministrationOrderLink = Schema.Struct({
  paymentAttemptId: AdministrationPaymentAttemptId,
  reservationId: AdministrationWorkspaceReservationId,
  state: Schema.Literals([
    "created",
    "pending",
    "paid",
    "failed",
    "cancelled",
    "expired",
  ]),
  stateLabel: Schema.String,
  amount: AdministrationMoney,
  attemptCreatedAt: Schema.String,
  providerOrderCreatedAt: Schema.NullOr(Schema.String),
  providerOrderCreatedAtEstimated: Schema.Boolean,
});
export type AdministrationOrderLink = typeof AdministrationOrderLink.Type;

/**
 * The payment attempt of a pass's order. It has its own field because released
 * `dhw` versions require a reservation in `link`.
 */
export const AdministrationPassOrderLink = Schema.Struct({
  ...Struct.omit(AdministrationOrderLink.fields, [
    "reservationId",
    "stateLabel",
  ]),
  passId: AdministrationPassId,
  /** The status the administration website shows, refunds included. */
  statusLabel: Schema.String,
  refundState: Schema.Literals(["not_required", "required", "refunded"]),
  /** What the payment owes back once a refund is required; null without one. */
  refundTarget: Schema.NullOr(AdministrationMoney),
  /** Total Nexi reports as refunded; set only when `refundState` is `refunded`. */
  refundedAmount: Schema.NullOr(AdministrationMoney),
  refundedAt: Schema.NullOr(Schema.String),
});
export type AdministrationPassOrderLink =
  typeof AdministrationPassOrderLink.Type;

export const AdministrationOrder = Schema.Struct({
  orderId: AdministrationNexiOrderId,
  provider: Schema.NullOr(AdministrationNexiOrder),
  providerAvailable: Schema.Boolean,
  providerStatus: Schema.Literals([
    "available",
    "not_found",
    "not_returned",
    "unavailable",
  ]),
  link: Schema.NullOr(AdministrationOrderLink),
  passLink: nullableField(AdministrationPassOrderLink),
});
export type AdministrationOrder = typeof AdministrationOrder.Type;

export const AdministrationOrderList = Schema.Struct({
  items: Schema.Array(AdministrationOrder),
  providerAvailable: Schema.Boolean,
  truncated: Schema.Boolean,
});
export type AdministrationOrderList = typeof AdministrationOrderList.Type;

const administrationDateRangeQuery = {
  from: Schema.optional(administrationCalendarDate),
  to: Schema.optional(administrationCalendarDate),
};

export const AdministrationOrderQuery = Schema.Struct(
  administrationDateRangeQuery
);
export type AdministrationOrderQuery = typeof AdministrationOrderQuery.Type;

export const AdministrationOperation = Schema.Struct({
  ...AdministrationNexiOperation.fields,
  linkedReservationId: Schema.NullOr(AdministrationWorkspaceReservationId),
  linkedPassId: nullableField(AdministrationPassId),
});
export type AdministrationOperation = typeof AdministrationOperation.Type;

export const AdministrationOperationList = Schema.Struct({
  items: Schema.Array(AdministrationOperation),
  providerAvailable: Schema.Boolean,
  truncated: Schema.Boolean,
});
export type AdministrationOperationList =
  typeof AdministrationOperationList.Type;

export const AdministrationOperationQuery = Schema.Struct({
  ...administrationDateRangeQuery,
  channel: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  operationType: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
});
export type AdministrationOperationQuery =
  typeof AdministrationOperationQuery.Type;

export const AdministrationOperationDetail = Schema.Struct({
  operationId: AdministrationNexiOperationId,
  operation: Schema.NullOr(AdministrationNexiOperation),
  providerAvailable: Schema.Boolean,
  providerStatus: Schema.Literals(["available", "not_found", "unavailable"]),
  linkedReservationId: Schema.NullOr(AdministrationWorkspaceReservationId),
  linkedPassId: nullableField(AdministrationPassId),
});
export type AdministrationOperationDetail =
  typeof AdministrationOperationDetail.Type;

export const AdministrationReservationLifecycleStage = Schema.Literals([
  "started",
  "held",
  "paid",
  "complete",
  "hold_expired",
  "cancelling",
  "cancellation_failed",
  "cancelled",
]);
export type AdministrationReservationLifecycleStage =
  typeof AdministrationReservationLifecycleStage.Type;

export const AdministrationReservationLifecycle = Schema.Struct({
  currentStage: AdministrationReservationLifecycleStage,
  label: Schema.String,
  reachedStages: Schema.Array(AdministrationReservationLifecycleStage),
  tone: Schema.Literals(["attention", "neutral", "positive"]),
});
export type AdministrationReservationLifecycle =
  typeof AdministrationReservationLifecycle.Type;

export const AdministrationTimelineItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  description: Schema.String,
  occurredAt: Schema.String,
  tone: Schema.Literals(["neutral", "positive", "warning"]),
  href: Schema.optional(Schema.String),
});
export type AdministrationTimelineItem = typeof AdministrationTimelineItem.Type;

export const AdministrationDiscountApplication = Schema.Struct({
  id: AdministrationDiscountApplicationId,
  label: Schema.String,
  amount: AdministrationMoney,
});
export type AdministrationDiscountApplication =
  typeof AdministrationDiscountApplication.Type;

export const AdministrationReservationAccessGrant = Schema.Struct({
  id: Schema.NonEmptyString,
  state: Schema.Literals([
    "pending",
    "provisioning",
    "issued",
    "expired",
    "uncertain",
    "failed",
  ]),
  provider: Schema.String,
  credentialType: Schema.String,
  deviceId: Schema.String,
  providerCredentialId: Schema.NullOr(Schema.String),
  accessName: Schema.String,
  scheduledStartsAt: Schema.String,
  startsAt: Schema.String,
  endsAt: Schema.String,
  provisioningStartedAt: Schema.NullOr(Schema.String),
  issuedAt: Schema.NullOr(Schema.String),
  failedAt: Schema.NullOr(Schema.String),
  failureCode: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type AdministrationReservationAccessGrant =
  typeof AdministrationReservationAccessGrant.Type;

export const AdministrationReservationAccessMutation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("retry-failed") }),
  Schema.Struct({ kind: Schema.Literal("reissue") }),
  Schema.Struct({
    kind: Schema.Literal("confirm-provider-credential-removed"),
    providerCredentialRemoved: Schema.Literal(true),
  }),
]);
export type AdministrationReservationAccessMutation =
  typeof AdministrationReservationAccessMutation.Type;

/** Each reservation-access mutation as an administration operation. */
export const reservationAccessMutationOperations = {
  field: "mutation",
  discriminator: "kind",
  operations: {
    "retry-failed": destructiveOperation({
      idempotent: true,
      preview: readPreview("administration.getReservation"),
    }),
    reissue: destructiveOperation({
      idempotent: true,
      preview: readPreview("administration.getReservation"),
    }),
    "confirm-provider-credential-removed": destructiveOperation({
      idempotent: true,
      preview: readPreview("administration.getReservation"),
    }),
  } satisfies Record<
    AdministrationReservationAccessMutation["kind"],
    AdministrationOperationBehavior["Service"]
  >,
};

export const AdministrationInstant = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      Temporal.Instant.from(value);
      return true;
    } catch {
      return false;
    }
  })
)
  .pipe(Schema.brand("Instant"))
  .annotate({ identifier: "Instant" });
export type AdministrationInstant = typeof AdministrationInstant.Type;

const isWholeHourLocalTime = (dateTime: Temporal.PlainDateTime) =>
  dateTime.minute === 0 &&
  dateTime.second === 0 &&
  dateTime.millisecond === 0 &&
  dateTime.microsecond === 0 &&
  dateTime.nanosecond === 0;

const isWorkspaceSiteLocalWholeHourDateTime = (value: string) => {
  try {
    const dateTime = Temporal.PlainDateTime.from(value);
    if (dateTime.toString({ smallestUnit: "minute" }) !== value) return false;
    if (!isWholeHourLocalTime(dateTime)) return false;
    const resolved = dateTime.toZonedDateTime(WORKSPACE_SITE_TIME_ZONE);
    return resolved.toPlainDateTime().equals(dateTime);
  } catch {
    return false;
  }
};

export const AdministrationWorkspaceSiteLocalWholeHourDateTime =
  Schema.String.check(
    Schema.makeFilter(isWorkspaceSiteLocalWholeHourDateTime, {
      description:
        "A site-local wall-clock date-time on the whole hour without an offset. Nonexistent spring-forward times are rejected; ambiguous fall-back times resolve to the earlier occurrence.",
    })
  )
    .pipe(Schema.brand("WorkspaceSiteLocalDateTime"))
    .annotate({
      identifier: "AdministrationWorkspaceSiteLocalWholeHourDateTime",
      description: `Site-local whole-hour wall-clock date-time interpreted in ${WORKSPACE_SITE_TIME_ZONE}.`,
    });
export type AdministrationWorkspaceSiteLocalWholeHourDateTime =
  typeof AdministrationWorkspaceSiteLocalWholeHourDateTime.Type;

const toWorkspaceSiteInstant = (
  value: AdministrationWorkspaceSiteLocalWholeHourDateTime
) =>
  Temporal.PlainDateTime.from(value)
    .toZonedDateTime(WORKSPACE_SITE_TIME_ZONE)
    .toInstant();

export const ADMINISTRATION_STANDALONE_ACCESS_CODE_MINIMUM_DURATION_HOURS = 1;
export const ADMINISTRATION_STANDALONE_ACCESS_CODE_MAXIMUM_DURATION_HOURS = 672;

export const isStandaloneAccessCodeWindowWithinContractDuration = ({
  startsAt,
  endsAt,
}: {
  readonly startsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime;
  readonly endsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime;
}) => {
  const start = toWorkspaceSiteInstant(startsAt);
  const end = toWorkspaceSiteInstant(endsAt);
  const elapsedHours =
    Number(end.epochNanoseconds - start.epochNanoseconds) / 3_600_000_000_000;

  return (
    Temporal.Instant.compare(end, start) > 0 &&
    Number.isInteger(elapsedHours) &&
    elapsedHours >=
      ADMINISTRATION_STANDALONE_ACCESS_CODE_MINIMUM_DURATION_HOURS &&
    elapsedHours <= ADMINISTRATION_STANDALONE_ACCESS_CODE_MAXIMUM_DURATION_HOURS
  );
};

const administrationStandaloneAccessCodeWindow = Schema.makeFilter<{
  readonly startsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime;
  readonly endsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime;
}>(isStandaloneAccessCodeWindowWithinContractDuration);

export const AdministrationStandaloneAccessCodePin = Schema.String.check(
  Schema.isPattern(/^[0-9]{7,9}$/)
)
  .pipe(Schema.brand("StandaloneAccessCodePin"))
  .annotate({
    identifier: "AdministrationStandaloneAccessCodePin",
    description:
      "Seven-to-nine-digit access PIN, disclosed only by the created outcome.",
    credential: true,
  });
export type AdministrationStandaloneAccessCodePin =
  typeof AdministrationStandaloneAccessCodePin.Type;

export const AdministrationProviderCredentialId = Schema.NonEmptyString.pipe(
  Schema.brand("ProviderCredentialId")
).annotate({
  identifier: "AdministrationProviderCredentialId",
  description: "Opaque credential identifier assigned by the access provider.",
});
export type AdministrationProviderCredentialId =
  typeof AdministrationProviderCredentialId.Type;

export const AdministrationStandaloneAccessCodeResult = Schema.Struct({
  attemptId: AdministrationStandaloneAccessCodeAttemptId,
  providerCredentialId: AdministrationProviderCredentialId,
  name: AdministrationStandaloneAccessCodeName,
  startsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime,
  endsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime,
  issuedAt: AdministrationInstant,
}).annotate({
  identifier: "AdministrationStandaloneAccessCodeResult",
  description:
    "PIN-free safe result metadata for a standalone access-code creation attempt.",
});
export type AdministrationStandaloneAccessCodeResult =
  typeof AdministrationStandaloneAccessCodeResult.Type;

export const AdministrationStandaloneAccessCodeCreateInput = Schema.Struct({
  name: AdministrationStandaloneAccessCodeName,
  startsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime,
  endsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime,
})
  .check(administrationStandaloneAccessCodeWindow)
  .annotate({
    identifier: "AdministrationStandaloneAccessCodeCreateInput",
    description:
      "Strict standalone access-code creation request; site-local times are interpreted in the Workspace site time zone.",
  });
export type AdministrationStandaloneAccessCodeCreateInput =
  typeof AdministrationStandaloneAccessCodeCreateInput.Type;

export const AdministrationStandaloneAccessCodeCreateRequest = Schema.Struct({
  attemptId: AdministrationStandaloneAccessCodeAttemptId.annotateKey({
    changeKey: true,
  }),
  input: AdministrationStandaloneAccessCodeCreateInput,
  providerCredentialRemovedAttemptId: Schema.optionalKey(
    AdministrationStandaloneAccessCodeAttemptId
  ),
}).annotate({
  identifier: "AdministrationStandaloneAccessCodeCreateRequest",
  description:
    "CLI standalone access-code creation request; the client-generated attempt identifier is also the CLI mutation-ledger request identifier. The provider-credential-removed confirmation names the exact earlier attempt the operator verified as removed or absent.",
});
export type AdministrationStandaloneAccessCodeCreateRequest =
  typeof AdministrationStandaloneAccessCodeCreateRequest.Type;

const AdministrationStandaloneAccessCodeCreatedOutcome = Schema.Struct({
  ...AdministrationStandaloneAccessCodeResult.fields,
  outcome: Schema.Literal("created"),
  pin: AdministrationStandaloneAccessCodePin,
});

const AdministrationStandaloneAccessCodeAlreadyCreatedOutcome = Schema.Struct({
  ...AdministrationStandaloneAccessCodeResult.fields,
  outcome: Schema.Literal("already-created"),
});

export const AdministrationStandaloneAccessCodeCreationOutcome = Schema.Union([
  AdministrationStandaloneAccessCodeCreatedOutcome,
  AdministrationStandaloneAccessCodeAlreadyCreatedOutcome,
]).annotate({
  identifier: "AdministrationStandaloneAccessCodeCreationOutcome",
  description:
    "Standalone access-code creation outcome; the created variant discloses the one-time PIN, the already-created replay variant structurally cannot.",
});
export type AdministrationStandaloneAccessCodeCreationOutcome =
  typeof AdministrationStandaloneAccessCodeCreationOutcome.Type;

/**
 * The customer account that made a reservation for someone else: its own
 * customer's name and its login email, only that it was deleted, or that it
 * could not be read.
 */
export const AdministrationReservationAuthor = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("account"),
    customerId: Schema.NullOr(AdministrationDotyposCustomerId),
    displayName: Schema.String,
    email: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("deleted") }),
  Schema.Struct({ kind: Schema.Literal("unavailable") }),
]);
export type AdministrationReservationAuthor =
  typeof AdministrationReservationAuthor.Type;

const administrationWithdrawalStep = Schema.Struct({
  step: Schema.Literals([
    "receipt",
    "operator_notice",
    "contract_cancellation",
  ]),
  status: Schema.Literals(["done", "failed", "pending"]),
  doneAt: Schema.NullOr(Schema.String),
  attempts: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0)
  ),
  failureCode: Schema.NullOr(Schema.String),
  retryAt: Schema.NullOr(Schema.String),
});

export const AdministrationReservationWithdrawal = Schema.Struct({
  ...reservationWithdrawalSummary.fields,
  submittedAt: Schema.String,
  paidAmount: AdministrationMoney,
  refundBasis: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("full") }),
    Schema.Struct({
      kind: Schema.Literal("partial"),
      unit: Schema.Literals(["day", "hour"]),
      unstarted: Schema.Number,
      total: Schema.Number,
    }),
  ]),
  steps: Schema.Array(administrationWithdrawalStep),
});
export type AdministrationReservationWithdrawal =
  typeof AdministrationReservationWithdrawal.Type;

/** `in_progress` means this attempt could not acquire or keep the claim. */
const withdrawalRetryOutcome = Schema.Literals([
  "settled",
  "failed",
  "already_settled",
  "in_progress",
]);

export const AdministrationWithdrawalRetryResult = Schema.Struct({
  outcome: withdrawalRetryOutcome,
  withdrawal: AdministrationReservationWithdrawal,
});
export type AdministrationWithdrawalRetryResult =
  typeof AdministrationWithdrawalRetryResult.Type;

/**
 * A day whose booking a pass withdrawal hasn't ended yet, and why:
 * `not-cancelled`, Dotypos hasn't cancelled it; `moved-to-kept-day`, staff
 * moved it to `bookedOn`, a date the customer keeps; `two-bookings`, Dotypos
 * has more than one booking for it; `booking-not-found`, Workspace asked for
 * a booking and can't find it; `desk-move`, its move to another table hasn't
 * finished.
 */
export const AdministrationPassWithdrawalDay = Schema.Struct({
  date: Schema.String,
  reason: Schema.Literals([
    "not-cancelled",
    "moved-to-kept-day",
    "two-bookings",
    "booking-not-found",
    "desk-move",
  ]),
  /**
   * Where to find the day's booking in Dotypos: the date it has there now, which
   * staff may have changed. Two for two bookings; none when not known.
   */
  bookedOn: Schema.Array(Schema.String),
});
export type AdministrationPassWithdrawalDay =
  typeof AdministrationPassWithdrawalDay.Type;

/** A customer's withdrawal from a pass, and what holds it up. */
export const AdministrationPassWithdrawal = Schema.Struct({
  passId: AdministrationPassId,
  product: Schema.Literals(["entry-pack", "unlimited"]),
  submittedAt: Schema.String,
  refundAmount: AdministrationMoney,
  settlement: withdrawalSettlement,
  steps: Schema.Array(administrationWithdrawalStep),
  /** It should have finished by now, so staff need to look at it. */
  isHeldUp: Schema.Boolean,
  /**
   * `pass-change`, an unfinished administrator change to the pass goes first;
   * `dotypos-unavailable`, Dotypos can't be read, so `days` is unknown.
   */
  blocker: Schema.NullOr(
    Schema.Literals(["pass-change", "dotypos-unavailable"])
  ),
  days: Schema.Array(AdministrationPassWithdrawalDay),
  /**
   * Days staff gave to another customer in Dotypos; their bookings stay, on the
   * `bookedOn` date. It is empty when not known.
   */
  givenAwayDays: Schema.Array(
    Schema.Struct({
      date: Schema.String,
      bookedOn: Schema.Array(Schema.String),
    })
  ),
});
export type AdministrationPassWithdrawal =
  typeof AdministrationPassWithdrawal.Type;

/** The oldest held-up pass withdrawals; `total` counts all of them. */
export const AdministrationHeldPassWithdrawals = Schema.Struct({
  total: Schema.Number,
  withdrawals: Schema.Array(AdministrationPassWithdrawal),
});
export type AdministrationHeldPassWithdrawals =
  typeof AdministrationHeldPassWithdrawals.Type;

/**
 * An administrator's change to a pass that should have finished by now.
 * Workspace keeps trying it, and finishes or undoes it by itself.
 */
export const AdministrationHeldPassChange = Schema.Struct({
  passId: AdministrationPassId,
  product: Schema.Literals(["entry-pack", "unlimited"]),
  change: Schema.Literals(["grant", "reassign", "validity", "cancel"]),
  requestedAt: Schema.String,
  /** When Workspace last tried; null when it never did. */
  lastAttemptAt: Schema.NullOr(Schema.String),
  /** The change can't be made any more, so what it did is being taken back. */
  isBeingUndone: Schema.Boolean,
  /** The dates whose Dotypos bookings hold it up; none when not known. */
  days: Schema.Array(Schema.String),
  /**
   * Entry pack bookings cancelled in Dotypos after which nothing shows whether
   * that was before the end of `day`. The change waits until an operator
   * answers while cancelling the reservation.
   */
  undecidedBookings: Schema.Array(
    Schema.Struct({ reservationId: Schema.String, day: Schema.String })
  ),
});
export type AdministrationHeldPassChange =
  typeof AdministrationHeldPassChange.Type;

/**
 * An Unlimited pass that was never paid or was cancelled, whose Dotypos
 * bookings should have been cancelled by now. A day with `two-bookings` waits
 * until staff cancel all but one of them in Dotypos. `bookedOn` is empty while
 * Dotypos can't be read.
 */
export const AdministrationUnreleasedPass = Schema.Struct({
  passId: AdministrationPassId,
  validFrom: Schema.String,
  days: Schema.Array(AdministrationPassWithdrawalDay),
});
export type AdministrationUnreleasedPass =
  typeof AdministrationUnreleasedPass.Type;

/**
 * The oldest held-up pass changes, and the ended passes that still have
 * bookings; each `total` counts all of them.
 */
export const AdministrationHeldPassChanges = Schema.Struct({
  total: Schema.Number,
  changes: Schema.Array(AdministrationHeldPassChange),
  unreleased: Schema.Struct({
    total: Schema.Number,
    passes: Schema.Array(AdministrationUnreleasedPass),
  }),
});
export type AdministrationHeldPassChanges =
  typeof AdministrationHeldPassChanges.Type;

export const AdministrationPassWithdrawalRetryResult = Schema.Struct({
  outcome: withdrawalRetryOutcome,
  withdrawal: AdministrationPassWithdrawal,
});
export type AdministrationPassWithdrawalRetryResult =
  typeof AdministrationPassWithdrawalRetryResult.Type;

/** What restoring a cancelled reservation would do. */
export const AdministrationReservationRestoration = Schema.Struct({
  /** The cancellation email reached the customer; a restoration email can follow. */
  cancellationEmailRecorded: Schema.Boolean,
  /** The reservation hasn't ended, so restoring issues a new access code. */
  issuesNewAccess: Schema.Boolean,
  /**
   * The reservation's invoice was cancelled with it, so restoring issues and
   * sends a new invoice; the cancelled one and its credit note stay. False
   * when that invoice can't be opened, and from servers that predate invoice
   * reissue.
   */
  issuesNewInvoice: fieldWithDefault(Schema.Boolean, false),
  /** Some payment awaits a refund Nexi hasn't recorded; restoring clears it. */
  clearsRefundRequirement: Schema.Boolean,
  /** What Nexi already refunded, in total; null when nothing was refunded. */
  refundedPayment: Schema.NullOr(
    Schema.Struct({
      amount: AdministrationMoney,
      coverage: Schema.Literals(["full", "partial"]),
    })
  ),
});
export type AdministrationReservationRestoration =
  typeof AdministrationReservationRestoration.Type;

/**
 * What a restore of a reservation confirmed again still owes its customer.
 * Restoring the reservation again settles it.
 */
export const AdministrationReservationRestorationOwed = Schema.Struct({
  /** The customer was told about the cancellation, not yet about the restore. */
  email: Schema.Boolean,
  /** The invoice replacing the one the cancellation ended or withheld. */
  invoice: Schema.Boolean,
}).annotate({
  description:
    "What an earlier restore still owes the customer. Restoring the reservation again issues an owed invoice, and sends an owed email when sendRestorationEmail is true. Ask the operator whether to send an owed email or to end it with declineOwedRestorationEmail.",
});

/**
 * A payment that ended unpaid while Nexi still holds money of it, which only
 * staff can settle.
 */
export const AdministrationUnsettledPayment = Schema.Struct({
  paymentAttemptId: AdministrationPaymentAttemptId,
  /**
   * `not_captured`: Nexi holds the money without charging it. `mismatch`: what
   * Nexi reports differs from the payment Workspace asked for, such as its
   * amount. `partly_refunded`: Nexi returned only part of it. A closed list to
   * released readers, which reject the whole reservation for a problem they
   * don't know.
   */
  problem: Schema.Literals(["not_captured", "mismatch", "partly_refunded"]),
}).annotate({
  description:
    "A card payment that ended unpaid in Workspace while Nexi still holds money of it. It pays for nothing here, so the operator has to return the money in Nexi: when problem is not_captured, by cancelling the authorization; when it is mismatch, by cancelling or refunding the payment after comparing its order with the reservation; when it is partly_refunded, by refunding the rest. Workspace asks Nexi again about every hour and drops the payment from this list once Nexi reports the money returned.",
});
export type AdministrationUnsettledPayment =
  typeof AdministrationUnsettledPayment.Type;

export const AdministrationReservationDetail = Schema.Struct({
  /**
   * Null when the reservation is authorless or its customer booked it, and
   * from servers that predate reservation authors.
   */
  author: Schema.NullOr(AdministrationReservationAuthor).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  reservation: AdministrationReservationSummary,
  booking: Schema.NullOr(AdministrationBookingSummary),
  lifecycle: AdministrationReservationLifecycle,
  timeline: Schema.Array(AdministrationTimelineItem),
  paymentAttempts: Schema.Array(AdministrationPaymentAttempt),
  orders: Schema.Array(AdministrationOrder),
  discounts: Schema.Array(AdministrationDiscountApplication),
  accessGrant: Schema.NullOr(AdministrationReservationAccessGrant),
  otherCustomerReservations: Schema.Array(AdministrationReservationSummary),
  sameDateReservations: Schema.Array(AdministrationReservationSummary),
  references: Schema.Struct({
    workspaceReservationId: AdministrationWorkspaceReservationId,
    dotyposReservationId: Schema.NullOr(AdministrationDotyposReservationId),
    customerId: AdministrationDotyposCustomerId,
  }),
  canCancel: Schema.Boolean,
  /**
   * The booking is cancelled in Dotypos and Workspace still holds it, so
   * cancelling the reservation finishes that cancellation without writing to
   * Dotypos. Null otherwise, and from servers that predate finishing one.
   */
  dotyposCancellation: nullableField(
    Schema.Struct({
      /** The booking's Dotypos version, to send back when finishing. */
      bookingUpdatedAt: Schema.NullOr(Schema.String),
      /**
       * Workspace first saw the cancellation after the booked day, so staff
       * must say whether it was made before the day ended.
       */
      asksCancelledInTime: Schema.Boolean,
    })
  ),
  withdrawal: Schema.NullOr(AdministrationReservationWithdrawal).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  /**
   * The reservation's latest invoice; null without one, and from servers
   * that predate invoice cancellation.
   */
  invoice: nullableField(
    Schema.Struct({
      id: AdministrationInvoiceId,
      invoiceNumber: Schema.String,
      /** `live` is cancelled with the reservation. */
      state: Schema.Literals(["live", "cancelled"]),
      /** Hidden from the Admin UI; it stays readable through the API. */
      archived: Schema.Boolean,
      /** `owed`: cancelling emails the customer a cancellation notice. */
      customerNotice: Schema.Literals(["owed", "not_owed"]),
    })
  ),
  /** False from servers that predate restoring reservations. */
  canRestore: Schema.Boolean.pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(false))
  ),
  /** Null when `canRestore` is false. */
  restoration: Schema.NullOr(AdministrationReservationRestoration).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  /** Null when nothing is owed, and from servers that predate it. */
  restorationOwed: nullableField(AdministrationReservationRestorationOwed),
  /** Empty from servers that predate it. */
  unsettledPayments: fieldWithDefault(
    Schema.Array(AdministrationUnsettledPayment),
    []
  ),
});
export type AdministrationReservationDetail =
  typeof AdministrationReservationDetail.Type;

export const AdministrationReservationCancellationInput = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
  sendCancellationEmail: Schema.Boolean,
  /**
   * The invoice consequences the operator confirmed. When given, the server
   * refuses a cancellation whose consequences changed since; released `dhw`
   * binaries omit it.
   */
  confirmedConsequences: Schema.optionalKey(
    Schema.Struct({
      invoice: Schema.Boolean,
      customerNotice: Schema.Boolean,
    })
  ),
  /**
   * Finishes a cancellation staff made in Dotypos: the detail's
   * `dotyposCancellation` as the operator saw it. The server refuses it when
   * the booking changed in Dotypos since. Released `dhw` binaries omit it.
   */
  dotyposCancellation: Schema.optionalKey(
    Schema.Struct({
      bookingUpdatedAt: Schema.NullOr(Schema.String),
      cancelledInTime: Schema.optionalKey(
        Schema.Boolean.annotate({
          description:
            "Whether Dotypos cancelled the booking before the booked day ended in Prague. true returns its Entry pack entry to the customer; false keeps it used. Required when the reservation's dotyposCancellation.asksCancelledInTime is true. Ask the operator and pass their answer. Never assume, infer or default it; if they don't know, don't finish the cancellation.",
        })
      ),
    })
  ),
});
export type AdministrationReservationCancellationInput =
  typeof AdministrationReservationCancellationInput.Type;

export const AdministrationReservationCancellationResult = Schema.Struct({
  outcome: Schema.Literals(["cancelled", "already_cancelled"]),
  email: Schema.Literals(["not_requested", "sent", "failed"]),
  /**
   * The reservation's invoice cancelled with it; null when it had no live
   * invoice, and from servers that predate invoice cancellation.
   */
  invoice: nullableField(
    Schema.Struct({
      outcome: Schema.Literals(["cancelled", "already_cancelled"]),
      invoiceId: AdministrationInvoiceId,
      invoiceNumber: Schema.String,
      correctiveDocumentNumber: Schema.String,
      notices: AdministrationInvoiceNotices,
    })
  ),
});
export type AdministrationReservationCancellationResult =
  typeof AdministrationReservationCancellationResult.Type;

export const AdministrationReservationRestorationInput = Schema.Struct({
  /** Restore although Nexi already refunded some or all of the payment. */
  acknowledgeRefundedPayment: Schema.Boolean,
  /**
   * Send the restoration email; honoured only when the cancellation email was
   * recorded. On a reservation already restored it sends the email still owed.
   */
  sendRestorationEmail: Schema.Boolean.annotate({
    description:
      "Whether to email the customer that the reservation is restored. Only a customer who was emailed about the cancellation gets it. On a reservation already restored whose restorationOwed.email is true, true sends the owed email; false leaves it owed.",
  }),
  /**
   * On a reservation already restored: end the email still owed without
   * sending it. Released `dhw` binaries omit it, so rerunning their restore
   * never ends one.
   */
  declineOwedRestorationEmail: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "On a reservation already restored whose restorationOwed.email is true: true ends the owed email without ever sending it, when sendRestorationEmail is false. Only when the operator says not to email the customer.",
    })
  ),
});
export type AdministrationReservationRestorationInput =
  typeof AdministrationReservationRestorationInput.Type;

export const AdministrationReservationRestorationResult = Schema.Struct({
  outcome: Schema.Literals(["restored", "already_confirmed"]),
  email: Schema.Literals(["not_requested", "sent", "failed", "not_available"]),
  /** `failed` keeps the restore; retrying access recovers the grant. */
  access: Schema.Literals(["issued", "failed", "not_needed"]),
  /**
   * The new invoice issued for the one cancelled with the reservation; null
   * when none was owed, and from servers that predate invoice reissue. A
   * failure keeps the restore; the number is set when the invoice was issued
   * but not sent. `retrying`: Workspace retries it. `failed`: nothing retries
   * it on its own; the customer can request it from the invoice link, and
   * restoring again issues it. `not_issued`: the cancelled invoice could not
   * be opened, so none was issued.
   */
  invoice: nullableField(
    Schema.Struct({
      outcome: Schema.Literals(["issued", "retrying", "failed", "not_issued"]),
      invoiceId: Schema.NullOr(AdministrationInvoiceId),
      invoiceNumber: Schema.NullOr(Schema.String),
    })
  ),
});
export type AdministrationReservationRestorationResult =
  typeof AdministrationReservationRestorationResult.Type;

export const AdministrationReservationProductDetailsBackfillInput =
  Schema.Struct({
    /** Report what would change without writing. */
    dryRun: Schema.Boolean,
    /** The previous batch's `nextCursor`, or null for the first batch. */
    after: Schema.NullOr(AdministrationWorkspaceReservationId),
  });
export type AdministrationReservationProductDetailsBackfillInput =
  typeof AdministrationReservationProductDetailsBackfillInput.Type;

/** Why a reservation snapshot's product details couldn't be filled. */
export const AdministrationReservationProductDetailsUnresolvedReason =
  Schema.Literals([
    "stored_details_malformed",
    "dotypos_reservation_id_missing",
    "dotypos_reservation_not_found",
    "dotypos_interval_invalid",
    "interval_not_in_catalog",
    "dotypos_seats_invalid",
  ]);
export type AdministrationReservationProductDetailsUnresolvedReason =
  typeof AdministrationReservationProductDetailsUnresolvedReason.Type;

/** One batch of the reservation product-details backfill. */
export const AdministrationReservationProductDetailsBackfillBatch =
  Schema.Struct({
    /** Rows filled, or that a dry run would fill. */
    updated: Schema.Number,
    alreadyComplete: Schema.Number,
    unresolved: Schema.Array(
      Schema.Struct({
        reservationId: AdministrationWorkspaceReservationId,
        family: Schema.Literals(["meeting-room", "office"]),
        reason: AdministrationReservationProductDetailsUnresolvedReason,
      })
    ),
    /** Pass as `after` for the next batch; null after the last one. */
    nextCursor: Schema.NullOr(AdministrationWorkspaceReservationId),
  });
export type AdministrationReservationProductDetailsBackfillBatch =
  typeof AdministrationReservationProductDetailsBackfillBatch.Type;

export const AdministrationCustomerSummary = Schema.Struct({
  customer: Schema.NullOr(AdministrationCustomer),
  customerId: AdministrationDotyposCustomerId,
  reservationCount: Schema.Number,
  lastActivityAt: Schema.String,
});
export type AdministrationCustomerSummary =
  typeof AdministrationCustomerSummary.Type;

export const AdministrationCustomerPage = Schema.Struct({
  items: Schema.Array(AdministrationCustomerSummary),
  page: Schema.Number,
  pageCount: Schema.Number,
  total: Schema.Number,
});
export type AdministrationCustomerPage = typeof AdministrationCustomerPage.Type;

export const AdministrationCustomerQuery = Schema.Struct({
  page: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))
  ),
});
export type AdministrationCustomerQuery =
  typeof AdministrationCustomerQuery.Type;

export const AdministrationCustomerSearchQuery = Schema.Struct({
  query: Schema.Trim.check(
    Schema.isMinLength(2),
    Schema.isMaxLength(100),
    Schema.isPattern(/^[^|;]+$/)
  ),
});
export type AdministrationCustomerSearchQuery =
  typeof AdministrationCustomerSearchQuery.Type;

export const AdministrationExternalCustomer = Schema.Struct({
  id: AdministrationDotyposCustomerId,
  displayName: Schema.String,
  email: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
  discountGroupId: Schema.NullOr(AdministrationDotyposDiscountGroupId),
});
export type AdministrationExternalCustomer =
  typeof AdministrationExternalCustomer.Type;

export const AdministrationCustomerSearchResult = Schema.Struct({
  kind: Schema.Literals(["matched", "not-found", "ambiguous"]),
  customers: Schema.Array(AdministrationExternalCustomer),
});
export type AdministrationCustomerSearchResult =
  typeof AdministrationCustomerSearchResult.Type;

export const AdministrationCustomerTransaction = Schema.Struct({
  attempt: AdministrationPaymentAttempt,
  reservation: Schema.Struct({
    id: AdministrationWorkspaceReservationId,
    typeLabel: Schema.String,
  }),
});
export type AdministrationCustomerTransaction =
  typeof AdministrationCustomerTransaction.Type;

export const AdministrationCustomerMarketingConsent = Schema.Struct({
  documentHash: Schema.String,
  locale: Schema.String,
  grantedAt: Schema.String,
  withdrawnAt: Schema.NullOr(Schema.String),
});
export type AdministrationCustomerMarketingConsent =
  typeof AdministrationCustomerMarketingConsent.Type;

export const AdministrationCustomerActivity = Schema.Struct({
  reservations: Schema.Array(AdministrationReservationSummary),
  reservationHistoryTruncated: Schema.Boolean,
  transactions: Schema.Array(AdministrationCustomerTransaction),
  transactionHistoryTruncated: Schema.Boolean,
  stats: Schema.Struct({
    reservationCount: Schema.Number,
    favoriteProduct: Schema.NullOr(Schema.String),
    revenue: Schema.Array(AdministrationMoney),
    discountSavings: Schema.Array(AdministrationMoney),
  }),
  marketingConsent: Schema.NullOr(AdministrationCustomerMarketingConsent),
});
export type AdministrationCustomerActivity =
  typeof AdministrationCustomerActivity.Type;

/**
 * Reservations per day over the last 365 days, counting every Workspace-linked
 * live reservation, including new and cancelled ones.
 */
export const AdministrationReservationActivity = Schema.Struct({
  from: administrationCalendarDate,
  to: administrationCalendarDate,
  /** Null when Dotypos couldn't be reached. */
  dates: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        date: administrationCalendarDate,
        count: Schema.Number,
      })
    )
  ),
});
export type AdministrationReservationActivity =
  typeof AdministrationReservationActivity.Type;

/** A customer's completed reservations per day over the last 365 days. */
export const AdministrationCustomerReservationActivity = Schema.Struct({
  from: administrationCalendarDate,
  to: administrationCalendarDate,
  /** Null when Dotypos couldn't be reached. */
  dates: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        date: administrationCalendarDate,
        count: Schema.Number,
        /**
         * The product of that day's reservations, such as `meeting-room` or
         * `cowork-open-space`. Open-ended, so a new product decodes.
         */
        category: Schema.String,
      })
    )
  ),
});
export type AdministrationCustomerReservationActivity =
  typeof AdministrationCustomerReservationActivity.Type;

export const AdministrationDiscountGroup = Schema.Struct({
  id: AdministrationDotyposDiscountGroupId,
  name: Schema.String,
  basisPoints: Schema.Number,
});
export type AdministrationDiscountGroup =
  typeof AdministrationDiscountGroup.Type;

/** The Dotypos discount groups that exist, by name where they have one. */
export const AdministrationDiscountGroupList = Schema.Struct({
  discountGroups: Schema.Array(
    Schema.Struct({
      id: AdministrationDotyposDiscountGroupId,
      name: Schema.NullOr(Schema.String),
    })
  ),
});
export type AdministrationDiscountGroupList =
  typeof AdministrationDiscountGroupList.Type;

/** A Prague calendar date a discount code's service dates name. */
export const AdministrationServiceDate = administrationCalendarDate;
export type AdministrationServiceDate = typeof AdministrationServiceDate.Type;

const administrationPromotionFields = {
  code: Schema.String,
  enabled: Schema.Boolean,
  validFrom: Schema.NullOr(Schema.String),
  validUntil: Schema.NullOr(Schema.String),
  audienceSize: Schema.Number,
  reservedUses: Schema.Number,
  redeemedUses: Schema.Number,
  releasedUses: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
};

export const AdministrationDiscountCode = Schema.Struct({
  id: AdministrationDiscountCodeId,
  discountId: AdministrationStoredDiscountId,
  ...administrationPromotionFields,
  maxUses: Schema.NullOr(Schema.Number),
  maxUsesPerCustomer: Schema.NullOr(Schema.Number),
  remainingUses: Schema.NullOr(Schema.Number),
  serviceDateFrom: Schema.NullOr(AdministrationServiceDate).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  serviceDateUntil: Schema.NullOr(AdministrationServiceDate).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
});
export type AdministrationDiscountCode = typeof AdministrationDiscountCode.Type;

export const AdministrationCustomerCode = Schema.Struct({
  ...AdministrationDiscountCode.fields,
  discountLabel: Schema.String,
  eligible: Schema.Boolean,
});
export type AdministrationCustomerCode = typeof AdministrationCustomerCode.Type;

export const AdministrationVoucher = Schema.Struct({
  id: AdministrationVoucherId,
  ...administrationPromotionFields,
  issuedCredit: AdministrationMoney,
  remainingCredit: AdministrationMoney,
}).check(
  Schema.makeFilter(
    ({ issuedCredit, remainingCredit }) =>
      remainingCredit.value >= 0 &&
      remainingCredit.value <= issuedCredit.value &&
      remainingCredit.exponent === issuedCredit.exponent &&
      remainingCredit.currency === issuedCredit.currency
  )
);
export type AdministrationVoucher = typeof AdministrationVoucher.Type;

export const AdministrationCustomerVoucher = Schema.Struct({
  ...AdministrationVoucher.fields,
  eligible: Schema.Boolean,
});
export type AdministrationCustomerVoucher =
  typeof AdministrationCustomerVoucher.Type;

const administrationPromotionClaimFields = {
  dotyposCustomerId: AdministrationDotyposCustomerId,
  state: Schema.Literals(["reserved", "redeemed", "released"]),
  paymentAttemptId: AdministrationPaymentAttemptId,
  workspaceReservationId: AdministrationWorkspaceReservationId,
  appliedAmount: Schema.NullOr(AdministrationMoney).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
  reservationExpiresAt: Schema.String,
  reservedAt: Schema.String,
  redeemedAt: Schema.NullOr(Schema.String),
  releasedAt: Schema.NullOr(Schema.String),
  releaseReason: Schema.NullOr(Schema.String),
};

export const AdministrationDiscountCodeClaim = Schema.Struct({
  id: AdministrationDiscountCodeClaimId,
  codeId: AdministrationDiscountCodeId,
  ...administrationPromotionClaimFields,
});
export type AdministrationDiscountCodeClaim =
  typeof AdministrationDiscountCodeClaim.Type;

export const AdministrationVoucherClaim = Schema.Struct({
  id: AdministrationVoucherClaimId,
  voucherId: AdministrationVoucherId,
  ...administrationPromotionClaimFields,
});
export type AdministrationVoucherClaim = typeof AdministrationVoucherClaim.Type;

export const AdministrationCustomerProfile = Schema.Struct({
  customer: AdministrationExternalCustomer,
  discountGroups: Schema.Array(AdministrationDiscountGroup),
  codes: Schema.Array(AdministrationCustomerCode),
  claims: Schema.Array(AdministrationDiscountCodeClaim),
  vouchers: Schema.Array(AdministrationCustomerVoucher).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([]))
  ),
  voucherClaims: Schema.Array(AdministrationVoucherClaim).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([]))
  ),
});
export type AdministrationCustomerProfile =
  typeof AdministrationCustomerProfile.Type;

export const AdministrationCustomerDetail = Schema.Struct({
  profile: Schema.NullOr(AdministrationCustomerProfile),
  activity: AdministrationCustomerActivity,
});
export type AdministrationCustomerDetail =
  typeof AdministrationCustomerDetail.Type;

export const AdministrationCustomerReservationsQuery = Schema.Struct({
  page: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))
  ),
});
export type AdministrationCustomerReservationsQuery =
  typeof AdministrationCustomerReservationsQuery.Type;

export const AdministrationCustomerReservationPage = Schema.Struct({
  items: Schema.Array(AdministrationReservationSummary),
  page: Schema.Number,
  pageCount: Schema.Number,
  total: Schema.Number,
});
export type AdministrationCustomerReservationPage =
  typeof AdministrationCustomerReservationPage.Type;

export const administrationCoworkTargetTiers = [
  "open-space",
  "reserved-desk",
] as const;

/** A cowork target without a tier covers every cowork tier. */
export const AdministrationWorkspaceProductTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("cowork"),
    tier: Schema.optional(Schema.Literals(administrationCoworkTargetTiers)),
  }),
  Schema.Struct({ kind: Schema.Literal("meeting-room") }),
  Schema.Struct({ kind: Schema.Literal("office") }),
  Schema.Struct({ kind: Schema.Literal("table") }),
]);
export type AdministrationWorkspaceProductTarget =
  typeof AdministrationWorkspaceProductTarget.Type;

export const AdministrationDiscountAdjustment = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("percentage"),
    basisPoints: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("fixed"),
    amount: AdministrationMoney,
  }),
]);
export type AdministrationDiscountAdjustment =
  typeof AdministrationDiscountAdjustment.Type;

export const AdministrationCanonicalPromotionCode = Schema.String.check(
  Schema.isPattern(/^[A-Z0-9][A-Z0-9_-]{2,63}$/)
)
  .pipe(Schema.brand("CanonicalPromotionCode"))
  .annotate({ identifier: "CanonicalPromotionCode" });
export type AdministrationCanonicalPromotionCode =
  typeof AdministrationCanonicalPromotionCode.Type;

const administrationDiscountLabel = Schema.Trim.check(Schema.isNonEmpty());

export const AdministrationDiscountLabels = Schema.Struct({
  "cs-CZ": administrationDiscountLabel,
  "en-US": administrationDiscountLabel,
});
export type AdministrationDiscountLabels =
  typeof AdministrationDiscountLabels.Type;

const administrationDiscountAdjustmentInput =
  AdministrationDiscountAdjustment.check(
    Schema.makeFilter((adjustment) => {
      if (adjustment.kind === "percentage") {
        return (
          Number.isInteger(adjustment.basisPoints) &&
          adjustment.basisPoints >= 1 &&
          adjustment.basisPoints <= 10_000
        );
      }
      return (
        Number.isInteger(adjustment.amount.value) &&
        adjustment.amount.value > 0 &&
        adjustment.amount.exponent === 2 &&
        (adjustment.amount.currency === "CZK" ||
          adjustment.amount.currency === "EUR")
      );
    })
  );

const administrationDiscountProducts = Schema.NonEmptyArray(
  AdministrationWorkspaceProductTarget
).check(
  Schema.makeFilter((products) => {
    const keys = products.map((product) =>
      product.kind === "cowork" && product.tier !== undefined
        ? `cowork:${product.tier}`
        : product.kind
    );
    return (
      new Set(keys).size === keys.length &&
      !(
        keys.includes("cowork") && keys.some((key) => key.startsWith("cowork:"))
      )
    );
  })
);

export const AdministrationDiscountDefinitionInput = Schema.Struct({
  labels: AdministrationDiscountLabels,
  adjustment: administrationDiscountAdjustmentInput,
  products: administrationDiscountProducts,
});
export type AdministrationDiscountDefinitionInput =
  typeof AdministrationDiscountDefinitionInput.Type;

export const AdministrationDiscountUpdateInput = Schema.Struct({
  id: AdministrationStoredDiscountId,
  ...AdministrationDiscountDefinitionInput.fields,
});
export type AdministrationDiscountUpdateInput =
  typeof AdministrationDiscountUpdateInput.Type;

const administrationDiscountCodeWindow = Schema.makeFilter<{
  readonly validFrom: string | null;
  readonly validUntil: string | null;
}>(
  ({ validFrom, validUntil }) =>
    validFrom === null ||
    validUntil === null ||
    Temporal.Instant.compare(
      Temporal.Instant.from(validUntil),
      Temporal.Instant.from(validFrom)
    ) > 0
);

/**
 * A code's service dates arrive as a pair: both omitted (a new code has none,
 * an update keeps the stored ones), both null (none), or two calendar dates
 * where the last isn't before the first.
 */
const administrationServiceDateWindow = Schema.makeFilter<{
  readonly serviceDateFrom?: string | null;
  readonly serviceDateUntil?: string | null;
}>(({ serviceDateFrom, serviceDateUntil }) => {
  if (serviceDateFrom === undefined || serviceDateUntil === undefined) {
    return (
      serviceDateFrom === serviceDateUntil ||
      "serviceDateFrom and serviceDateUntil must be sent together"
    );
  }
  if (serviceDateFrom === null || serviceDateUntil === null) {
    return (
      serviceDateFrom === serviceDateUntil ||
      "serviceDateFrom and serviceDateUntil must both be dates or both be null"
    );
  }
  return (
    Temporal.PlainDate.compare(
      Temporal.PlainDate.from(serviceDateUntil),
      Temporal.PlainDate.from(serviceDateFrom)
    ) >= 0 || "serviceDateUntil must not be before serviceDateFrom"
  );
});

const administrationServiceDate = (description: string) =>
  Schema.optional(
    Schema.NullOr(AdministrationServiceDate).annotate({ description })
  );

export const AdministrationDiscountCodeConfigurationInput = Schema.Struct({
  code: AdministrationCanonicalPromotionCode,
  enabled: Schema.Boolean,
  validFrom: Schema.NullOr(AdministrationInstant),
  validUntil: Schema.NullOr(AdministrationInstant),
  maxUses: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  maxUsesPerCustomer: Schema.optional(
    Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))
  ),
  serviceDateFrom: administrationServiceDate(
    "First reservation start date (Prague) the code applies to. Send it with serviceDateUntil; omit both to keep the code's dates, or send both as null to remove them."
  ),
  serviceDateUntil: administrationServiceDate(
    "Last reservation start date (Prague) the code applies to. Send it with serviceDateFrom; omit both to keep the code's dates, or send both as null to remove them."
  ),
}).check(administrationDiscountCodeWindow, administrationServiceDateWindow);
export type AdministrationDiscountCodeConfigurationInput =
  typeof AdministrationDiscountCodeConfigurationInput.Type;

export const AdministrationExistingDiscountCodeCreateInput = Schema.Struct({
  discountId: AdministrationStoredDiscountId,
  ...AdministrationDiscountCodeConfigurationInput.fields,
}).check(administrationDiscountCodeWindow, administrationServiceDateWindow);
export type AdministrationExistingDiscountCodeCreateInput =
  typeof AdministrationExistingDiscountCodeCreateInput.Type;

const administrationVoucherCredit = AdministrationMoney.check(
  Schema.makeFilter(
    (credit) =>
      Number.isInteger(credit.value) &&
      credit.value > 0 &&
      credit.exponent === 2 &&
      (credit.currency === "CZK" || credit.currency === "EUR")
  )
);

const AdministrationDiscountSelection = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("existing"),
    discountId: AdministrationStoredDiscountId,
  }),
  Schema.Struct({
    kind: Schema.Literal("new"),
    discount: AdministrationDiscountDefinitionInput,
  }),
]);

export const AdministrationDiscountCodeCreateInput = Schema.Struct({
  code: AdministrationDiscountCodeConfigurationInput,
  discount: AdministrationDiscountSelection,
});
export type AdministrationDiscountCodeCreateInput =
  typeof AdministrationDiscountCodeCreateInput.Type;

export const AdministrationCustomerDiscountCodeCreateInput = Schema.Struct({
  customerId: AdministrationDotyposCustomerId,
  ...AdministrationDiscountCodeCreateInput.fields,
});
export type AdministrationCustomerDiscountCodeCreateInput =
  typeof AdministrationCustomerDiscountCodeCreateInput.Type;

export const AdministrationDiscountCodeUpdateInput = Schema.Struct({
  id: AdministrationDiscountCodeId,
  discountId: AdministrationStoredDiscountId,
  ...AdministrationDiscountCodeConfigurationInput.fields,
}).check(administrationDiscountCodeWindow, administrationServiceDateWindow);
export type AdministrationDiscountCodeUpdateInput =
  typeof AdministrationDiscountCodeUpdateInput.Type;

export const AdministrationVoucherConfigurationInput = Schema.Struct({
  code: AdministrationCanonicalPromotionCode,
  enabled: Schema.Boolean,
  validFrom: Schema.NullOr(AdministrationInstant),
  validUntil: Schema.NullOr(AdministrationInstant),
  credit: administrationVoucherCredit,
}).check(administrationDiscountCodeWindow);
export type AdministrationVoucherConfigurationInput =
  typeof AdministrationVoucherConfigurationInput.Type;

export const AdministrationVoucherCreateInput =
  AdministrationVoucherConfigurationInput;
export type AdministrationVoucherCreateInput =
  typeof AdministrationVoucherCreateInput.Type;

export const AdministrationCustomerVoucherCreateInput = Schema.Struct({
  customerId: AdministrationDotyposCustomerId,
  ...AdministrationVoucherConfigurationInput.fields,
}).check(administrationDiscountCodeWindow);
export type AdministrationCustomerVoucherCreateInput =
  typeof AdministrationCustomerVoucherCreateInput.Type;

export const AdministrationVoucherUpdateInput = Schema.Struct({
  id: AdministrationVoucherId,
  ...AdministrationVoucherConfigurationInput.fields,
}).check(administrationDiscountCodeWindow);
export type AdministrationVoucherUpdateInput =
  typeof AdministrationVoucherUpdateInput.Type;

export const ADMINISTRATION_DISCOUNT_MUTATION_KINDS = [
  "create-discount",
  "update-discount",
  "delete-discount",
  "create-code",
  "create-customer-code",
  "update-code",
  "delete-code",
  "add-code-customer",
  "remove-code-customer",
  "make-code-unrestricted",
  "create-voucher",
  "create-customer-voucher",
  "update-voucher",
  "delete-voucher",
  "add-voucher-customer",
  "remove-voucher-customer",
  "make-voucher-unrestricted",
  "set-customer-discount-group",
] as const;

export const AdministrationDiscountMutation = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("create-discount"),
    discount: AdministrationDiscountDefinitionInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("update-discount"),
    discount: AdministrationDiscountUpdateInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("delete-discount"),
    id: AdministrationStoredDiscountId,
  }),
  Schema.Struct({
    kind: Schema.Literal("create-code"),
    ...AdministrationDiscountCodeCreateInput.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal("create-customer-code"),
    ...AdministrationCustomerDiscountCodeCreateInput.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal("update-code"),
    code: AdministrationDiscountCodeUpdateInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("delete-code"),
    id: AdministrationDiscountCodeId,
  }),
  Schema.Struct({
    kind: Schema.Literal("add-code-customer"),
    codeId: AdministrationDiscountCodeId,
    customerId: AdministrationDotyposCustomerId,
  }),
  Schema.Struct({
    kind: Schema.Literal("remove-code-customer"),
    codeId: AdministrationDiscountCodeId,
    customerId: AdministrationDotyposCustomerId,
  }),
  Schema.Struct({
    kind: Schema.Literal("make-code-unrestricted"),
    codeId: AdministrationDiscountCodeId,
  }),
  Schema.Struct({
    kind: Schema.Literal("create-voucher"),
    voucher: AdministrationVoucherCreateInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("create-customer-voucher"),
    voucher: AdministrationCustomerVoucherCreateInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("update-voucher"),
    voucher: AdministrationVoucherUpdateInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("delete-voucher"),
    id: AdministrationVoucherId,
  }),
  Schema.Struct({
    kind: Schema.Literal("add-voucher-customer"),
    voucherId: AdministrationVoucherId,
    customerId: AdministrationDotyposCustomerId,
  }),
  Schema.Struct({
    kind: Schema.Literal("remove-voucher-customer"),
    voucherId: AdministrationVoucherId,
    customerId: AdministrationDotyposCustomerId,
  }),
  Schema.Struct({
    kind: Schema.Literal("make-voucher-unrestricted"),
    voucherId: AdministrationVoucherId,
  }),
  Schema.Struct({
    kind: Schema.Literal("set-customer-discount-group"),
    customerId: AdministrationDotyposCustomerId,
    discountGroupId: Schema.NullOr(AdministrationDotyposDiscountGroupId),
  }),
]);
export type AdministrationDiscountMutation =
  typeof AdministrationDiscountMutation.Type;

/**
 * Each discount mutation as an administration operation. Changing who may
 * claim a code or voucher, or a customer's discount group, is destructive:
 * `dhw` confirms it like a deletion.
 */
export const discountMutationOperations = {
  field: "mutation",
  discriminator: "kind",
  operations: {
    "create-discount": writeOperation({ idempotent: true }),
    "update-discount": writeOperation({ idempotent: true }),
    "delete-discount": destructiveOperation({
      idempotent: true,
      preview: readPreview("administration.getDiscountDashboard"),
    }),
    "create-code": writeOperation({ idempotent: true }),
    "create-customer-code": writeOperation({ idempotent: true }),
    "update-code": writeOperation({ idempotent: true }),
    "delete-code": destructiveOperation({
      idempotent: true,
      preview: readPreviewWithArguments(
        { codeId: "id" },
        "administration.getDiscountCode"
      ),
    }),
    "add-code-customer": destructiveOperation({
      idempotent: true,
      preview: readPreview("administration.getDiscountCode"),
    }),
    "remove-code-customer": destructiveOperation({
      idempotent: true,
      preview: readPreview("administration.getDiscountCode"),
    }),
    "make-code-unrestricted": destructiveOperation({
      idempotent: true,
      preview: readPreview("administration.getDiscountCode"),
    }),
    "create-voucher": writeOperation({ idempotent: true }),
    "create-customer-voucher": writeOperation({ idempotent: true }),
    "update-voucher": writeOperation({ idempotent: true }),
    "delete-voucher": destructiveOperation({
      idempotent: true,
      preview: readPreviewWithArguments(
        { voucherId: "id" },
        "administration.getVoucher"
      ),
    }),
    "add-voucher-customer": destructiveOperation({
      idempotent: true,
      preview: readPreview("administration.getVoucher"),
    }),
    "remove-voucher-customer": destructiveOperation({
      idempotent: true,
      preview: readPreview("administration.getVoucher"),
    }),
    "make-voucher-unrestricted": destructiveOperation({
      idempotent: true,
      preview: readPreview("administration.getVoucher"),
    }),
    "set-customer-discount-group": destructiveOperation({
      idempotent: true,
      preview: readPreview("administration.getCustomer"),
    }),
  } satisfies Record<
    AdministrationDiscountMutation["kind"],
    AdministrationOperationBehavior["Service"]
  >,
};

export const AdministrationDiscountMutationResult = Schema.Struct({
  kind: Schema.Literals(ADMINISTRATION_DISCOUNT_MUTATION_KINDS),
  createdDiscountId: Schema.NullOr(AdministrationStoredDiscountId),
  createdCodeId: Schema.NullOr(AdministrationDiscountCodeId),
  createdVoucherId: Schema.NullOr(AdministrationVoucherId).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  ),
});
export type AdministrationDiscountMutationResult =
  typeof AdministrationDiscountMutationResult.Type;

export const AdministrationDiscount = Schema.Struct({
  id: AdministrationStoredDiscountId,
  labels: Schema.Struct({
    "en-US": Schema.String,
    "cs-CZ": Schema.String,
  }),
  adjustment: AdministrationDiscountAdjustment,
  products: Schema.Array(AdministrationWorkspaceProductTarget),
  codeCount: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type AdministrationDiscount = typeof AdministrationDiscount.Type;

export const AdministrationCalendarSale = Schema.Struct({
  eventReference: Schema.optional(
    Schema.Union([
      AdministrationGoogleCalendarEventId,
      AdministrationGoogleCalendarICalUid,
    ])
  ),
  title: Schema.String,
  description: Schema.String,
  start: Schema.String,
  /** An all-day event's last day, or a timed one's end date-time. */
  end: Schema.String,
  status: Schema.String,
  eventUrl: Schema.String,
  association: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("associated"),
      discountId: AdministrationStoredDiscountId,
      discountLabel: Schema.String,
      /** Customers never get the sale, because the event can't be read as one. */
      withheldFromCustomers: Schema.optionalKey(Schema.Boolean),
    }),
    Schema.Struct({ kind: Schema.Literal("missing-description") }),
    Schema.Struct({ kind: Schema.Literal("invalid-description") }),
    Schema.Struct({
      kind: Schema.Literal("missing-discount"),
      discountId: AdministrationStoredDiscountId,
    }),
  ]),
});
export type AdministrationCalendarSale = typeof AdministrationCalendarSale.Type;

export const AdministrationDiscountDashboard = Schema.Struct({
  discounts: Schema.Array(AdministrationDiscount),
  codes: Schema.Array(AdministrationDiscountCode),
  vouchers: Schema.Array(AdministrationVoucher).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([]))
  ),
  calendar: Schema.Struct({
    events: Schema.Array(AdministrationCalendarSale),
    unavailable: Schema.Boolean,
    calendarUrl: Schema.String,
    from: Schema.String,
    to: Schema.String,
  }),
});
export type AdministrationDiscountDashboard =
  typeof AdministrationDiscountDashboard.Type;

export const AdministrationDiscountCodeDetail = Schema.Struct({
  code: AdministrationDiscountCode,
  discountLabel: Schema.String,
  customers: Schema.Array(
    Schema.Struct({
      customerId: AdministrationDotyposCustomerId,
      customer: Schema.NullOr(AdministrationExternalCustomer),
    })
  ),
  claims: Schema.Array(AdministrationDiscountCodeClaim),
});
export type AdministrationDiscountCodeDetail =
  typeof AdministrationDiscountCodeDetail.Type;

export const AdministrationVoucherDetail = Schema.Struct({
  voucher: AdministrationVoucher,
  customers: Schema.Array(
    Schema.Struct({
      customerId: AdministrationDotyposCustomerId,
      customer: Schema.NullOr(AdministrationExternalCustomer),
    })
  ),
  claims: Schema.Array(AdministrationVoucherClaim),
});
export type AdministrationVoucherDetail =
  typeof AdministrationVoucherDetail.Type;

export const CliSessionAdministration = Schema.Struct({
  ...CliSession.fields,
  revokedAt: Schema.NullOr(Schema.String),
});
export type CliSessionAdministration = typeof CliSessionAdministration.Type;

export const RenameCliSession = Schema.Struct({ clientName: CliClientName });
export type RenameCliSession = typeof RenameCliSession.Type;

export const CliSessionMutationResult = Schema.Struct({
  changed: Schema.Boolean,
});
export type CliSessionMutationResult = typeof CliSessionMutationResult.Type;

export const AdminCliApi = HttpApiGroup.make("cli")
  .add(
    HttpApiEndpoint.get("getInfo", "/info", {
      success: AdminCliInfo,
    }).annotate(CliOnly, {
      reason: "Reports the server's dhw compatibility to the CLI.",
    })
  )
  .add(
    HttpApiEndpoint.post("startAuthentication", "/auth", {
      payload: StartCliAuthentication,
      success: StartedCliAuthentication,
      error: [
        CliAuthenticationRateLimited.schema,
        CliServiceUnavailable.schema,
      ],
    }).annotate(CliOnly, {
      reason: "CLI sign-in handshake; it hands out CLI credentials.",
    })
  )
  .add(
    HttpApiEndpoint.get("getAuthenticationStatus", "/status", {
      query: { code: CliAuthenticationCode },
      success: CliAuthenticationStatus,
      error: CliServiceUnavailable.schema,
    }).annotate(CliOnly, {
      reason: "CLI sign-in handshake; it hands out CLI credentials.",
    })
  )
  .add(
    HttpApiEndpoint.post("exchangeGrant", "/grant", {
      payload: ExchangeCliGrant,
      success: GrantedCliSession,
      error: [CliGrantRejected.schema, CliServiceUnavailable.schema],
    }).annotate(CliOnly, {
      reason: "CLI sign-in handshake; it hands out CLI credentials.",
    })
  )
  .add(
    HttpApiEndpoint.get("getCurrentSession", "/session", {
      success: CliSession,
    })
      .middleware(CliBearerAuthentication)
      .annotate(CliOnly, { reason: "Reports the calling CLI session." })
  )
  .prefix("/api/v1/cli");

/**
 * The first `dhw` that decodes every invoice `source`, including invoices
 * issued through an AI assistant. Released binaries fail to decode a
 * `source` they don't know, such as `assistant`, and declared no
 * `CliInputInvalid` on the invoice reads, so an older one is refused with a
 * `CliServiceUnavailable` it prints.
 */
export const invoicesMinimumDhwVersion = DhwVersion.make("1.25.0");

/**
 * The first `dhw` that decodes the reservation detail and sends the
 * cancellation input in their current shape. Released binaries before it
 * decode a different detail and send a different input, and declared no
 * `CliInputInvalid` on either operation, so an older one is refused with a
 * `CliServiceUnavailable` it prints.
 */
export const reservationsMinimumDhwVersion = DhwVersion.make("1.36.1");

export const AdminCliAdministrationApi = HttpApiGroup.make("administration")
  .add(
    HttpApiEndpoint.get("getOverview", "/overview", {
      success: AdministrationOverview,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get(
      "getReservationActivity",
      "/overview/reservation-activity",
      { success: AdministrationReservationActivity }
    ).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("listReservations", "/reservations", {
      query: AdministrationReservationQuery,
      success: AdministrationReservationPage,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get(
      "getReservationAudit",
      "/reservations/:reservationId/audit",
      {
        params: { reservationId: AdministrationWorkspaceReservationId },
        query: AdministrationReservationAuditQuery,
        success: AdministrationReservationAuditPage,
        error: CliResourceNotFound.schema,
      }
    ).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("getReservation", "/reservations/:reservationId", {
      params: { reservationId: AdministrationWorkspaceReservationId },
      success: AdministrationReservationDetail,
      error: CliResourceNotFound.schema,
    })
      .annotate(AdministrationOperationBehavior, readOperation)
      .pipe(requiresDhw(reservationsMinimumDhwVersion, "CliServiceUnavailable"))
  )
  .add(
    HttpApiEndpoint.post(
      "cancelReservation",
      "/reservations/:reservationId/cancellation",
      {
        params: { reservationId: AdministrationWorkspaceReservationId },
        payload: AdministrationReservationCancellationInput,
        success: AdministrationReservationCancellationResult,
        error: [
          CliMutationRejected.schema,
          CliResourceNotFound.schema,
          CliServiceUnavailable.schema,
        ],
      }
    )
      .annotate(HttpApi.PayloadParseOptions, administrationInputParseOptions)
      .annotate(
        AdministrationOperationBehavior,
        destructiveOperation({
          idempotent: false,
          preview: readPreview("administration.getReservation"),
        })
      )
      .pipe(requiresDhw(reservationsMinimumDhwVersion, "CliServiceUnavailable"))
  )
  .add(
    HttpApiEndpoint.post(
      "restoreReservation",
      "/reservations/:reservationId/restoration",
      {
        params: { reservationId: AdministrationWorkspaceReservationId },
        payload: AdministrationReservationRestorationInput,
        success: AdministrationReservationRestorationResult,
        error: [
          CliMutationRejected.schema,
          CliResourceNotFound.schema,
          CliServiceUnavailable.schema,
        ],
      }
    )
      .annotate(HttpApi.PayloadParseOptions, administrationInputParseOptions)
      .annotate(
        AdministrationOperationBehavior,
        destructiveOperation({
          idempotent: false,
          preview: readPreview("administration.getReservation"),
        })
      )
  )
  .add(
    HttpApiEndpoint.post(
      "retryReservationWithdrawal",
      "/reservations/:reservationId/withdrawal/retry",
      {
        params: { reservationId: AdministrationWorkspaceReservationId },
        success: AdministrationWithdrawalRetryResult,
        error: [CliResourceNotFound.schema, CliServiceUnavailable.schema],
      }
    ).annotate(
      AdministrationOperationBehavior,
      destructiveOperation({
        idempotent: false,
        preview: readPreview("administration.getReservation"),
      })
    )
  )
  .add(
    HttpApiEndpoint.get("listHeldPassWithdrawals", "/passes/held-withdrawals", {
      success: AdministrationHeldPassWithdrawals,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("listHeldPassChanges", "/passes/held-changes", {
      success: AdministrationHeldPassChanges,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.post(
      "retryPassWithdrawal",
      "/passes/:passId/withdrawal/retry",
      {
        params: { passId: AdministrationPassId },
        success: AdministrationPassWithdrawalRetryResult,
        error: [CliResourceNotFound.schema, CliServiceUnavailable.schema],
      }
    ).annotate(
      AdministrationOperationBehavior,
      destructiveOperation({
        idempotent: false,
        preview: readPreview("administration.listHeldPassWithdrawals"),
      })
    )
  )
  .add(
    HttpApiEndpoint.post(
      "backfillReservationProductDetails",
      "/reservations/product-details-backfill",
      {
        payload: AdministrationReservationProductDetailsBackfillInput,
        success: AdministrationReservationProductDetailsBackfillBatch,
        error: CliServiceUnavailable.schema,
      }
    )
      .annotate(HttpApi.PayloadParseOptions, administrationInputParseOptions)
      .annotate(
        AdministrationOperationBehavior,
        destructiveOperation({ idempotent: true, preview: dryRunPreview })
      )
  )
  .add(
    HttpApiEndpoint.post(
      "mutateReservationAccess",
      "/reservations/:reservationId/access",
      {
        params: { reservationId: AdministrationWorkspaceReservationId },
        payload: Schema.Struct({
          requestId: CliMutationRequestId,
          mutation: AdministrationReservationAccessMutation,
        }),
        success: AdministrationReservationAccessGrant,
        error: [
          CliMutationInProgress.schema,
          CliResourceNotFound.schema,
          CliMutationRejected.schema,
          CliServiceUnavailable.schema,
        ],
      }
    )
      .annotate(HttpApi.PayloadParseOptions, administrationInputParseOptions)
      .annotate(
        AdministrationOperationVariants,
        reservationAccessMutationOperations
      )
  )
  .add(
    HttpApiEndpoint.get("findReservation", "/reservations/find", {
      query: AdministrationReservationLookupQuery,
      success: AdministrationReservationLookupResult,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("listBookings", "/bookings", {
      query: AdministrationBookingQuery,
      success: AdministrationBookingPage,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("getBooking", "/bookings/:bookingId", {
      params: { bookingId: AdministrationDotyposReservationId },
      success: AdministrationBookingDetail,
      error: CliResourceNotFound.schema,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("listOrders", "/orders", {
      query: AdministrationOrderQuery,
      success: AdministrationOrderList,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("getOrder", "/orders/:orderId", {
      params: { orderId: AdministrationNexiOrderId },
      success: AdministrationOrder,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("listOperations", "/operations", {
      query: AdministrationOperationQuery,
      success: AdministrationOperationList,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("getOperation", "/operations/:operationId", {
      params: { operationId: AdministrationNexiOperationId },
      success: AdministrationOperationDetail,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("listCustomers", "/customers", {
      query: AdministrationCustomerQuery,
      success: AdministrationCustomerPage,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("searchCustomers", "/customers/search", {
      query: AdministrationCustomerSearchQuery,
      success: AdministrationCustomerSearchResult,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("getCustomer", "/customers/:customerId", {
      params: { customerId: AdministrationDotyposCustomerId },
      success: AdministrationCustomerDetail,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get(
      "getCustomerReservationActivity",
      "/customers/:customerId/reservation-activity",
      {
        params: { customerId: AdministrationDotyposCustomerId },
        success: AdministrationCustomerReservationActivity,
      }
    ).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get(
      "listCustomerReservations",
      "/customers/:customerId/reservations",
      {
        params: { customerId: AdministrationDotyposCustomerId },
        query: AdministrationCustomerReservationsQuery,
        success: AdministrationCustomerReservationPage,
      }
    ).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("getDiscountDashboard", "/discounts", {
      success: AdministrationDiscountDashboard,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("listDiscountGroups", "/discount-groups", {
      success: AdministrationDiscountGroupList,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("getDiscountCode", "/codes/:codeId", {
      params: { codeId: AdministrationDiscountCodeId },
      success: AdministrationDiscountCodeDetail,
      error: CliResourceNotFound.schema,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("getVoucher", "/vouchers/:voucherId", {
      params: { voucherId: AdministrationVoucherId },
      success: AdministrationVoucherDetail,
      error: CliResourceNotFound.schema,
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get("listInvoices", "/invoices", {
      query: AdministrationInvoiceQuery,
      success: AdministrationInvoicePage,
    })
      .annotate(AdministrationOperationBehavior, readOperation)
      .pipe(requiresDhw(invoicesMinimumDhwVersion, "CliServiceUnavailable"))
  )
  .add(
    HttpApiEndpoint.get("getInvoice", "/invoices/:invoiceId", {
      params: { invoiceId: AdministrationInvoiceId },
      success: AdministrationInvoiceDetail,
      error: [CliResourceNotFound.schema, CliServiceUnavailable.schema],
    })
      .annotate(AdministrationOperationBehavior, readOperation)
      .pipe(requiresDhw(invoicesMinimumDhwVersion, "CliServiceUnavailable"))
  )
  .add(
    HttpApiEndpoint.get("getInvoicePdf", "/invoices/:invoiceId/pdf", {
      params: { invoiceId: AdministrationInvoiceId },
      success: AdministrationInvoicePdf,
      error: [CliResourceNotFound.schema, CliServiceUnavailable.schema],
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    // The corrective document (credit note) of a cancelled invoice, archived
    // or not; an invoice that isn't cancelled has none.
    HttpApiEndpoint.get(
      "getInvoiceCorrectiveDocumentPdf",
      "/invoices/:invoiceId/corrective-document/pdf",
      {
        params: { invoiceId: AdministrationInvoiceId },
        success: AdministrationInvoicePdf,
        error: [CliResourceNotFound.schema, CliServiceUnavailable.schema],
      }
    ).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.get(
      "getInvoiceCreationDefaults",
      "/invoices/creation-defaults",
      { success: AdministrationInvoiceCreationDefaults }
    ).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    // A read: it renders the unsaved invoice and writes nothing. POST only
    // because it takes the invoice as a body.
    HttpApiEndpoint.post("previewInvoice", "/invoices/preview", {
      payload: AdministrationInvoiceCreateInput,
      success: AdministrationInvoicePdf,
      error: [CliMutationRejected.schema, CliServiceUnavailable.schema],
    })
      .annotate(HttpApi.PayloadParseOptions, administrationInputParseOptions)
      .annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.post("createInvoice", "/invoices", {
      payload: AdministrationInvoiceCreateInput,
      success: AdministrationInvoiceCreateResult,
      error: [
        CliMutationInProgress.schema,
        CliMutationRejected.schema,
        CliServiceUnavailable.schema,
      ],
    })
      .annotate(HttpApi.PayloadParseOptions, administrationInputParseOptions)
      .annotate(
        AdministrationOperationBehavior,
        destructiveOperation({
          idempotent: true,
          preview: readPreview("administration.previewInvoice"),
        })
      )
  )
  .add(
    HttpApiEndpoint.post("createStandaloneAccessCode", "/access-codes", {
      payload: AdministrationStandaloneAccessCodeCreateRequest,
      success: AdministrationStandaloneAccessCodeCreationOutcome,
      error: [
        CliMutationInProgress.schema,
        CliMutationRejected.schema,
        CliMutationUncertain.schema,
        CliServiceUnavailable.schema,
        CliStandaloneAccessCodeCleanupRequired.schema,
        CliStandaloneAccessCodeReconciled.schema,
      ],
    })
      .annotate(HttpApi.PayloadParseOptions, administrationInputParseOptions)
      .annotate(HttpApi.SuccessParseOptions, administrationInputParseOptions)
      .annotate(
        AdministrationOperationBehavior,
        destructiveOperation({ idempotent: true })
      )
  )
  .add(
    // Refused with the code email_already_accepted when the provider took the
    // email before with other content; its recipient most likely has it.
    HttpApiEndpoint.post("resendInvoice", "/invoices/:invoiceId/resend", {
      params: { invoiceId: AdministrationInvoiceId },
      success: AdministrationInvoiceRetryResult,
      error: [
        CliMutationRejected.schema,
        CliResourceNotFound.schema,
        CliServiceUnavailable.schema,
      ],
    }).annotate(
      AdministrationOperationBehavior,
      destructiveOperation({
        idempotent: false,
        preview: readPreview("administration.getInvoice"),
      })
    )
  )
  .add(
    // Issues the corrective document and sends the notices the plan in
    // `getInvoice` shows; a replay answers `already_cancelled` and sends
    // nothing again. Refusals carry a code: reservation_confirmation_required,
    // confirmation_stale, reservation_cancellation_in_progress (409), and
    // document_unavailable (503).
    HttpApiEndpoint.post("cancelInvoice", "/invoices/:invoiceId/cancellation", {
      params: { invoiceId: AdministrationInvoiceId },
      payload: AdministrationInvoiceCancellationInput,
      success: AdministrationInvoiceCancellationResult,
      error: [
        CliMutationRejected.schema,
        CliResourceNotFound.schema,
        CliServiceUnavailable.schema,
      ],
    })
      .annotate(HttpApi.PayloadParseOptions, administrationInputParseOptions)
      .annotate(
        AdministrationOperationBehavior,
        destructiveOperation({
          idempotent: true,
          preview: readPreview("administration.getInvoice"),
        })
      )
  )
  .add(
    // Hides a cancelled invoice from the Admin UI; the API still reads it.
    // A live invoice is refused with the code not_cancelled.
    HttpApiEndpoint.post("archiveInvoice", "/invoices/:invoiceId/archive", {
      params: { invoiceId: AdministrationInvoiceId },
      success: AdministrationInvoiceArchiveResult,
      error: [
        CliMutationRejected.schema,
        CliResourceNotFound.schema,
        CliServiceUnavailable.schema,
      ],
    }).annotate(
      AdministrationOperationBehavior,
      destructiveOperation({
        idempotent: true,
        preview: readPreview("administration.getInvoice"),
      })
    )
  )
  .add(
    HttpApiEndpoint.get("listSessions", "/sessions", {
      success: Schema.Array(CliSessionAdministration),
    }).annotate(AdministrationOperationBehavior, readOperation)
  )
  .add(
    HttpApiEndpoint.post("mutateDiscounts", "/discounts/mutations", {
      payload: Schema.Struct({
        requestId: CliMutationRequestId,
        mutation: AdministrationDiscountMutation,
      }),
      success: AdministrationDiscountMutationResult,
      error: [
        CliMutationInProgress.schema,
        CliMutationRejected.schema,
        CliResourceNotFound.schema,
      ],
    })
      .annotate(HttpApi.PayloadParseOptions, administrationInputParseOptions)
      .annotate(AdministrationOperationVariants, discountMutationOperations)
  )
  .add(
    HttpApiEndpoint.patch("renameSession", "/sessions/:sessionId", {
      params: { sessionId: CliSessionId },
      payload: RenameCliSession,
      success: CliSessionMutationResult,
      error: CliResourceNotFound.schema,
    }).annotate(
      AdministrationOperationBehavior,
      writeOperation({ idempotent: true })
    )
  )
  .add(
    HttpApiEndpoint.delete("revokeSession", "/sessions/:sessionId", {
      params: { sessionId: CliSessionId },
      success: CliSessionMutationResult,
    }).annotate(
      AdministrationOperationBehavior,
      destructiveOperation({
        idempotent: true,
        preview: readPreview("administration.listSessions"),
      })
    )
  )
  .pipe(administrationOperationGroup);
