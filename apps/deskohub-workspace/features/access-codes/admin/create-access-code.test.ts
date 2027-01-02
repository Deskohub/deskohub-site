import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  AdministrationInstant,
  AdministrationProviderCredentialId,
  AdministrationStandaloneAccessCodeAttemptId,
  type AdministrationStandaloneAccessCodeCreationOutcome,
  AdministrationStandaloneAccessCodeName,
  AdministrationStandaloneAccessCodePin,
} from "@deskohub/workspace-admin-api";
import { Result, Schema } from "effect";
import { m } from "@/features/administration/i18n";
import {
  type CreateStandaloneAccessCodeFormInput,
  createStandaloneAccessCodeFormDefaults,
  createStandaloneAccessCodeFormSchema,
  createStandaloneAccessCodeInputSchema,
  decodeCreateStandaloneAccessCodeResult,
  encodeCreateStandaloneAccessCodeResult,
  formatStandaloneAccessCodeDuration,
  isStandaloneAccessCodeLocalDateTime,
  isStandaloneAccessCodeWindowValid,
  shiftStandaloneAccessCodeLocalEnd,
  standaloneAccessCodeEarliestLocalEnd,
  standaloneAccessCodeElapsedHours,
  standaloneAccessCodeFailureNotice,
  toStandaloneAccessCodeCreationFailure,
} from "./create-access-code";

const validWindow = {
  name: "Booth A",
  startsAt: "2026-09-10T10:00",
  endsAt: "2026-09-10T12:00",
};

const createdOutcome: AdministrationStandaloneAccessCodeCreationOutcome = {
  outcome: "created",
  attemptId: Schema.decodeSync(AdministrationStandaloneAccessCodeAttemptId)(
    "01980000-0000-7000-8000-000000000042"
  ),
  providerCredentialId: Schema.decodeSync(AdministrationProviderCredentialId)(
    "fixture-pin-id"
  ),
  name: Schema.decodeSync(AdministrationStandaloneAccessCodeName)("Booth A"),
  startsAt: "2026-09-10T10:00",
  endsAt: "2026-09-10T12:00",
  issuedAt: AdministrationInstant.make("2026-09-10T09:00:00.000Z"),
  pin: Schema.decodeSync(AdministrationStandaloneAccessCodePin)("7654321"),
};

const cleanupTarget = {
  attemptId: Schema.decodeSync(AdministrationStandaloneAccessCodeAttemptId)(
    "01980000-0000-7000-8000-0000000000aa"
  ),
  name: Schema.decodeSync(AdministrationStandaloneAccessCodeName)(
    "Stale Booth"
  ),
};

describe("standalone access-code creation contract", () => {
  test("rejects excess properties and malformed attempt identifiers", async () => {
    const excess = await createStandaloneAccessCodeInputSchema[
      "~standard"
    ].validate({
      attemptId: "01980000-0000-7000-8000-000000000042",
      ...validWindow,
      deviceId: "extra",
    });
    expect(excess.issues).toBeDefined();

    const attemptId = await createStandaloneAccessCodeInputSchema[
      "~standard"
    ].validate({
      attemptId: "not-a-uuid",
      ...validWindow,
    });
    expect(attemptId.issues?.[0]?.path?.map(String)).toEqual(["attemptId"]);
  });

  test("accepts the confirmed cleanup attempt id beside the contract fields", async () => {
    const result = await createStandaloneAccessCodeInputSchema[
      "~standard"
    ].validate({
      attemptId: "01980000-0000-7000-8000-000000000042",
      ...validWindow,
      providerCredentialRemovedAttemptId:
        "01980000-0000-7000-8000-0000000000aa",
    });

    expect(result.issues).toBeUndefined();
  });
});

describe("standalone access-code local date-times", () => {
  test("accepts whole-hour site-local wall-clock values", () => {
    expect(isStandaloneAccessCodeLocalDateTime("2026-09-10T10:00")).toBe(true);
    expect(isStandaloneAccessCodeLocalDateTime("2026-09-10T10:30")).toBe(false);
    expect(isStandaloneAccessCodeLocalDateTime("2026-09-10")).toBe(false);
    expect(isStandaloneAccessCodeLocalDateTime("next week")).toBe(false);
  });

  test("rejects nonexistent spring-forward wall-clock times", () => {
    expect(isStandaloneAccessCodeLocalDateTime("2026-03-29T02:00")).toBe(false);
    expect(isStandaloneAccessCodeLocalDateTime("2026-03-29T01:00")).toBe(true);
    expect(isStandaloneAccessCodeLocalDateTime("2026-03-29T03:00")).toBe(true);
  });
});

describe("standalone access-code window arithmetic", () => {
  test("shifts the end across the spring-forward gap in elapsed hours", () => {
    expect(
      shiftStandaloneAccessCodeLocalEnd({
        startsAt: "2026-03-29T01:00",
        hours: 1,
      })
    ).toBe("2026-03-29T03:00");
    expect(
      standaloneAccessCodeElapsedHours({
        startsAt: "2026-03-29T01:00",
        endsAt: "2026-03-29T03:00",
      })
    ).toBe(1);
  });

  test("bounds the HTML end after the fall-back repeated hour", () => {
    expect(standaloneAccessCodeEarliestLocalEnd("2026-10-25T02:00")).toBe(
      "2026-10-25T03:00"
    );
    expect(standaloneAccessCodeEarliestLocalEnd("2026-09-10T10:00")).toBe(
      "2026-09-10T11:00"
    );
    expect(standaloneAccessCodeEarliestLocalEnd("2026-03-29T01:00")).toBe(
      "2026-03-29T03:00"
    );
    expect(
      isStandaloneAccessCodeWindowValid({
        startsAt: "2026-10-25T02:00",
        endsAt: "2026-10-25T02:00",
      })
    ).toBe(false);
    expect(
      isStandaloneAccessCodeWindowValid({
        startsAt: "2026-10-25T02:00",
        endsAt: "2026-10-25T03:00",
      })
    ).toBe(true);
  });

  test("counts the repeated fall-back hour in elapsed hours", () => {
    expect(
      standaloneAccessCodeElapsedHours({
        startsAt: "2026-10-25T01:00",
        endsAt: "2026-10-25T03:00",
      })
    ).toBe(3);
  });

  test("bounds the window between one and 672 elapsed hours", () => {
    const start = "2026-09-10T10:00";
    expect(
      isStandaloneAccessCodeWindowValid({
        startsAt: start,
        endsAt: shiftStandaloneAccessCodeLocalEnd({
          startsAt: start,
          hours: 1,
        }),
      })
    ).toBe(true);
    expect(
      isStandaloneAccessCodeWindowValid({
        startsAt: start,
        endsAt: shiftStandaloneAccessCodeLocalEnd({
          startsAt: start,
          hours: 672,
        }),
      })
    ).toBe(true);
    expect(
      isStandaloneAccessCodeWindowValid({
        startsAt: start,
        endsAt: shiftStandaloneAccessCodeLocalEnd({
          startsAt: start,
          hours: 673,
        }),
      })
    ).toBe(false);
    expect(
      isStandaloneAccessCodeWindowValid({ startsAt: start, endsAt: start })
    ).toBe(false);
  });

  test("counts every whole-hour duration exactly", () => {
    const start = "2026-09-10T10:00";
    const inexactHours = Array.from({ length: 672 }, (_, index) => index + 1)
      .filter(
        (hours) =>
          standaloneAccessCodeElapsedHours({
            startsAt: start,
            endsAt: shiftStandaloneAccessCodeLocalEnd({
              startsAt: start,
              hours,
            }),
          }) !== hours
      )
      .slice(0, 5);

    expect(inexactHours).toEqual([]);
  });
});

describe("standalone access-code action transport", () => {
  const alreadyCreatedOutcome: AdministrationStandaloneAccessCodeCreationOutcome =
    { ...createdOutcome, outcome: "already-created" as const };

  test("round-trips a created outcome through JSON transport", () => {
    const transport = encodeCreateStandaloneAccessCodeResult(
      Result.succeed(createdOutcome)
    );
    const decoded = decodeCreateStandaloneAccessCodeResult(
      JSON.parse(JSON.stringify(transport))
    );

    expect(Result.isSuccess(decoded)).toBe(true);
    if (Result.isSuccess(decoded)) {
      expect(decoded.success).toEqual(createdOutcome);
    }
  });

  test("round-trips an already-created outcome through structured clone", () => {
    const transport = encodeCreateStandaloneAccessCodeResult(
      Result.succeed(alreadyCreatedOutcome)
    );
    const decoded = decodeCreateStandaloneAccessCodeResult(
      structuredClone(transport)
    );

    expect(Result.isSuccess(decoded)).toBe(true);
    if (Result.isSuccess(decoded)) {
      expect(decoded.success).toEqual(alreadyCreatedOutcome);
    }
  });

  test("round-trips a target-bearing failure through JSON transport", () => {
    const transport = encodeCreateStandaloneAccessCodeResult(
      Result.fail({ outcome: "cleanup-required", cleanupTarget })
    );
    const decoded = decodeCreateStandaloneAccessCodeResult(
      JSON.parse(JSON.stringify(transport))
    );

    expect(Result.isFailure(decoded)).toBe(true);
    if (Result.isFailure(decoded)) {
      expect(decoded.failure).toEqual({
        outcome: "cleanup-required",
        cleanupTarget,
      });
    }
  });
});

describe("standalone access-code failure mapping", () => {
  test("reports a defect for target-bearing outcomes without a target", () => {
    expect(
      toStandaloneAccessCodeCreationFailure({ outcome: "ambiguous" })
    ).toBeNull();
    expect(
      toStandaloneAccessCodeCreationFailure({ outcome: "cleanup-required" })
    ).toBeNull();
  });
});

describe("standalone access-code form schema", () => {
  const validateForm = async (
    values: CreateStandaloneAccessCodeFormInput,
    locale: "en-US" | "cs-CZ" = "en-US"
  ) => {
    const result = await Schema.toStandardSchemaV1(
      createStandaloneAccessCodeFormSchema(locale)
    )["~standard"].validate(values);
    return result.issues
      ? Object.groupBy(
          result.issues.map((issue) => ({
            path: issue.path?.map(String).join(".") ?? "",
            message: issue.message,
          })),
          (issue) => issue.path
        )
      : result.value;
  };

  test("reports concise field errors for missing values", async () => {
    const issues = await validateForm(createStandaloneAccessCodeFormDefaults);

    expect(issues.name?.map(({ message }) => message)).toEqual([
      "Enter a name for this access code.",
    ]);
    expect(issues.startsAt?.map(({ message }) => message)).toEqual([
      "Choose a start time.",
    ]);
    expect(issues.endsAt?.map(({ message }) => message)).toEqual([
      "Choose an end time.",
    ]);
  });

  test("rejects out-of-window ends on the end field only", async () => {
    const issues = await validateForm({
      name: validWindow.name,
      startsAt: "2026-09-10T12:00",
      endsAt: "2026-09-10T10:00",
    });

    expect(issues).toEqual({
      endsAt: [
        {
          path: "endsAt",
          message: m.accessCodesWindowEndNotAfterStart({}, { locale: "en-US" }),
        },
      ],
    });
  });

  test("reports field errors in the route locale", async () => {
    const missing = await validateForm(
      createStandaloneAccessCodeFormDefaults,
      "cs-CZ"
    );
    expect(missing.name?.map(({ message }) => message)).toEqual([
      "Zadejte název tohoto přístupového kódu.",
    ]);

    const outOfWindow = await validateForm(
      {
        name: validWindow.name,
        startsAt: "2026-09-10T12:00",
        endsAt: "2026-09-10T10:00",
      },
      "cs-CZ"
    );
    expect(outOfWindow.endsAt?.map(({ message }) => message)).toEqual([
      m.accessCodesWindowEndNotAfterStart({}, { locale: "cs-CZ" }),
    ]);
  });

  test("keeps window errors off fields that are individually invalid", async () => {
    const issues = await validateForm({
      name: validWindow.name,
      startsAt: "2026-03-29T02:00",
      endsAt: "2026-03-29T01:00",
    });

    expect(issues.endsAt).toBeUndefined();
    expect(issues.startsAt?.map(({ message }) => message)).toEqual([
      "Choose a valid start time on the whole hour.",
    ]);
  });
});

describe("standalone access-code copy", () => {
  test("formats the window duration with the locale's plural forms", () => {
    expect(formatStandaloneAccessCodeDuration(1, "en-US")).toBe("1 hour");
    expect(formatStandaloneAccessCodeDuration(24, "en-US")).toBe("24 hours");
    expect(formatStandaloneAccessCodeDuration(1, "cs-CZ")).toBe("1 hodina");
    expect(formatStandaloneAccessCodeDuration(2, "cs-CZ")).toBe("2 hodiny");
    expect(formatStandaloneAccessCodeDuration(24, "cs-CZ")).toBe("24 hodin");
  });

  test("localizes the notice of each failure without lock cleanup", () => {
    expect(standaloneAccessCodeFailureNotice("in-progress", "en-US")).toBe(
      "This access code is already being created. Wait a moment and try again."
    );
    expect(standaloneAccessCodeFailureNotice("unavailable", "cs-CZ")).toBe(
      "Vytváření přístupových kódů je dočasně nedostupné. Zkuste to znovu za několik minut."
    );
  });
});
