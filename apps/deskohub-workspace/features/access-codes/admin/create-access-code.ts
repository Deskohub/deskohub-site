import {
  ADMINISTRATION_STANDALONE_ACCESS_CODE_MAXIMUM_DURATION_HOURS,
  ADMINISTRATION_STANDALONE_ACCESS_CODE_MINIMUM_DURATION_HOURS,
  AdministrationStandaloneAccessCodeAttemptId,
  AdministrationStandaloneAccessCodeCreateInput,
  type AdministrationStandaloneAccessCodeCreationOutcome,
  AdministrationWorkspaceSiteLocalWholeHourDateTime,
  findStandaloneAccessCodeWindowIssue,
  type StandaloneAccessCodeWindowIssue,
  standaloneAccessCodeWindowIssueMessages,
} from "@deskohub/workspace-admin-api";
import { WORKSPACE_SITE_TIME_ZONE } from "@deskohub/workspace-admin-api/site-time-zone";
import type { StandaloneAccessCodeCreationFailure } from "@deskohub/workspace-domain/features/access-codes/standalone-access-code-creation-failure";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Result, Schema } from "effect";
import { formatAdministrationDateTime } from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import { formatDuration } from "@/shared/utils/format-duration";
import {
  localDateTimeToInstant,
  localDateTimeToTemporalInstantString,
} from "@/shared/utils/temporal";
import type { StandaloneAccessCodeCreationOutcome } from "../standalone-access-code";

const nanosecondsPerHour = 3_600_000_000_000n;

export const createStandaloneAccessCodeInputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    attemptId: AdministrationStandaloneAccessCodeAttemptId,
    ...AdministrationStandaloneAccessCodeCreateInput.fields,
    providerCredentialRemovedAttemptId: Schema.optionalKey(
      AdministrationStandaloneAccessCodeAttemptId
    ),
  }).check(
    Schema.makeFilter<{
      readonly startsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime;
      readonly endsAt: AdministrationWorkspaceSiteLocalWholeHourDateTime;
    }>(
      (window) => {
        // The client validates the same window first with localized copy and
        // never renders action validation errors.
        const issue = findStandaloneAccessCodeWindowIssue(window);
        return (
          !issue || {
            path: ["endsAt"],
            issue: standaloneAccessCodeWindowIssueMessages[issue],
          }
        );
      }
    )
  ),
  { parseOptions: { errors: "all", onExcessProperty: "error" } }
);

export type CreateStandaloneAccessCodeInput = StandardSchemaV1.InferOutput<
  typeof createStandaloneAccessCodeInputSchema
>;

export { toStandaloneAccessCodeCreationFailure } from "@deskohub/workspace-domain/features/access-codes/standalone-access-code-creation-failure";

export type CreateStandaloneAccessCodeResult = Result.Result<
  AdministrationStandaloneAccessCodeCreationOutcome,
  StandaloneAccessCodeCreationFailure
>;

/**
 * Plain-data shape of the action result that survives Server Action
 * transport; the domain Result is rebuilt client-side by its decode helper.
 * A raw Result does not survive: JSON keeps `_tag` but moves the payload to
 * `value`, and structured clone keeps `.success` but drops `_tag`.
 */
export type CreateStandaloneAccessCodeTransport =
  | {
      readonly status: "succeeded";
      readonly outcome: AdministrationStandaloneAccessCodeCreationOutcome;
    }
  | {
      readonly status: "failed";
      readonly outcome: StandaloneAccessCodeCreationFailure;
    };

export const encodeCreateStandaloneAccessCodeResult = (
  result: CreateStandaloneAccessCodeResult
): CreateStandaloneAccessCodeTransport =>
  Result.match(result, {
    onSuccess: (outcome) => ({ status: "succeeded", outcome }),
    onFailure: (outcome) => ({ status: "failed", outcome }),
  });

export const decodeCreateStandaloneAccessCodeResult = (
  transport: CreateStandaloneAccessCodeTransport
): CreateStandaloneAccessCodeResult =>
  transport.status === "succeeded"
    ? Result.succeed(transport.outcome)
    : Result.fail(transport.outcome);

export const createStandaloneAccessCodeAttemptId =
  (): AdministrationStandaloneAccessCodeAttemptId =>
    Schema.decodeSync(AdministrationStandaloneAccessCodeAttemptId)(
      globalThis.crypto.randomUUID()
    );

export interface StandaloneAccessCodeWindowValues {
  readonly name: string;
  readonly startsAt: string;
  readonly endsAt: string;
}

/** Whether a value is a canonical whole-hour local time that exists on site. */
export const isStandaloneAccessCodeLocalDateTime = Schema.is(
  AdministrationWorkspaceSiteLocalWholeHourDateTime
);

export const standaloneAccessCodeElapsedHours = ({
  startsAt,
  endsAt,
}: Pick<StandaloneAccessCodeWindowValues, "startsAt" | "endsAt">) => {
  if (
    !isStandaloneAccessCodeLocalDateTime(startsAt) ||
    !isStandaloneAccessCodeLocalDateTime(endsAt)
  ) {
    return null;
  }
  // Exact integer arithmetic: multiplying by a floating-point reciprocal
  // made valid whole-hour durations such as 15 or 60 hours non-integer.
  const elapsedNanoseconds =
    localDateTimeToInstant({
      dateTime: endsAt,
      timeZone: WORKSPACE_SITE_TIME_ZONE,
    }).epochNanoseconds -
    localDateTimeToInstant({
      dateTime: startsAt,
      timeZone: WORKSPACE_SITE_TIME_ZONE,
    }).epochNanoseconds;
  return elapsedNanoseconds % nanosecondsPerHour === 0n
    ? Number(elapsedNanoseconds / nanosecondsPerHour)
    : null;
};

export const shiftStandaloneAccessCodeLocalEnd = ({
  startsAt,
  hours,
}: {
  readonly startsAt: string;
  readonly hours: number;
}) =>
  Temporal.PlainDateTime.from(startsAt)
    .toZonedDateTime(WORKSPACE_SITE_TIME_ZONE)
    .add({ hours })
    .toPlainDateTime()
    .toString({ smallestUnit: "minute" });

export const standaloneAccessCodeEarliestLocalEnd = (startsAt: string) => {
  let candidate = shiftStandaloneAccessCodeLocalEnd({
    startsAt,
    hours: ADMINISTRATION_STANDALONE_ACCESS_CODE_MINIMUM_DURATION_HOURS,
  });
  while (!isStandaloneAccessCodeWindowValid({ startsAt, endsAt: candidate })) {
    candidate = Temporal.PlainDateTime.from(candidate)
      .add({ hours: 1 })
      .toString({ smallestUnit: "minute" });
  }
  return candidate;
};

/** The contract's rule a window of two whole-hour times breaks, if any. */
const findWindowIssue = ({
  startsAt,
  endsAt,
}: Pick<StandaloneAccessCodeWindowValues, "startsAt" | "endsAt">) =>
  isStandaloneAccessCodeLocalDateTime(startsAt) &&
  isStandaloneAccessCodeLocalDateTime(endsAt)
    ? findStandaloneAccessCodeWindowIssue({ startsAt, endsAt })
    : undefined;

export const isStandaloneAccessCodeWindowValid = (
  values: Pick<StandaloneAccessCodeWindowValues, "startsAt" | "endsAt">
) =>
  isStandaloneAccessCodeLocalDateTime(values.startsAt) &&
  isStandaloneAccessCodeLocalDateTime(values.endsAt) &&
  !findWindowIssue(values);

/** The longest window in days and hours: clock changes make its days uneven. */
const longestWindow = (locale: Locale) => ({
  days: formatDuration(
    [
      {
        value:
          ADMINISTRATION_STANDALONE_ACCESS_CODE_MAXIMUM_DURATION_HOURS / 24,
        unit: "day",
      },
    ],
    locale
  ),
  hours: formatStandaloneAccessCodeDuration(
    ADMINISTRATION_STANDALONE_ACCESS_CODE_MAXIMUM_DURATION_HOURS,
    locale
  ),
});

/** The window's rules, shown before anything is entered. */
export const standaloneAccessCodeWindowHint = (locale: Locale) =>
  m.accessCodesWindowHint(longestWindow(locale), { locale });

/** What a window that breaks a rule says, next to the end it concerns. */
export const standaloneAccessCodeWindowIssueText = (
  issue: StandaloneAccessCodeWindowIssue,
  locale: Locale
) =>
  ({
    end_not_after_start: () =>
      m.accessCodesWindowEndNotAfterStart({}, { locale }),
    too_long: () =>
      m.accessCodesWindowTooLong(longestWindow(locale), { locale }),
  })[issue]();

const standaloneAccessCodeFormWholeHourDateTime = (
  emptyMessage: string,
  invalidMessage: string
) =>
  Schema.String.check(
    Schema.isNonEmpty({ message: emptyMessage }),
    Schema.makeFilter(
      (value) => value === "" || isStandaloneAccessCodeLocalDateTime(value),
      { message: invalidMessage }
    )
  );

const standaloneAccessCodeNameMaximumLength = 60;

export const createStandaloneAccessCodeFormSchema = (locale: Locale) =>
  Schema.Struct({
    name: Schema.Trim.check(
      Schema.isNonEmpty({
        message: m.accessCodesNameRequired({}, { locale }),
      }),
      Schema.isMaxLength(standaloneAccessCodeNameMaximumLength, {
        message: m.accessCodesNameTooLong(
          { maximum: standaloneAccessCodeNameMaximumLength },
          { locale }
        ),
      })
    ),
    startsAt: standaloneAccessCodeFormWholeHourDateTime(
      m.accessCodesStartRequired({}, { locale }),
      m.accessCodesStartInvalid({}, { locale })
    ),
    endsAt: standaloneAccessCodeFormWholeHourDateTime(
      m.accessCodesEndRequired({}, { locale }),
      m.accessCodesEndInvalid({}, { locale })
    ),
  }).check(
    Schema.makeFilter<{
      readonly startsAt: string;
      readonly endsAt: string;
    }>(
      (window) => {
        const issue = findWindowIssue(window);
        return (
          !issue || {
            path: ["endsAt"],
            issue: standaloneAccessCodeWindowIssueText(issue, locale),
          }
        );
      }
    )
  );

type StandaloneAccessCodeFormSchema = ReturnType<
  typeof createStandaloneAccessCodeFormSchema
>;

export type CreateStandaloneAccessCodeFormInput =
  StandaloneAccessCodeFormSchema["Encoded"];

export type CreateStandaloneAccessCodeFormValues =
  StandaloneAccessCodeFormSchema["Type"];

export const createStandaloneAccessCodeFormDefaults = {
  name: "",
  startsAt: "",
  endsAt: "",
} satisfies CreateStandaloneAccessCodeFormInput;

/** Formats a whole-hour site-local date-time of an access window. */
export const formatStandaloneAccessCodeLocalDateTime = (
  value: string,
  locale: Locale
) =>
  formatAdministrationDateTime(
    localDateTimeToTemporalInstantString({
      dateTime: value,
      timeZone: WORKSPACE_SITE_TIME_ZONE,
    }),
    locale
  );

export const formatStandaloneAccessCodeDuration = (
  hours: number,
  locale: Locale
) => formatDuration([{ value: hours, unit: "hour" }], locale);

const standaloneAccessCodeFailureNotices = {
  rejected: m.accessCodesFailureRejected,
  "in-progress": m.accessCodesFailureInProgress,
  unavailable: m.accessCodesFailureUnavailable,
  reconciled: m.accessCodesFailureReconciled,
} satisfies Record<
  Exclude<
    StandaloneAccessCodeCreationOutcome,
    "ambiguous" | "cleanup-required"
  >,
  typeof m.accessCodesFailureRejected
>;

/** The operator notice for a creation failure that needs no lock cleanup. */
export const standaloneAccessCodeFailureNotice = (
  outcome: keyof typeof standaloneAccessCodeFailureNotices,
  locale: Locale
) => standaloneAccessCodeFailureNotices[outcome]({}, { locale });

export const isSameStandaloneAccessCodeWindow = (
  left: StandaloneAccessCodeWindowValues,
  right: StandaloneAccessCodeWindowValues
) =>
  left.name === right.name &&
  left.startsAt === right.startsAt &&
  left.endsAt === right.endsAt;
