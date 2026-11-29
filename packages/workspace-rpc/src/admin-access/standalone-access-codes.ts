import { WORKSPACE_SITE_TIME_ZONE } from "@deskohub/workspace-admin-api/site-time-zone";
import { Temporal } from "@js-temporal/polyfill";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "../cache-tags";
import { CallerContext, RequireAdministrator } from "../caller";

// The standalone access-code wire schemas, mirrored so this contract bundles
// without the admin API package; the brands match, so values pass between
// the two.
const uuid = Schema.String.check(
  Schema.isPattern(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  )
);

const AdministrationStandaloneAccessCodeAttemptId = uuid
  .pipe(Schema.brand("StandaloneAccessCodeAttemptId"))
  .annotate({
    identifier: "AdministrationStandaloneAccessCodeAttemptId",
    description:
      "Client-supplied identifier that keeps standalone access-code creation idempotent across retries.",
  });

const AdministrationStandaloneAccessCodeName = Schema.Trim.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(60)
)
  .pipe(Schema.brand("StandaloneAccessCodeName"))
  .annotate({
    identifier: "AdministrationStandaloneAccessCodeName",
    description:
      "Trimmed access label of at most 60 characters, matching the lock provider's access-name bound.",
  });

const AdministrationStandaloneAccessCodeCleanupTarget = Schema.Struct({
  attemptId: AdministrationStandaloneAccessCodeAttemptId,
  name: AdministrationStandaloneAccessCodeName,
}).annotate({
  identifier: "AdministrationStandaloneAccessCodeCleanupTarget",
  description:
    "The single ambiguous standalone access-code creation attempt the operator must inspect in the lock provider, identified by attempt id and stored access-code name; a later confirmation names this exact attempt.",
});

const AdministrationInstant = Schema.String.check(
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

const isWorkspaceSiteLocalWholeHourDateTime = (value: string) => {
  try {
    const dateTime = Temporal.PlainDateTime.from(value);
    if (dateTime.toString({ smallestUnit: "minute" }) !== value) return false;
    if (
      dateTime.minute !== 0 ||
      dateTime.second !== 0 ||
      dateTime.millisecond !== 0 ||
      dateTime.microsecond !== 0 ||
      dateTime.nanosecond !== 0
    ) {
      return false;
    }
    const resolved = dateTime.toZonedDateTime(WORKSPACE_SITE_TIME_ZONE);
    return resolved.toPlainDateTime().equals(dateTime);
  } catch {
    return false;
  }
};

const AdministrationWorkspaceSiteLocalWholeHourDateTime = Schema.String.check(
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

// Only these fields reach the wire: the request spreads them without the
// admin API's duration-window check.
const standaloneAccessCodeWindowFields = {
  name: AdministrationStandaloneAccessCodeName,
  startsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime,
  endsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime,
};

const AdministrationStandaloneAccessCodePin = Schema.String.check(
  Schema.isPattern(/^[0-9]{7,9}$/)
)
  .pipe(Schema.brand("StandaloneAccessCodePin"))
  .annotate({
    identifier: "AdministrationStandaloneAccessCodePin",
    description:
      "Seven-to-nine-digit access PIN, disclosed only by the created outcome.",
    credential: true,
  });

const AdministrationProviderCredentialId = Schema.NonEmptyString.pipe(
  Schema.brand("ProviderCredentialId")
).annotate({
  identifier: "AdministrationProviderCredentialId",
  description: "Opaque credential identifier assigned by the access provider.",
});

const AdministrationStandaloneAccessCodeResult = Schema.Struct({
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

export const AdministrationStandaloneAccessCodeCreationOutcome = Schema.Union([
  Schema.Struct({
    ...AdministrationStandaloneAccessCodeResult.fields,
    outcome: Schema.Literal("created"),
    pin: AdministrationStandaloneAccessCodePin,
  }),
  Schema.Struct({
    ...AdministrationStandaloneAccessCodeResult.fields,
    outcome: Schema.Literal("already-created"),
  }),
]).annotate({
  identifier: "AdministrationStandaloneAccessCodeCreationOutcome",
  description:
    "Standalone access-code creation outcome; the created variant discloses the one-time PIN, the already-created replay variant structurally cannot.",
});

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
  ...standaloneAccessCodeWindowFields,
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
