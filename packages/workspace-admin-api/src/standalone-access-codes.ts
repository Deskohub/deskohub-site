import { Temporal } from "@js-temporal/polyfill";
import { Schema } from "effect";
import { uuidSchema } from "./identifiers";
import { AdministrationInstant } from "./instant";
import { WORKSPACE_SITE_TIME_ZONE } from "./site-time-zone";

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

export type StandaloneAccessCodeWindow = {
  readonly startsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime;
  readonly endsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime;
};

/** Which rule an access window breaks; both of its times are whole hours. */
export type StandaloneAccessCodeWindowIssue =
  | "end_not_after_start"
  | "too_long";

/** The rule `window` breaks, if any: what every surface that takes a window checks. */
export const findStandaloneAccessCodeWindowIssue = ({
  startsAt,
  endsAt,
}: StandaloneAccessCodeWindow): StandaloneAccessCodeWindowIssue | undefined => {
  const start = toWorkspaceSiteInstant(startsAt);
  const end = toWorkspaceSiteInstant(endsAt);
  const elapsedHours =
    Number(end.epochNanoseconds - start.epochNanoseconds) / 3_600_000_000_000;

  if (
    elapsedHours < ADMINISTRATION_STANDALONE_ACCESS_CODE_MINIMUM_DURATION_HOURS
  ) {
    return "end_not_after_start";
  }
  return elapsedHours >
    ADMINISTRATION_STANDALONE_ACCESS_CODE_MAXIMUM_DURATION_HOURS
    ? "too_long"
    : undefined;
};

/** The contract's own English wording of each broken window rule. */
export const standaloneAccessCodeWindowIssueMessages: Readonly<
  Record<StandaloneAccessCodeWindowIssue, string>
> = {
  end_not_after_start:
    "The end must be at least one whole hour after the start.",
  too_long: `The end must be at most ${ADMINISTRATION_STANDALONE_ACCESS_CODE_MAXIMUM_DURATION_HOURS / 24} days (${ADMINISTRATION_STANDALONE_ACCESS_CODE_MAXIMUM_DURATION_HOURS} hours) after the start.`,
};

const administrationStandaloneAccessCodeWindow =
  Schema.makeFilter<StandaloneAccessCodeWindow>((window) => {
    const issue = findStandaloneAccessCodeWindowIssue(window);
    return issue ? standaloneAccessCodeWindowIssueMessages[issue] : true;
  });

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
