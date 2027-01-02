import { describe, expect, mock, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationActorEmail,
  AdministrationCustomerReservationActivity,
  AdministrationDiscountCodeId,
  AdministrationDiscountGroupList,
  AdministrationDotyposCustomerId,
  AdministrationInvoiceCreateInput,
  AdministrationInvoiceCreationDefaults,
  AdministrationInvoiceId,
  AdministrationOverview,
  AdministrationPassId,
  AdministrationReservationActivity,
  type AdministrationReservationDetailType,
  type AdministrationReservationPaymentFactsType,
  type AdministrationReservationRestorationResultType,
  AdministrationStandaloneAccessCodeAttemptId,
  type AdministrationStandaloneAccessCodeAttemptIdType,
  type AdministrationStandaloneAccessCodeCreateInputType,
  AdministrationStandaloneAccessCodeCreationOutcome,
  type AdministrationStandaloneAccessCodeCreationOutcomeType,
  AdministrationStandaloneAccessCodeName,
  AdministrationVoucherId,
  AdministrationWorkspaceReservationId,
  CliAccessToken,
  type CliAccessTokenType,
  CliMutationRejected,
  CliMutationUncertain,
  CliServiceUnavailable,
  CliSessionId,
  type CliSessionType,
  CliStandaloneAccessCodeCleanupRequired,
  CliStandaloneAccessCodeReconciled,
  standaloneAccessCodeWindowIssueMessages,
  toAdministrationActorName,
} from "@deskohub/workspace-admin-api";
import { Console, Effect, Exit, Layer, Option, Redacted, Schema } from "effect";
import { Command } from "effect/cli";
import { AccessCodeAttemptStore } from "./access-codes/access-code-attempt-store.service";
import { WorkspaceAdminApiClient } from "./api/workspace-admin-api-client.service";
import { AuthenticationService } from "./authentication/authentication.service";
import { dhwCommand } from "./command";
import { DhwConfig } from "./config/dhw-config.service";
import { PlatformLive } from "./platform";
import { describeReservationChange } from "./reservation-change-output";
import {
  UnreachedClientIdentity,
  UnreachedUpdateService,
} from "./testing/unreached-command-services";

const syntheticEmail = testEmailAddress("synthetic");

const previewInvoiceInput = Schema.decodeUnknownSync(
  AdministrationInvoiceCreateInput
)({
  invoiceId: "01980000-0000-7000-8000-000000000019",
  customer: {
    kind: "new",
    details: {
      kind: "person",
      email: syntheticEmail,
      firstName: "Synthetic",
      lastName: "Customer",
      address: {
        line1: "Test street 1",
        city: "Prague",
        postalCode: "100 00",
        country: "CZ",
      },
    },
  },
  locale: "cs-CZ",
  serviceDate: "2026-08-10",
  payment: { status: "due", date: "2026-08-24" },
  currency: "CZK",
  lines: [{ description: "Synthetic service", price: "1000" }],
});

const accessToken = Schema.decodeUnknownSync(CliAccessToken)("a".repeat(43));
const sessionId = Schema.decodeUnknownSync(CliSessionId)(
  "01980000-0000-7000-8000-000000000000"
);
const codeId = Schema.decodeUnknownSync(AdministrationDiscountCodeId)(
  "01980000-0000-7000-8000-000000000001"
);
const voucherId = Schema.decodeUnknownSync(AdministrationVoucherId)(
  "01980000-0000-7000-8000-000000000002"
);
const reservationId = Schema.decodeUnknownSync(
  AdministrationWorkspaceReservationId
)("reservation-test");
const cleanupTargetAttemptId = Schema.decodeUnknownSync(
  AdministrationStandaloneAccessCodeAttemptId
)("01980000-0000-7000-8000-000000000043");
const cleanupTarget = {
  attemptId: cleanupTargetAttemptId,
  name: Schema.decodeUnknownSync(AdministrationStandaloneAccessCodeName)(
    "Booth A"
  ),
};
const session = {
  id: sessionId,
  approvedBy: null,
  approvedByEmail: null,
  clientName: "test client",
  cliVersion: "1.3.0",
  buildTarget: "development" as const,
  createdAt: "2026-08-10T10:00:00.000Z",
  lastUsedAt: "2026-08-10T10:00:00.000Z",
  expiresAt: null,
};
const accountApproverEmail = AdministrationActorEmail.make(
  testEmailAddress("admin")
);
const accountApprover = {
  approvedBy: toAdministrationActorName(accountApproverEmail),
  approvedByEmail: accountApproverEmail,
};
const createdAccessCodeOutcome = Schema.decodeUnknownSync(
  AdministrationStandaloneAccessCodeCreationOutcome
)({
  outcome: "created",
  attemptId: "01980000-0000-7000-8000-000000000042",
  providerCredentialId: "pin-1",
  name: "Booth A",
  startsAt: "2026-09-10T10:00",
  endsAt: "2026-09-10T12:00",
  issuedAt: "2026-09-10T08:00:00Z",
  pin: "7654321",
}) satisfies AdministrationStandaloneAccessCodeCreationOutcomeType;
const alreadyCreatedAccessCodeOutcome = Schema.decodeUnknownSync(
  AdministrationStandaloneAccessCodeCreationOutcome
)({
  outcome: "already-created",
  attemptId: "01980000-0000-7000-8000-000000000042",
  providerCredentialId: "pin-1",
  name: "Booth A",
  startsAt: "2026-09-10T10:00",
  endsAt: "2026-09-10T12:00",
  issuedAt: "2026-09-10T08:00:00Z",
}) satisfies AdministrationStandaloneAccessCodeCreationOutcomeType;

describe("dhw mutation commands", () => {
  test("requires reauthentication before a legacy session can create invoices", async () => {
    const { layer } = makeCommandLayer();

    const error = await runCommand(
      ["--json", "invoices", "create", "--input", "invoice.json", "--yes"],
      layer
    ).pipe(Effect.flip, Effect.runPromise);

    expect(error).toMatchObject({
      _tag: "AuthenticationRequiredError",
      message: expect.stringContaining("dhw auth"),
    });
  });

  test("reuses the invoice id from the input file across create retries", async () => {
    const invoiceId = "01980000-0000-7000-8000-000000000009";
    const inputPath = `/tmp/dhw-invoice-${crypto.randomUUID()}.json`;
    const creations: unknown[] = [];
    const { layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      createInvoice: (_accessToken, input) =>
        Effect.sync(() => {
          creations.push(input);
          return {
            invoiceId: input.invoiceId,
            invoiceNumber: "WS-FV-2026-000001",
            changed: true,
            needsAttention: false,
          };
        }),
    });
    await Bun.write(
      inputPath,
      JSON.stringify({
        invoiceId,
        customer: {
          kind: "new",
          details: {
            kind: "person",
            email: syntheticEmail,
            firstName: "Synthetic",
            lastName: "Customer",
            address: {
              line1: "Test street 1",
              city: "Prague",
              postalCode: "100 00",
              country: "CZ",
            },
          },
        },
        locale: "cs-CZ",
        serviceDate: "2026-08-10",
        payment: { status: "due", date: "2026-08-24" },
        currency: "CZK",
        lines: [{ description: "Space rental", price: "1000" }],
      })
    );

    try {
      const args = [
        "--json",
        "invoices",
        "create",
        "--input",
        inputPath,
        "--yes",
      ];
      await runCommand(args, layer).pipe(Effect.runPromise);
      await runCommand(args, layer).pipe(Effect.runPromise);
    } finally {
      await Bun.file(inputPath).delete();
    }

    expect(creations).toHaveLength(2);
    expect(creations).toEqual([
      expect.objectContaining({ invoiceId }),
      expect.objectContaining({ invoiceId }),
    ]);
  });

  test("previews an invoice from a strict input file and writes the PDF", async () => {
    const directory = await mkdtemp(join(tmpdir(), "dhw-command-invoice-"));
    const inputPath = join(directory, "invoice.json");
    const outputPath = join(directory, "preview.pdf");
    const pdf = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]);
    const previews: unknown[] = [];
    const { layer, output } = makeCommandLayer({
      previewInvoice: (_accessToken, input) =>
        Effect.sync(() => {
          previews.push(input);
          return pdf;
        }),
    });
    await writeFile(inputPath, JSON.stringify(previewInvoiceInput));

    try {
      await runCommand(
        [
          "--json",
          "invoices",
          "preview",
          "--input",
          inputPath,
          "--output",
          outputPath,
        ],
        layer
      ).pipe(Effect.runPromise);

      expect(previews).toEqual([previewInvoiceInput]);
      expect(await readFile(outputPath)).toEqual(Buffer.from(pdf));
      expect(JSON.parse(output.join(""))).toEqual({
        invoiceId: previewInvoiceInput.invoiceId,
        path: outputPath,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("rejects invoice preview input with an unknown property before the API call", async () => {
    const directory = await mkdtemp(join(tmpdir(), "dhw-command-invoice-"));
    const inputPath = join(directory, "invoice.json");
    const previews: unknown[] = [];
    const { layer } = makeCommandLayer({
      previewInvoice: (_accessToken, input) =>
        Effect.sync(() => {
          previews.push(input);
          return new Uint8Array();
        }),
    });
    await writeFile(
      inputPath,
      JSON.stringify({ ...previewInvoiceInput, unknownProperty: true })
    );

    try {
      const error = await runCommand(
        ["--json", "invoices", "preview", "--input", inputPath],
        layer
      ).pipe(Effect.flip, Effect.runPromise);

      expect(error).toMatchObject({ _tag: "InvalidMutationInputError" });
      expect(previews).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("prints invoice creation defaults as JSON", async () => {
    const defaults = Schema.decodeUnknownSync(
      AdministrationInvoiceCreationDefaults
    )({
      currencies: [{ code: "CZK", exponent: 2, name: "Czech koruna" }],
      defaultCurrency: "CZK",
      defaultServiceDate: "2026-08-10",
      defaultDueDate: "2026-08-24",
      suggestedVariableSymbol: "260810",
    });
    const { layer, output } = makeCommandLayer({
      getInvoiceCreationDefaults: () => Effect.succeed(defaults),
    });

    await runCommand(["--json", "invoices", "defaults"], layer).pipe(
      Effect.runPromise
    );

    expect(JSON.parse(output.join(""))).toEqual(defaults);
  });

  test("passes a decoded customer ID to the activity command and prints its JSON", async () => {
    const customerId = "customer-1";
    const decodedCustomerId = Schema.decodeUnknownSync(
      AdministrationDotyposCustomerId
    )(customerId);
    const activity = Schema.decodeUnknownSync(
      AdministrationCustomerReservationActivity
    )({
      from: "2026-08-01",
      to: "2026-08-02",
      dates: [{ date: "2026-08-01", count: 2, category: "meeting-room" }],
    });
    const requestedCustomerIds: AdministrationDotyposCustomerId[] = [];
    const { layer, output } = makeCommandLayer({
      getCustomerReservationActivity: (_accessToken, decodedCustomerId) =>
        Effect.sync(() => {
          requestedCustomerIds.push(decodedCustomerId);
          return activity;
        }),
    });

    await runCommand(
      ["--json", "customers", "activity", customerId],
      layer
    ).pipe(Effect.runPromise);

    expect(requestedCustomerIds).toEqual([decodedCustomerId]);
    expect(JSON.parse(output.join(""))).toEqual(activity);
  });

  test("requests one reservation audit page and prints its cursor in JSON", async () => {
    const reservationId = "01980000-0000-7000-8000-000000000001";
    const before = crypto.randomUUID();
    const page = { reservationId, events: [], nextBefore: crypto.randomUUID() };
    const getReservationAudit = mock(() => Effect.succeed(page));
    const { layer, output } = makeCommandLayer({ getReservationAudit });
    await runCommand(
      ["--json", "reservations", "audit", reservationId, "--before", before],
      layer
    ).pipe(Effect.runPromise);

    expect(getReservationAudit).toHaveBeenCalledWith(
      expect.anything(),
      reservationId,
      { before }
    );
    expect(JSON.parse(output.join(""))).toEqual(page);
  });

  test("prints the operator's answer beside the cancellation it decided", async () => {
    const reservationId = "01980000-0000-7000-8000-000000000001";
    const event = {
      id: crypto.randomUUID(),
      actorAccountId: "account",
      source: "dhw-cli",
      beforeState: "cancelling",
      afterState: "cancelled",
      reason: "cancellation_completed",
      occurredAt: "2026-08-01T10:00:00Z",
      correlationId: crypto.randomUUID(),
      administrationActionId: null,
      causedByEventId: crypto.randomUUID(),
      schemaVersion: 1,
    } as const;
    const { layer, output } = makeCommandLayer({
      getReservationAudit: () =>
        Effect.succeed({
          reservationId,
          events: [
            { ...event, cancelledInTime: false },
            { ...event, cancelledInTime: null },
          ],
          nextBefore: null,
        }),
    });
    await runCommand(["reservations", "audit", reservationId], layer).pipe(
      Effect.runPromise
    );

    const [answered, unasked] = output.join("\n").trim().split("\n");
    expect(answered?.split("\t")).toHaveLength(6);
    expect(unasked?.split("\t")).toHaveLength(5);
  });

  test("prints global reservation activity as JSON", async () => {
    const activity = Schema.decodeUnknownSync(
      AdministrationReservationActivity
    )({
      from: "2026-08-01",
      to: "2026-08-02",
      dates: [{ date: "2026-08-01", count: 2 }],
    });
    const { layer, output } = makeCommandLayer({
      getReservationActivity: () => Effect.succeed(activity),
    });

    await runCommand(["--json", "reservations", "activity"], layer).pipe(
      Effect.runPromise
    );

    expect(JSON.parse(output.join(""))).toEqual(activity);
  });

  test("prints unavailable global reservation activity for people", async () => {
    const activity = Schema.decodeUnknownSync(
      AdministrationReservationActivity
    )({
      from: "2026-08-01",
      to: "2026-08-02",
      dates: null,
    });
    const { layer, output } = makeCommandLayer({
      getReservationActivity: () => Effect.succeed(activity),
    });

    await runCommand(["reservations", "activity"], layer).pipe(
      Effect.runPromise
    );

    expect(output.join("")).toBe(
      "Reservation activity 2026-08-01 to 2026-08-02: unavailable"
    );
  });

  test("reports what needs attention in the overview", async () => {
    const overview = Schema.decodeUnknownSync(AdministrationOverview)({
      today: { completed: 1, unavailable: false, value: 2 },
      upcoming: { completed: 3, unavailable: false, value: 4 },
      lastSevenDays: { completed: 5, unavailable: false, value: 6 },
      uniqueCustomers: {
        customers: [],
        unavailable: false,
        value: 7,
      },
      newCustomers: {
        customers: [],
        unavailable: false,
        value: 8,
      },
      attention: { unavailable: false, value: 11 },
      refundAttention: { unavailable: false, value: 9 },
    });
    const { layer, output } = makeCommandLayer({
      getOverview: () => Effect.succeed(overview),
    });

    await runCommand(["--json", "overview"], layer).pipe(Effect.runPromise);

    expect(JSON.parse(output.join(""))).toMatchObject({
      attention: overview.attention,
      refundAttention: overview.refundAttention,
    });
    output.length = 0;
    await runCommand(["overview"], layer).pipe(Effect.runPromise);
    const lines = output.join("").split("\n");
    expect(lines.some((line) => line.includes("11"))).toBe(true);
    expect(lines.some((line) => line.includes("9"))).toBe(true);
  });

  test("requires explicit confirmation for non-interactive revocation", async () => {
    let revocations = 0;
    const { layer } = makeCommandLayer({
      revokeSession: () =>
        Effect.sync(() => {
          revocations += 1;
          return { changed: true };
        }),
    });

    const error = await runCommand(
      ["--json", "sessions", "revoke", sessionId],
      layer
    ).pipe(Effect.flip, Effect.runPromise);

    expect(error).toMatchObject({ _tag: "ConfirmationRequiredError" });
    expect(revocations).toBe(0);
  });

  test("retries only the confirmed reservation withdrawal and prints its result", async () => {
    const retries: string[] = [];
    const result = {
      outcome: "already_settled",
      withdrawal: {
        settlement: "settled",
        submittedAt: "2026-11-18T12:01:00Z",
        paidAmount: { value: 120_000, exponent: 2, currency: "CZK" },
        refundAmount: { value: 120_000, exponent: 2, currency: "CZK" },
        refundBasis: { kind: "full" },
        steps: [],
      },
    } as const;
    const { layer, output } = makeCommandLayer({
      retryReservationWithdrawal: (_accessToken, id) =>
        Effect.sync(() => {
          retries.push(id);
          return result;
        }),
    });

    await runCommand(
      ["--json", "reservations", "retry-withdrawal", "reservation-1", "--yes"],
      layer
    ).pipe(Effect.runPromise);

    expect(retries).toEqual(["reservation-1"]);
    expect(output).toEqual([JSON.stringify(result)]);
  });

  const passId = AdministrationPassId.make(
    "01980000-0000-7000-8000-000000000005"
  );
  const heldPassWithdrawal = {
    passId,
    product: "unlimited",
    submittedAt: "2026-12-01T08:00:00Z",
    refundAmount: { value: 450_000, exponent: 2, currency: "CZK" },
    settlement: "needs_attention",
    steps: [],
    isHeldUp: true,
    blocker: null,
    days: [
      {
        date: "2026-12-10",
        reason: "two-bookings",
        bookedOn: ["2026-12-10", "2027-01-05"],
      },
      {
        date: "2026-12-13",
        reason: "not-cancelled",
        bookedOn: ["2027-01-04"],
      },
      {
        date: "2026-12-11",
        reason: "moved-to-kept-day",
        bookedOn: ["2026-12-03"],
      },
    ],
    givenAwayDays: [{ date: "2026-12-12", bookedOn: ["2027-01-06"] }],
  } as const;

  test("lists each held-up pass change with the days that hold it up", async () => {
    const change = {
      passId,
      product: "unlimited",
      change: "validity",
      requestedAt: "2026-12-01T08:00:00Z",
      lastAttemptAt: "2026-12-01T10:00:00Z",
      isBeingUndone: true,
      days: ["2026-12-10", "2026-12-11"],
      undecidedBookings: [
        { reservationId: "undecided-reservation", day: "2026-12-12" },
      ],
    } as const;
    const unreleased = {
      passId: AdministrationPassId.make("01980000-0000-7000-8000-0000000000c9"),
      validFrom: "2026-12-05",
      days: [
        {
          date: "2026-12-20",
          reason: "two-bookings",
          bookedOn: ["2026-12-20", "2026-12-22"],
        },
        {
          date: "2026-12-24",
          reason: "not-cancelled",
          bookedOn: ["2026-12-28"],
        },
      ],
    } as const;
    const { layer, output } = makeCommandLayer({
      listHeldPassChanges: () =>
        Effect.succeed({
          total: 7,
          changes: [change],
          unreleased: { total: 13, passes: [unreleased] },
        }),
    });

    await runCommand(["passes", "held-changes"], layer).pipe(Effect.runPromise);

    const lines = output.join("\n");
    for (const shown of [
      "7",
      passId,
      change.change,
      change.requestedAt,
      change.lastAttemptAt,
      ...change.days,
      "2026-12-12",
      "dhw reservations cancel undecided-reservation --cancelled-in-time",
      "13",
      unreleased.passId,
      "two-bookings",
      "2026-12-20",
      "2026-12-22",
      "2026-12-24",
      "2026-12-28",
    ])
      expect(lines).toContain(shown);
  });

  test("lists each held-up pass withdrawal with the days that hold it up", async () => {
    const { layer, output } = makeCommandLayer({
      listHeldPassWithdrawals: () =>
        Effect.succeed({ total: 1, withdrawals: [heldPassWithdrawal] }),
    });

    await runCommand(["passes", "held-withdrawals"], layer).pipe(
      Effect.runPromise
    );

    const lines = output.join("\n");
    expect(lines).toContain(passId);
    for (const { date, reason, bookedOn } of heldPassWithdrawal.days) {
      expect(lines).toContain(date);
      expect(lines).toContain(reason);
      for (const booked of bookedOn) expect(lines).toContain(booked);
    }
    expect(lines).toContain("2026-12-12");
    expect(lines).toContain("2027-01-06");
  });

  test("retries only the confirmed pass withdrawal and prints its result", async () => {
    const retries: string[] = [];
    const result = {
      outcome: "failed",
      withdrawal: heldPassWithdrawal,
    } as const;
    const { layer, output } = makeCommandLayer({
      retryPassWithdrawal: (_accessToken, id) =>
        Effect.sync(() => {
          retries.push(id);
          return result;
        }),
    });

    await runCommand(
      ["--json", "passes", "retry-withdrawal", passId, "--yes"],
      layer
    ).pipe(Effect.runPromise);

    expect(retries).toEqual([passId]);
    expect(output).toEqual([JSON.stringify(result)]);
  });

  test("confirms reservation cancellation and forwards the email choice", async () => {
    const cancellations: unknown[] = [];
    const { layer } = makeCommandLayer({
      cancelReservation: (_accessToken, id, input) =>
        Effect.sync(() => {
          cancellations.push({ id, input });
          return {
            outcome: "cancelled",
            email: "sent",
            invoice: null,
          } as const;
        }),
    });

    await runCommand(
      [
        "--json",
        "reservations",
        "cancel",
        reservationId,
        "--force",
        "--send-cancellation-email",
        "--yes",
      ],
      layer
    ).pipe(Effect.runPromise);

    expect(cancellations).toEqual([
      {
        id: reservationId,
        input: {
          confirmedConsequences: { invoice: false, customerNotice: false },
          force: true,
          sendCancellationEmail: true,
        },
      },
    ]);
  });

  test("confirms a reservation cancellation's invoice consequence as it read it", async () => {
    const cancellations: unknown[] = [];
    const invoices = [
      { state: "live", customerNotice: "owed" },
      { state: "live", customerNotice: "not_owed" },
      { state: "cancelled", customerNotice: "owed" },
    ] as const;
    let read = 0;
    const { layer } = makeCommandLayer({
      getReservation: () =>
        Effect.succeed({
          reservation: reservationSummary,
          accessGrant: null,
          invoice: {
            id: "01980000-0000-7000-8000-0000000000b1",
            invoiceNumber: "WS-FV-2026-000001",
            archived: false,
            ...invoices[read++],
          },
        } as never),
      cancelReservation: (_accessToken, _id, input) =>
        Effect.sync(() => {
          cancellations.push(input.confirmedConsequences);
          return {
            outcome: "cancelled",
            email: "not_requested",
            invoice: null,
          } as const;
        }),
    });

    for (const _ of invoices) {
      await runCommand(
        ["--json", "reservations", "cancel", reservationId, "--yes"],
        layer
      ).pipe(Effect.runPromise);
    }

    expect(cancellations).toEqual([
      { invoice: true, customerNotice: true },
      { invoice: true, customerNotice: false },
      { invoice: false, customerNotice: false },
    ]);
  });

  test("cancels a reservation whose payment can't be read, and says so", async () => {
    const cancellations: unknown[] = [];
    const { errors, layer } = makeCommandLayer({
      getReservation: () =>
        Effect.succeed({
          reservation: reservationSummary,
          invoice: null,
          paymentFacts: {
            funding: "unavailable",
            amounts: [],
            passEntry: null,
          },
        } as never),
      cancelReservation: (_accessToken, id) =>
        Effect.sync(() => {
          cancellations.push(id);
          return {
            outcome: "cancelled",
            email: "not_requested",
            invoice: null,
          } as const;
        }),
    });
    await runCommand(
      ["reservations", "cancel", reservationId, "--yes"],
      layer
    ).pipe(Effect.runPromise);

    const shown = errors.join("\n");
    expect(shown).toContain(reservationSummary.customer.displayName);
    // The same booking without payment facts, so only its payment lines remain.
    const paymentLines = (
      funding: AdministrationReservationPaymentFactsType["funding"]
    ) => {
      const reservation = reservationSummary as never;
      const without = describeReservationChange({ reservation } as never);
      return describeReservationChange({
        reservation,
        paymentFacts: { funding, amounts: [], passEntry: null },
      }).filter((line) => !without.includes(line));
    };
    const unavailableLines = paymentLines("unavailable");
    expect(unavailableLines).not.toBeEmpty();
    for (const line of unavailableLines) expect(shown).toContain(line);
    for (const funding of ["free", "pass", "unpaid"] as const) {
      const lines = paymentLines(funding);
      expect(lines).not.toBeEmpty();
      for (const line of lines) expect(shown).not.toContain(line);
    }
    expect(cancellations).toEqual([reservationId]);
  });

  test.each(["cancel", "restore"] as const)(
    "shows whose reservation it will %s and its amounts",
    async (command) => {
      let changes = 0;
      const { errors, layer } = makeCommandLayer({
        getReservation: () =>
          Effect.succeed({
            reservation: reservationSummary,
            invoice: null,
            paymentFacts,
          } as never),
        cancelReservation: () =>
          Effect.sync(() => {
            changes++;
            return {
              outcome: "cancelled",
              email: "not_requested",
              invoice: null,
            } as const;
          }),
        restoreReservation: () =>
          Effect.sync(() => {
            changes++;
            return {
              outcome: "restored",
              email: "not_requested",
              access: "not_needed",
              invoice: null,
            } as const;
          }),
      });
      await runCommand(
        ["--json", "reservations", command, reservationId, "--yes"],
        layer
      ).pipe(Effect.runPromise);

      const shown = errors.join("\n");
      for (const fact of [
        "Synthetic Customer",
        "Meeting room",
        "2026-11-20",
        "450 CZK",
        "100 CZK",
        "350 CZK",
        "20 EUR",
      ]) {
        expect(shown).toContain(fact);
      }
      expect(changes).toBe(1);
    }
  );

  describe("finishing a booking cancelled only in Dotypos", () => {
    const bookingUpdatedAt = "2026-12-20T10:00:00.123456Z";
    const cancelWith = (
      dotyposCancellation: {
        bookingUpdatedAt: string;
        asksCancelledInTime: boolean;
      } | null,
      flags: readonly string[]
    ) => {
      const inputs: unknown[] = [];
      const { layer } = makeCommandLayer({
        getReservation: () =>
          Effect.succeed({
            reservation: reservationSummary,
            invoice: null,
            dotyposCancellation,
          } as never),
        cancelReservation: (_accessToken, _id, input) =>
          Effect.sync(() => {
            inputs.push(input.dotyposCancellation);
            return {
              outcome: "cancelled",
              email: "not_requested",
              invoice: null,
            } as const;
          }),
      });
      return runCommand(
        ["--json", "reservations", "cancel", reservationId, "--yes", ...flags],
        layer
      ).pipe(
        Effect.result,
        Effect.map((result) => ({ inputs, result })),
        Effect.runPromise
      );
    };

    test("names the booking as it was read", async () => {
      const { inputs } = await cancelWith(
        { bookingUpdatedAt, asksCancelledInTime: false },
        []
      );
      expect(inputs).toEqual([{ bookingUpdatedAt }]);
    });

    test.each([
      ["yes", true],
      ["no", false],
    ] as const)(
      "sends the answer %s when the server asks",
      async (flag, cancelledInTime) => {
        const { inputs } = await cancelWith(
          { bookingUpdatedAt, asksCancelledInTime: true },
          ["--cancelled-in-time", flag]
        );
        expect(inputs).toEqual([{ bookingUpdatedAt, cancelledInTime }]);
      }
    );

    test("cancels nothing without the answer", async () => {
      const { inputs, result } = await cancelWith(
        { bookingUpdatedAt, asksCancelledInTime: true },
        []
      );
      expect(result).toMatchObject({
        failure: { _tag: "InvalidMutationInputError" },
      });
      expect(inputs).toEqual([]);
    });

    test("sends nothing extra for a booking Dotypos still holds", async () => {
      const { inputs } = await cancelWith(null, ["--cancelled-in-time", "yes"]);
      expect(inputs).toEqual([undefined]);
    });
  });

  test("restores a reservation with the refund acknowledgement and email choice", async () => {
    const restorations: unknown[] = [];
    const result = {
      outcome: "restored",
      email: "sent",
      access: "issued",
      invoice: null,
    } as const;
    const { layer, output } = makeCommandLayer({
      restoreReservation: (_accessToken, id, input) =>
        Effect.sync(() => {
          restorations.push({ id, input });
          return result;
        }),
    });

    await runCommand(
      [
        "--json",
        "reservations",
        "restore",
        reservationId,
        "--acknowledge-refunded-payment",
        "--send-restoration-email",
        "--yes",
      ],
      layer
    ).pipe(Effect.runPromise);

    expect(restorations).toEqual([
      {
        id: reservationId,
        input: { acknowledgeRefundedPayment: true, sendRestorationEmail: true },
      },
    ]);
    expect(JSON.parse(output.join(""))).toEqual(result);
  });

  test("restores without acknowledging a refund or emailing unless asked", async () => {
    const restorations: unknown[] = [];
    const { layer } = makeCommandLayer({
      restoreReservation: (_accessToken, _id, input) =>
        Effect.sync(() => {
          restorations.push(input);
          return {
            outcome: "restored",
            email: "not_requested",
            access: "not_needed",
            invoice: null,
          } as const;
        }),
    });

    await runCommand(
      ["--json", "reservations", "restore", reservationId, "--yes"],
      layer
    ).pipe(Effect.runPromise);

    expect(restorations).toEqual([
      { acknowledgeRefundedPayment: false, sendRestorationEmail: false },
    ]);
  });

  describe("a restored reservation whose restore is unfinished", () => {
    const finish = async (
      owed: { readonly email: boolean; readonly invoice: boolean },
      flags: readonly string[] = []
    ) => {
      const restorations: unknown[] = [];
      const { errors, layer } = makeCommandLayer({
        getReservation: () =>
          Effect.succeed({
            reservation: reservationSummary,
            paymentFacts,
            restoration: null,
            restorationOwed: owed,
          } as never),
        restoreReservation: (_accessToken, _id, input) =>
          Effect.sync(() => {
            restorations.push(input);
            return {
              outcome: "already_confirmed",
              email: "not_requested",
              access: "not_needed",
              invoice: null,
            } as const;
          }),
      });
      await runCommand(
        ["reservations", "restore", reservationId, "--yes", ...flags],
        layer
      ).pipe(Effect.runPromise);
      return { confirmation: errors.join("\n").split("\n"), restorations };
    };
    const emailOwed = { email: true, invoice: false };

    test("sends or declines the owed email only when told to", async () => {
      const left = await finish(emailOwed);
      const sent = await finish(emailOwed, ["--send-restoration-email"]);
      const declined = await finish(emailOwed, ["--decline-restoration-email"]);

      expect(
        [left, sent, declined].map(({ restorations }) => restorations)
      ).toEqual([
        [{ acknowledgeRefundedPayment: false, sendRestorationEmail: false }],
        [{ acknowledgeRefundedPayment: false, sendRestorationEmail: true }],
        [
          {
            acknowledgeRefundedPayment: false,
            sendRestorationEmail: false,
            declineOwedRestorationEmail: true,
          },
        ],
      ]);
      // The confirmation tells the three apart.
      expect(
        new Set(
          [left, sent, declined].map(({ confirmation }) =>
            confirmation.join("\n")
          )
        ).size
      ).toBe(3);
    });

    test("confirms each owed item on its own line", async () => {
      const email = await finish(emailOwed);
      const both = await finish({ email: true, invoice: true });

      expect(both.confirmation).toHaveLength(email.confirmation.length + 1);
    });
  });

  test("requires explicit confirmation for non-interactive restoration", async () => {
    let restorations = 0;
    const { layer } = makeCommandLayer({
      restoreReservation: () =>
        Effect.sync(() => {
          restorations += 1;
          return {
            outcome: "restored",
            email: "not_requested",
            access: "not_needed",
            invoice: null,
          } as const;
        }),
    });

    const error = await runCommand(
      ["--json", "reservations", "restore", reservationId],
      layer
    ).pipe(Effect.flip, Effect.runPromise);

    expect(error).toMatchObject({ _tag: "ConfirmationRequiredError" });
    expect(restorations).toBe(0);
  });

  test("fails a refund refusal with the server's message, which names the refunded amount", async () => {
    const refusal = new CliMutationRejected({
      message: "Synthetic refund refusal naming 250.00 CZK",
    });
    const { layer, output } = makeCommandLayer({
      restoreReservation: () => Effect.fail(refusal),
    });

    const error = await runCommand(
      ["reservations", "restore", reservationId, "--yes"],
      layer
    ).pipe(Effect.flip, Effect.runPromise);

    expect(error).toBeInstanceOf(CliMutationRejected);
    expect(error).toMatchObject({ message: refusal.message });
    expect(output).toEqual([]);
  });

  test("reports each restore result field on one line and names the reservation when access failed", async () => {
    const reportLine = async (
      result: AdministrationReservationRestorationResultType
    ) => {
      const { layer, output } = makeCommandLayer({
        restoreReservation: () => Effect.succeed(result),
      });
      await runCommand(
        ["reservations", "restore", reservationId, "--yes"],
        layer
      ).pipe(Effect.runPromise);
      expect(output).toHaveLength(1);
      return output[0] ?? "";
    };
    const base = {
      outcome: "restored",
      email: "not_requested",
      access: "not_needed",
      invoice: null,
    } as const;
    const variations = {
      outcome: ["restored", "already_confirmed"],
      email: ["not_requested", "sent", "failed", "not_available"],
      access: ["issued", "failed", "not_needed"],
      invoice: [
        null,
        { outcome: "issued", invoiceId: null, invoiceNumber: "WS-2" },
        { outcome: "retrying", invoiceId: null, invoiceNumber: "WS-2" },
        { outcome: "retrying", invoiceId: null, invoiceNumber: null },
        { outcome: "failed", invoiceId: null, invoiceNumber: "WS-2" },
        { outcome: "failed", invoiceId: null, invoiceNumber: null },
        { outcome: "not_issued", invoiceId: null, invoiceNumber: null },
      ],
    } as const;

    for (const [field, values] of Object.entries(variations)) {
      const lines = [];
      for (const value of values) {
        lines.push(await reportLine({ ...base, [field]: value }));
      }
      // Each value of one field reads differently with the others fixed.
      expect(new Set(lines).size).toBe(values.length);
    }
    expect(await reportLine({ ...base, access: "failed" })).toContain(
      reservationId
    );
    expect(
      await reportLine({
        ...base,
        invoice: { outcome: "issued", invoiceId: null, invoiceNumber: "WS-2" },
      })
    ).toContain("WS-2");
  });

  test("states the new invoice before restoring only when the reservation's invoice was cancelled with it", async () => {
    const confirmation = async (issuesNewInvoice: boolean) => {
      const { errors, layer } = makeCommandLayer({
        getReservation: () =>
          Effect.succeed({
            reservation: reservationSummary,
            restoration: {
              cancellationEmailRecorded: false,
              issuesNewAccess: false,
              issuesNewInvoice,
              clearsRefundRequirement: false,
              refundedPayment: null,
            },
          } as never),
        restoreReservation: () =>
          Effect.succeed({
            outcome: "restored",
            email: "not_requested",
            access: "not_needed",
            invoice: null,
          }),
      });
      await runCommand(
        ["reservations", "restore", reservationId, "--yes"],
        layer
      ).pipe(Effect.runPromise);
      return errors.join("\n").split("\n");
    };

    const plain = await confirmation(false);
    const reissuing = await confirmation(true);

    // The consequence is one more line of the confirmation.
    expect(reissuing).toHaveLength(plain.length + 1);
    expect(reissuing.slice(0, plain.length)).toEqual(plain);
  });

  test("shows who booked a reservation for someone else", async () => {
    const output: string[] = [];
    const capturedOutput = Layer.succeed(Console.Console, {
      ...globalThis.console,
      log: (...args: ReadonlyArray<unknown>) => {
        output.push(args.join(" "));
      },
    } satisfies Console.Console);
    const detail = (author: AdministrationReservationDetailType["author"]) =>
      ({
        author,
        accessGrant: null,
        discounts: [],
        orders: [],
        paymentAttempts: [],
        unsettledPayments: [],
        reservation: {
          id: reservationId,
          customerId: "booked-for-customer",
          customer: null,
          date: "2026-08-10",
          startsAt: null,
          typeLabel: "Cowork",
          status: { label: "Held" },
        },
      }) as unknown as AdministrationReservationDetailType;

    for (const author of [
      {
        kind: "account" as const,
        customerId: null,
        displayName: "Ada Author",
        email: testEmailAddress("ada-author"),
      },
      {
        kind: "account" as const,
        customerId: null,
        displayName: "Inactive Author",
        email: "",
      },
      { kind: "deleted" as const },
      { kind: "unavailable" as const },
      null,
    ]) {
      const { layer } = makeCommandLayer({
        getReservation: () => Effect.succeed(detail(author)),
      });
      await runCommand(
        ["reservations", "get", reservationId],
        Layer.mergeAll(layer, capturedOutput)
      ).pipe(Effect.runPromise);
    }

    const authorLines = output.filter((line) => line.startsWith("Booked by"));
    expect(authorLines).toHaveLength(4);
    const [withEmail, withoutEmail, ...others] = authorLines;
    expect(withEmail).toContain(`<${testEmailAddress("ada-author")}>`);
    expect(withoutEmail).toEndWith("Inactive Author");
    expect(withoutEmail).not.toContain("<");
    expect(others).toEqual([
      "Booked by: deleted account",
      "Booked by: unavailable",
    ]);
  });

  test("shows when an early-setup meeting room is held from", async () => {
    const output: string[] = [];
    const capturedOutput = Layer.succeed(Console.Console, {
      ...globalThis.console,
      log: (...args: ReadonlyArray<unknown>) => {
        output.push(args.join(" "));
      },
    } satisfies Console.Console);
    const detail = (setupStartsAt: string | null) =>
      ({
        author: null,
        accessGrant: null,
        discounts: [],
        orders: [],
        paymentAttempts: [],
        unsettledPayments: [],
        reservation: {
          id: reservationId,
          customerId: "meeting-room-customer",
          customer: null,
          date: "2026-08-10",
          startsAt: "2026-08-10T08:00:00Z",
          endsAt: "2026-08-10T09:00:00Z",
          setupStartsAt,
          typeLabel: "Meeting Room",
          status: { label: "Paid" },
        },
      }) as unknown as AdministrationReservationDetailType;

    for (const setupStartsAt of ["2026-08-10T07:45:00Z", null]) {
      const { layer } = makeCommandLayer({
        getReservation: () => Effect.succeed(detail(setupStartsAt)),
      });
      await runCommand(
        ["reservations", "get", reservationId],
        Layer.mergeAll(layer, capturedOutput)
      ).pipe(Effect.runPromise);
    }

    expect(output.filter((line) => line.startsWith("Early setup"))).toEqual([
      "Early setup: from 2026-08-10T07:45:00Z, booked 2026-08-10T08:00:00Z to 2026-08-10T09:00:00Z",
    ]);
  });

  test("names each payment staff have to settle in Nexi, with its own instruction", async () => {
    const output: string[] = [];
    const capturedOutput = Layer.succeed(Console.Console, {
      ...globalThis.console,
      log: (...args: ReadonlyArray<unknown>) => {
        output.push(args.join(" "));
      },
    } satisfies Console.Console);
    const paymentLines = async (
      problem: "not_captured" | "mismatch" | "partly_refunded",
      restorationOwed?: AdministrationReservationDetailType["restorationOwed"]
    ) => {
      output.length = 0;
      const { layer } = makeCommandLayer({
        getReservation: () =>
          Effect.succeed({
            author: null,
            accessGrant: null,
            discounts: [],
            orders: [],
            paymentAttempts: [
              {
                id: "synthetic-attempt",
                providerOrderId: "synthetic-nexi-order",
              },
            ],
            unsettledPayments: [
              { paymentAttemptId: "synthetic-attempt", problem },
            ],
            ...(restorationOwed && { restorationOwed }),
            reservation: {
              id: reservationId,
              customerId: "synthetic-customer",
              customer: null,
              date: "2026-08-10",
              typeLabel: "Cowork",
              status: { label: "Recovery review" },
            },
          } as unknown as AdministrationReservationDetailType),
      });
      await runCommand(
        ["reservations", "get", reservationId],
        Layer.mergeAll(layer, capturedOutput)
      ).pipe(Effect.runPromise);
      return output.filter((line) => line.includes("synthetic-attempt"));
    };

    const held = await paymentLines("not_captured");
    const mismatched = await paymentLines("mismatch");
    const partlyRefunded = await paymentLines("partly_refunded");
    const linesWithoutOwed = output.length;
    // What an unfinished restore owes is printed as well as the payment.
    expect(
      await paymentLines("partly_refunded", { email: true, invoice: true })
    ).toEqual(partlyRefunded);
    expect(output.length).toBeGreaterThan(linesWithoutOwed);
    const lines = [held, mismatched, partlyRefunded].flat();
    expect(lines).toHaveLength(3);
    expect(new Set(lines).size).toBe(3);
    expect(lines.join()).not.toContain("undefined");
    expect(held[0]).toContain("synthetic-nexi-order");
  });

  test("clears the local credential after revoking its own session", async () => {
    let clears = 0;
    const { layer } = makeCommandLayer({
      clear: Effect.sync(() => {
        clears += 1;
        return true;
      }),
      revokeSession: () => Effect.succeed({ changed: true }),
    });

    await runCommand(
      ["--json", "sessions", "revoke", sessionId, "--yes"],
      layer
    ).pipe(Effect.runPromise);

    expect(clears).toBe(1);
  });

  test("requires reauthentication before a legacy session can create access codes", async () => {
    const { accessCodeCreations, layer } = makeCommandLayer();

    const error = await runCommand(
      [
        "--json",
        "access-codes",
        "create",
        "Booth A",
        "--starts-at",
        "2026-09-10T10:00",
        "--ends-at",
        "2026-09-10T12:00",
        "--yes",
      ],
      layer
    ).pipe(Effect.flip, Effect.runPromise);

    expect(error).toMatchObject({
      _tag: "AuthenticationRequiredError",
      message: expect.stringContaining("dhw auth"),
    });
    expect(accessCodeCreations).toHaveLength(0);
  });

  test("requires explicit confirmation before requesting an access code", async () => {
    const { accessCodeCreations, layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
    });

    const jsonError = await runCommand(
      [
        "--json",
        "access-codes",
        "create",
        "Booth A",
        "--starts-at",
        "2026-09-10T10:00",
        "--ends-at",
        "2026-09-10T12:00",
      ],
      layer
    ).pipe(Effect.flip, Effect.runPromise);
    const plainError = await runCommand(
      [
        "access-codes",
        "create",
        "Booth A",
        "--starts-at",
        "2026-09-10T10:00",
        "--ends-at",
        "2026-09-10T12:00",
      ],
      layer
    ).pipe(Effect.flip, Effect.runPromise);

    expect(jsonError).toMatchObject({ _tag: "ConfirmationRequiredError" });
    expect(plainError).toMatchObject({ _tag: "ConfirmationRequiredError" });
    expect(accessCodeCreations).toHaveLength(0);
  });

  test("rejects an invalid access window before any API call", async () => {
    const { accessCodeCreations, layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
    });

    const reversedError = await runCommand(
      [
        "--json",
        "access-codes",
        "create",
        "Booth A",
        "--starts-at",
        "2026-09-10T12:00",
        "--ends-at",
        "2026-09-10T10:00",
        "--yes",
      ],
      layer
    ).pipe(Effect.flip, Effect.runPromise);
    const tooLongError = await runCommand(
      [
        "--json",
        "access-codes",
        "create",
        "Booth A",
        "--starts-at",
        "2026-09-10T10:00",
        "--ends-at",
        "2026-10-09T10:00",
        "--yes",
      ],
      layer
    ).pipe(Effect.flip, Effect.runPromise);
    const parseError = await runCommand(
      [
        "--json",
        "access-codes",
        "create",
        "Booth A",
        "--starts-at",
        "2026-09-10T10:30",
        "--ends-at",
        "2026-09-10T12:00",
        "--yes",
      ],
      layer
    ).pipe(Effect.flip, Effect.runPromise);

    expect(reversedError).toMatchObject({
      _tag: "InvalidMutationInputError",
      message: standaloneAccessCodeWindowIssueMessages.end_not_after_start,
    });
    expect(tooLongError).toMatchObject({
      _tag: "InvalidMutationInputError",
      message: standaloneAccessCodeWindowIssueMessages.too_long,
    });
    expect(parseError).toBeDefined();
    expect(accessCodeCreations).toHaveLength(0);
  });

  test("reserves a fresh valid attempt id after each concluded creation and forwards the decoded request", async () => {
    const { accessCodeCreations, layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      createStandaloneAccessCode: () =>
        Effect.succeed(createdAccessCodeOutcome),
    });
    const args = [
      "--json",
      "access-codes",
      "create",
      "  Booth A  ",
      "--starts-at",
      "2026-09-10T10:00",
      "--ends-at",
      "2026-09-10T12:00",
      "--yes",
    ];

    await runCommand(args, layer).pipe(Effect.runPromise);
    await runCommand(args, layer).pipe(Effect.runPromise);

    expect(accessCodeCreations).toHaveLength(2);
    for (const creation of accessCodeCreations) {
      expect(
        Schema.is(AdministrationStandaloneAccessCodeAttemptId)(
          creation.attemptId
        )
      ).toBe(true);
      expect(JSON.stringify(creation.input)).toBe(
        JSON.stringify({
          name: "Booth A",
          startsAt: "2026-09-10T10:00",
          endsAt: "2026-09-10T12:00",
        })
      );
    }
    expect(accessCodeCreations[0]?.attemptId).not.toBe(
      accessCodeCreations[1]?.attemptId
    );
  });

  test("resumes a lost access-code creation with the reserved attempt id", async () => {
    const attemptIds: AdministrationStandaloneAccessCodeAttemptIdType[] = [];
    let responseLost = true;
    const { layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      createStandaloneAccessCode: (_accessToken, attemptId) => {
        attemptIds.push(attemptId);
        return responseLost
          ? Effect.fail(
              new CliServiceUnavailable({ message: "The response was lost." })
            )
          : Effect.succeed(createdAccessCodeOutcome);
      },
    });
    const args = [
      "--json",
      "access-codes",
      "create",
      "Booth A",
      "--starts-at",
      "2026-09-10T10:00",
      "--ends-at",
      "2026-09-10T12:00",
      "--yes",
    ];

    await runCommand(args, layer).pipe(Effect.flip, Effect.runPromise);
    responseLost = false;
    await runCommand(args, layer).pipe(Effect.runPromise);

    expect(attemptIds).toHaveLength(2);
    expect(attemptIds[1]).toBe(attemptIds[0]);
  });

  test("keeps the reserved attempt id recoverable when the PIN output is interrupted", async () => {
    const attemptIds: AdministrationStandaloneAccessCodeAttemptIdType[] = [];
    const { layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      createStandaloneAccessCode: (_accessToken, attemptId) => {
        attemptIds.push(attemptId);
        return attemptIds.length === 1
          ? Effect.succeed(createdAccessCodeOutcome)
          : Effect.succeed(alreadyCreatedAccessCodeOutcome);
      },
    });
    const interruptedOutput = Layer.succeed(Console.Console, {
      ...globalThis.console,
      log: (...args: ReadonlyArray<unknown>) => {
        if (args.join(" ").includes("7654321")) {
          throw new Error(
            "The output was interrupted before the PIN was shown."
          );
        }
      },
    } satisfies Console.Console);
    const args = [
      "--json",
      "access-codes",
      "create",
      "Booth A",
      "--starts-at",
      "2026-09-10T10:00",
      "--ends-at",
      "2026-09-10T12:00",
      "--yes",
    ];

    const interrupted = await runCommand(
      args,
      Layer.mergeAll(layer, interruptedOutput)
    ).pipe(Effect.exit, Effect.runPromise);
    expect(Exit.isFailure(interrupted)).toBe(true);
    await runCommand(args, layer).pipe(Effect.runPromise);

    expect(attemptIds).toHaveLength(2);
    expect(attemptIds[1]).toBe(attemptIds[0]);
  });

  test("does not reuse a reserved attempt id for a changed access window", async () => {
    const attemptIds: AdministrationStandaloneAccessCodeAttemptIdType[] = [];
    const { layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      createStandaloneAccessCode: (_accessToken, attemptId) => {
        attemptIds.push(attemptId);
        return Effect.fail(
          new CliServiceUnavailable({ message: "The response was lost." })
        );
      },
    });

    await runCommand(
      [
        "--json",
        "access-codes",
        "create",
        "Booth A",
        "--starts-at",
        "2026-09-10T10:00",
        "--ends-at",
        "2026-09-10T12:00",
        "--yes",
      ],
      layer
    ).pipe(Effect.flip, Effect.runPromise);
    await runCommand(
      [
        "--json",
        "access-codes",
        "create",
        "Booth A",
        "--starts-at",
        "2026-09-10T10:00",
        "--ends-at",
        "2026-09-10T13:00",
        "--yes",
      ],
      layer
    ).pipe(Effect.flip, Effect.runPromise);

    expect(attemptIds).toHaveLength(2);
    expect(attemptIds[1]).not.toBe(attemptIds[0]);
  });

  test("reserves a fresh attempt id after a terminally rejected access-code creation", async () => {
    const attemptIds: AdministrationStandaloneAccessCodeAttemptIdType[] = [];
    const { layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      createStandaloneAccessCode: (_accessToken, attemptId) => {
        attemptIds.push(attemptId);
        return Effect.fail(
          new CliMutationRejected({ message: "The request was rejected." })
        );
      },
    });
    const args = [
      "--json",
      "access-codes",
      "create",
      "Booth A",
      "--starts-at",
      "2026-09-10T10:00",
      "--ends-at",
      "2026-09-10T12:00",
      "--yes",
    ];

    await runCommand(args, layer).pipe(Effect.flip, Effect.runPromise);
    await runCommand(args, layer).pipe(Effect.flip, Effect.runPromise);

    expect(attemptIds).toHaveLength(2);
    expect(attemptIds[1]).not.toBe(attemptIds[0]);
  });

  test("reserves a fresh attempt id after an uncertain provider outcome", async () => {
    const attemptIds: AdministrationStandaloneAccessCodeAttemptIdType[] = [];
    const { layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      createStandaloneAccessCode: (_accessToken, attemptId) => {
        attemptIds.push(attemptId);
        return Effect.fail(
          new CliMutationUncertain({
            message: "The creation outcome is ambiguous.",
          })
        );
      },
    });
    const args = [
      "--json",
      "access-codes",
      "create",
      "Booth A",
      "--starts-at",
      "2026-09-10T10:00",
      "--ends-at",
      "2026-09-10T12:00",
      "--yes",
    ];

    await runCommand(args, layer).pipe(Effect.flip, Effect.runPromise);
    await runCommand(args, layer).pipe(Effect.flip, Effect.runPromise);

    expect(attemptIds).toHaveLength(2);
    expect(attemptIds[1]).not.toBe(attemptIds[0]);
  });

  test("refuses to create an access code when the attempt cannot be reserved locally", async () => {
    const blockedPath = `/tmp/dhw-state-blocked-${crypto.randomUUID()}`;
    await Bun.write(blockedPath, "a regular file, not a state directory");
    const { accessCodeCreations, layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      stateDirectory: blockedPath,
    });

    try {
      const error = await runCommand(
        [
          "--json",
          "access-codes",
          "create",
          "Booth A",
          "--starts-at",
          "2026-09-10T10:00",
          "--ends-at",
          "2026-09-10T12:00",
          "--yes",
        ],
        layer
      ).pipe(Effect.flip, Effect.runPromise);

      expect(error).toMatchObject({
        _tag: "AccessCodeAttemptReservationError",
      });
      expect(accessCodeCreations).toHaveLength(0);
    } finally {
      await Bun.file(blockedPath).delete();
    }
  });

  test("reserves a fresh attempt id after required at-lock cleanup", async () => {
    const attemptIds: AdministrationStandaloneAccessCodeAttemptIdType[] = [];
    const { layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      createStandaloneAccessCode: (_accessToken, attemptId) => {
        attemptIds.push(attemptId);
        return Effect.fail(
          new CliStandaloneAccessCodeCleanupRequired({
            message: "A previous attempt for this window is ambiguous.",
            cleanupTarget,
          })
        );
      },
    });
    const args = [
      "--json",
      "access-codes",
      "create",
      "Booth A",
      "--starts-at",
      "2026-09-10T10:00",
      "--ends-at",
      "2026-09-10T12:00",
      "--yes",
    ];

    await runCommand(args, layer).pipe(Effect.flip, Effect.runPromise);
    await runCommand(args, layer).pipe(Effect.flip, Effect.runPromise);

    expect(attemptIds).toHaveLength(2);
    expect(attemptIds[1]).not.toBe(attemptIds[0]);
  });

  test("completes a confirmed reconciliation in one invocation after a lost response", async () => {
    const calls: Array<{
      readonly attemptId: AdministrationStandaloneAccessCodeAttemptIdType;
      readonly providerCredentialRemovedAttemptId?: AdministrationStandaloneAccessCodeAttemptIdType;
    }> = [];
    const { layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      createStandaloneAccessCode: (
        _accessToken,
        attemptId,
        _input,
        providerCredentialRemovedAttemptId
      ) => {
        calls.push({ attemptId, providerCredentialRemovedAttemptId });
        if (calls.length === 1) {
          return Effect.fail(
            new CliStandaloneAccessCodeReconciled({
              message:
                "Your confirmed cleanup was recorded for the earlier ambiguous attempt, which created no access code.",
            })
          );
        }
        return Effect.succeed(createdAccessCodeOutcome);
      },
    });
    const args = [
      "--json",
      "access-codes",
      "create",
      "Booth A",
      "--starts-at",
      "2026-09-10T10:00",
      "--ends-at",
      "2026-09-10T12:00",
      "--provider-credential-removed",
      cleanupTargetAttemptId,
      "--yes",
    ];

    await runCommand(args, layer).pipe(Effect.runPromise);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.providerCredentialRemovedAttemptId).toBe(
      cleanupTargetAttemptId
    );
    expect(calls[1]?.providerCredentialRemovedAttemptId).toBeUndefined();
    expect(calls[1]?.attemptId).not.toBe(calls[0]?.attemptId);
    expect(calls[0]?.attemptId).not.toBe(cleanupTargetAttemptId);
    expect(calls[1]?.attemptId).not.toBe(cleanupTargetAttemptId);
  });

  test("forgets the rotated attempt so the next intentional command reserves a fresh id", async () => {
    const calls: Array<{
      readonly attemptId: AdministrationStandaloneAccessCodeAttemptIdType;
    }> = [];
    const { layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      createStandaloneAccessCode: (_accessToken, attemptId) => {
        calls.push({ attemptId });
        if (calls.length === 1) {
          return Effect.fail(
            new CliStandaloneAccessCodeReconciled({
              message:
                "Your confirmed cleanup was recorded for the earlier ambiguous attempt, which created no access code.",
            })
          );
        }
        return Effect.succeed(createdAccessCodeOutcome);
      },
    });
    const args = [
      "--json",
      "access-codes",
      "create",
      "Booth A",
      "--starts-at",
      "2026-09-10T10:00",
      "--ends-at",
      "2026-09-10T12:00",
      "--provider-credential-removed",
      cleanupTargetAttemptId,
      "--yes",
    ];

    await runCommand(args, layer).pipe(Effect.runPromise);
    await runCommand(args, layer).pipe(Effect.runPromise);

    expect(calls).toHaveLength(3);
    expect(calls[1]?.attemptId).not.toBe(calls[0]?.attemptId);
    expect(calls[2]?.attemptId).not.toBe(calls[1]?.attemptId);
    expect(calls[2]?.attemptId).not.toBe(calls[0]?.attemptId);
  });

  test("never rotates on a plain uncertain outcome", async () => {
    const calls: Array<{
      readonly providerCredentialRemovedAttemptId?: AdministrationStandaloneAccessCodeAttemptIdType;
    }> = [];
    const { layer } = makeCommandLayer({
      authenticatedSession: {
        ...session,
        ...accountApprover,
      },
      createStandaloneAccessCode: (
        _accessToken,
        _attemptId,
        _input,
        providerCredentialRemovedAttemptId
      ) => {
        calls.push({ providerCredentialRemovedAttemptId });
        return Effect.fail(
          new CliMutationUncertain({
            message: "The creation outcome is ambiguous.",
          })
        );
      },
    });
    const args = [
      "--json",
      "access-codes",
      "create",
      "Booth A",
      "--starts-at",
      "2026-09-10T10:00",
      "--ends-at",
      "2026-09-10T12:00",
      "--provider-credential-removed",
      cleanupTargetAttemptId,
      "--yes",
    ];

    await runCommand(args, layer).pipe(Effect.flip, Effect.runPromise);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.providerCredentialRemovedAttemptId).toBe(
      cleanupTargetAttemptId
    );
  });

  test("requires confirmation and provider cleanup before reconciling access", async () => {
    const { accessMutations, layer } = makeCommandLayer();

    const confirmationError = await runCommand(
      ["--json", "reservations", "retry-access", "reservation-1"],
      layer
    ).pipe(Effect.flip, Effect.runPromise);
    const providerError = await runCommand(
      ["--json", "reservations", "reconcile-access", "reservation-1", "--yes"],
      layer
    ).pipe(Effect.flip, Effect.runPromise);

    expect(confirmationError).toMatchObject({
      _tag: "ConfirmationRequiredError",
    });
    expect(providerError).toMatchObject({ _tag: "InvalidMutationInputError" });
    expect(accessMutations).toHaveLength(0);
  });

  test("prints discount groups as the API result in JSON mode", async () => {
    const discountGroups = Schema.decodeUnknownSync(
      AdministrationDiscountGroupList
    )({ discountGroups: [{ id: "group-1", name: "Community" }] });
    const { layer, output } = makeCommandLayer({
      listDiscountGroups: () => Effect.succeed(discountGroups),
    });

    await runCommand(["--json", "discounts", "groups"], layer).pipe(
      Effect.runPromise
    );

    expect(JSON.parse(output.join(""))).toEqual(discountGroups.discountGroups);
  });

  test("rejects percentages that cannot be represented as whole basis points", async () => {
    const { layer, mutations } = makeCommandLayer();

    await expect(
      runCommand(
        [
          "--json",
          "discounts",
          "create",
          "percentage",
          "--label-en",
          "Summer",
          "--label-cs",
          "Léto",
          "--percentage",
          "0.015",
          "--product",
          "cowork",
        ],
        layer
      ).pipe(Effect.runPromise)
    ).rejects.toBeDefined();

    expect(mutations).toHaveLength(0);
  });

  test("maps exact percentages and validates the complete mutation", async () => {
    const { layer, mutations } = makeCommandLayer();

    await runCommand(
      [
        "--json",
        "discounts",
        "create",
        "percentage",
        "--label-en",
        "Summer",
        "--label-cs",
        "Léto",
        "--percentage",
        "0.01",
        "--product",
        "cowork",
        "--product",
        "table",
      ],
      layer
    ).pipe(Effect.runPromise);

    expect(mutations).toEqual([
      {
        kind: "create-discount",
        discount: {
          labels: { "cs-CZ": "Léto", "en-US": "Summer" },
          adjustment: { kind: "percentage", basisPoints: 1 },
          products: [{ kind: "cowork" }, { kind: "table" }],
        },
      },
    ]);
  });

  test("rejects every cowork tier combined with a single tier before making a request", async () => {
    const { layer, mutations } = makeCommandLayer();

    const error = await runCommand(
      [
        "--json",
        "discounts",
        "create",
        "percentage",
        "--label-en",
        "Summer",
        "--label-cs",
        "Léto",
        "--percentage",
        "10",
        "--product",
        "cowork",
        "--product",
        "cowork:open-space",
      ],
      layer
    ).pipe(Effect.flip, Effect.runPromise);

    expect(error).toMatchObject({ _tag: "InvalidMutationInputError" });
    expect(mutations).toHaveLength(0);
  });

  describe("discount code service dates", () => {
    const discountId = "019c91dd-c560-7e55-b9d8-c95065efd51d";
    const updateArgs = [
      "--json",
      "codes",
      "update",
      codeId,
      "SUMMER10",
      discountId,
      "--enabled",
      "true",
    ];
    const createArgs = [
      "--json",
      "codes",
      "create",
      "existing",
      "SUMMER10",
      discountId,
    ];
    const sentCode = (mutations: ReadonlyArray<unknown>) =>
      (mutations[0] as { readonly code: Record<string, unknown> }).code;

    test("sends both dates on create and update", async () => {
      for (const args of [createArgs, updateArgs]) {
        const { layer, mutations } = makeCommandLayer();

        await runCommand(
          [
            ...args,
            "--service-date-from",
            "2026-07-15",
            "--service-date-until",
            "2026-07-15",
          ],
          layer
        ).pipe(Effect.runPromise);

        expect(sentCode(mutations)).toMatchObject({
          serviceDateFrom: "2026-07-15",
          serviceDateUntil: "2026-07-15",
        });
      }
    });

    test("leaves the dates out without date flags so an update keeps them", async () => {
      for (const args of [createArgs, updateArgs]) {
        const { layer, mutations } = makeCommandLayer();

        await runCommand(args, layer).pipe(Effect.runPromise);

        expect(Object.keys(sentCode(mutations))).not.toContain(
          "serviceDateFrom"
        );
        expect(Object.keys(sentCode(mutations))).not.toContain(
          "serviceDateUntil"
        );
      }
    });

    test("clears the dates with explicit nulls", async () => {
      const { layer, mutations } = makeCommandLayer();

      await runCommand([...updateArgs, "--clear-service-dates"], layer).pipe(
        Effect.runPromise
      );

      expect(sentCode(mutations)).toMatchObject({
        serviceDateFrom: null,
        serviceDateUntil: null,
      });
    });

    test("rejects incomplete, combined, inverted, or invalid dates before making a request", async () => {
      for (const args of [
        [...createArgs, "--service-date-from", "2026-07-01"],
        [...updateArgs, "--service-date-until", "2026-07-31"],
        [
          ...updateArgs,
          "--clear-service-dates",
          "--service-date-from",
          "2026-07-01",
        ],
        [
          ...updateArgs,
          "--clear-service-dates",
          "--service-date-from",
          "2026-07-01",
          "--service-date-until",
          "2026-07-31",
        ],
        [
          ...createArgs,
          "--service-date-from",
          "2026-07-31",
          "--service-date-until",
          "2026-07-01",
        ],
        [
          ...createArgs,
          "--service-date-from",
          "2026-02-30",
          "--service-date-until",
          "2026-03-31",
        ],
      ]) {
        const { layer, mutations } = makeCommandLayer();

        await expect(
          runCommand(args, layer).pipe(Effect.runPromise)
        ).rejects.toBeDefined();
        expect(mutations).toHaveLength(0);
      }
    });

    test("names the conflicting flags as an input error", async () => {
      const { layer } = makeCommandLayer();

      const error = await runCommand(
        [
          ...updateArgs,
          "--clear-service-dates",
          "--service-date-until",
          "2026-07-31",
        ],
        layer
      ).pipe(Effect.flip, Effect.runPromise);

      expect(error).toMatchObject({ _tag: "InvalidMutationInputError" });
    });
  });

  test("rejects duplicate product flags before making a request", async () => {
    const { layer, mutations } = makeCommandLayer();

    const error = await runCommand(
      [
        "--json",
        "discounts",
        "create",
        "percentage",
        "--label-en",
        "Summer",
        "--label-cs",
        "Léto",
        "--percentage",
        "10",
        "--product",
        "cowork",
        "--product",
        "cowork",
      ],
      layer
    ).pipe(Effect.flip, Effect.runPromise);

    expect(error).toMatchObject({ _tag: "InvalidMutationInputError" });
    expect(mutations).toHaveLength(0);
  });
});

describe("dhw invoices cancellation and archive", () => {
  const invoiceId = "01980000-0000-7000-8000-0000000000c1";
  const billedReservationId = "01980000-0000-7000-8000-0000000000c2";
  const cancellation = {
    cancelledAt: "2026-11-15T10:00:00Z",
    cause: "invoice_cancellation",
    source: "dhw-cli",
    actor: "administrator",
    correctiveDocumentNumber: "WS-OD-2026-000001",
    correctiveDocumentIssuedAt: "2026-11-15T10:00:00Z",
    correctiveDocumentPdfUrl: `/admin/invoices/${invoiceId}/corrective-document`,
    notices: {
      customer: "accepted",
      internal: "accepted",
      needsAttention: false,
    },
  } as const;
  const liveInvoice = (plan: {
    readonly customerNotice: "owed" | "not_owed";
    readonly reservation:
      | "none"
      | "cancels_reservation"
      | "already_cancelled"
      | "cancellation_in_progress";
  }) =>
    ({
      id: invoiceId,
      invoiceNumber: "WS-FV-2026-000009",
      reservationId: plan.reservation === "none" ? null : billedReservationId,
      cancellation: null,
      archivedAt: null,
      cancellationPlan: { passStaysActive: null, ...plan },
    }) as never;
  const reservationDetail = {
    reservation: {
      id: billedReservationId,
      date: "2026-11-20",
      startsAt: null,
      typeLabel: "Meeting room",
      customer: null,
      customerId: "customer-c1",
      status: { label: "Confirmed" },
    },
    invoice: null,
  } as never;
  const cancelled = {
    invoiceId: AdministrationInvoiceId.make(invoiceId),
    outcome: "cancelled",
    cancellation,
    reservation: null,
  } as const;

  test("sends exactly the confirmations of the plan it read", async () => {
    const plans = [
      { customerNotice: "owed", reservation: "none" },
      { customerNotice: "not_owed", reservation: "already_cancelled" },
      { customerNotice: "owed", reservation: "cancels_reservation" },
    ] as const;
    const sent: unknown[] = [];
    const reservationReads: string[] = [];
    let read = 0;
    const { layer } = makeCommandLayer({
      getInvoice: () => Effect.succeed(liveInvoice(plans[read++]!)),
      getReservation: (_accessToken, id) =>
        Effect.sync(() => {
          reservationReads.push(id);
          return reservationDetail;
        }),
      cancelInvoice: (_accessToken, id, input) =>
        Effect.sync(() => {
          sent.push({ id, input });
          return cancelled;
        }),
    });

    for (const _ of plans) {
      await runCommand(
        [
          "--json",
          "invoices",
          "cancel",
          invoiceId,
          "--send-cancellation-email",
          "--yes",
        ],
        layer
      ).pipe(Effect.runPromise);
    }

    expect(reservationReads).toEqual([billedReservationId]);
    expect(sent).toEqual([
      { id: invoiceId, input: { confirmedCustomerNotice: true } },
      { id: invoiceId, input: { confirmedCustomerNotice: false } },
      {
        id: invoiceId,
        input: {
          confirmedCustomerNotice: true,
          reservation: {
            sendCancellationEmail: true,
          },
        },
      },
    ]);
  });

  test("refuses without confirmation, while the reservation is cancelling, and replays a cancelled invoice", async () => {
    const invoices = [
      liveInvoice({ customerNotice: "owed", reservation: "none" }),
      liveInvoice({
        customerNotice: "owed",
        reservation: "cancellation_in_progress",
      }),
      {
        ...(liveInvoice({
          customerNotice: "owed",
          reservation: "cancels_reservation",
        }) as object),
        reservationId: null,
      } as never,
      {
        id: invoiceId,
        invoiceNumber: "WS-FV-2026-000009",
        reservationId: null,
        cancellation,
        archivedAt: null,
        cancellationPlan: null,
      } as never,
    ];
    let read = 0;
    let cancellations = 0;
    const { layer } = makeCommandLayer({
      getInvoice: () => Effect.succeed(invoices[read++]!),
      cancelInvoice: () =>
        Effect.sync(() => {
          cancellations += 1;
          return cancelled;
        }),
    });

    const unconfirmed = await runCommand(
      ["--json", "invoices", "cancel", invoiceId],
      layer
    ).pipe(Effect.flip, Effect.runPromise);
    const inProgress = await runCommand(
      ["--json", "invoices", "cancel", invoiceId, "--yes"],
      layer
    ).pipe(Effect.flip, Effect.runPromise);
    const unnamedReservation = await runCommand(
      ["--json", "invoices", "cancel", invoiceId, "--yes"],
      layer
    ).pipe(Effect.flip, Effect.runPromise);
    await runCommand(
      ["--json", "invoices", "cancel", invoiceId, "--yes"],
      layer
    ).pipe(Effect.runPromise);

    expect(unconfirmed).toMatchObject({
      _tag: "ConfirmationRequiredError",
      operation: "administration.cancelInvoice",
    });
    expect(inProgress).toMatchObject({ _tag: "InvalidMutationInputError" });
    expect(unnamedReservation).toMatchObject({
      _tag: "InvalidMutationInputError",
    });
    expect(cancellations).toBe(0);
  });

  test("forwards optional --event-date on cancel and credit and rejects impossible calendar dates", async () => {
    const cancelledInputs: unknown[] = [];
    const creditedInputs: unknown[] = [];
    const { layer } = makeCommandLayer({
      getInvoice: () =>
        Effect.succeed({
          ...(liveInvoice({
            customerNotice: "owed",
            reservation: "none",
          }) as object),
          currency: "CZK",
        } as never),
      cancelInvoice: (_accessToken, id, input) =>
        Effect.sync(() => {
          cancelledInputs.push({ id, input });
          return cancelled;
        }),
      creditInvoice: (_accessToken, id, input) =>
        Effect.sync(() => {
          creditedInputs.push({ id, input });
          return {
            invoiceId: AdministrationInvoiceId.make(invoiceId),
            outcome: "credited",
            partialCredit: {
              id: "01980000-0000-7000-8000-0000000000d9" as never,
              documentNumber: "WS-OD-2026-000002",
              issuedAt: "2027-01-04T09:00:00Z",
              creditedAmount: "200.00",
              currency: "CZK",
              cause: "partial_credit",
              source: "dhw-cli",
              actor: "administrator",
              pdfUrl: `/admin/invoices/${invoiceId}/partial-credits/01980000-0000-7000-8000-0000000000d9`,
              notices: {
                customer: "accepted",
                internal: "accepted",
                needsAttention: false,
              },
            },
          } as const;
        }),
    });

    await runCommand(
      [
        "--json",
        "invoices",
        "cancel",
        invoiceId,
        "--event-date",
        "2026-12-31",
        "--yes",
      ],
      layer
    ).pipe(Effect.runPromise);

    await runCommand(
      [
        "--json",
        "invoices",
        "credit",
        invoiceId,
        "--amount",
        "200.00",
        "--event-date",
        "2026-12-31",
        "--request-id",
        "credit-event-date-1",
        "--yes",
      ],
      layer
    ).pipe(Effect.runPromise);

    expect(cancelledInputs).toEqual([
      {
        id: invoiceId,
        input: { confirmedCustomerNotice: true, eventDate: "2026-12-31" },
      },
    ]);
    expect(creditedInputs).toEqual([
      {
        id: invoiceId,
        input: {
          amount: "200.00",
          confirmedCustomerNotice: true,
          eventDate: "2026-12-31",
          requestId: "credit-event-date-1",
        },
      },
    ]);

    const invalidCancel = await Effect.runPromiseExit(
      runCommand(
        [
          "--json",
          "invoices",
          "cancel",
          invoiceId,
          "--event-date",
          "2026-02-30",
          "--yes",
        ],
        layer
      )
    );
    expect(invalidCancel._tag).toBe("Failure");

    const invalidCredit = await Effect.runPromiseExit(
      runCommand(
        [
          "--json",
          "invoices",
          "credit",
          invoiceId,
          "--amount",
          "200.00",
          "--event-date",
          "2026-13-01",
          "--yes",
        ],
        layer
      )
    );
    expect(invalidCredit._tag).toBe("Failure");
    expect(cancelledInputs).toHaveLength(1);
    expect(creditedInputs).toHaveLength(1);
  });

  test("archives only with confirmation", async () => {
    const archives: string[] = [];
    const { layer } = makeCommandLayer({
      getInvoice: () =>
        Effect.succeed({ invoiceNumber: "WS-FV-2026-000009" } as never),
      archiveInvoice: (_accessToken, id) =>
        Effect.sync(() => {
          archives.push(id);
          return {
            invoiceId: id,
            archivedAt: "2026-11-15T11:00:00Z",
            changed: true,
          };
        }),
    });

    const unconfirmed = await runCommand(
      ["--json", "invoices", "archive", invoiceId],
      layer
    ).pipe(Effect.flip, Effect.runPromise);
    await runCommand(
      ["--json", "invoices", "archive", invoiceId, "--yes"],
      layer
    ).pipe(Effect.runPromise);

    expect(unconfirmed).toMatchObject({
      _tag: "ConfirmationRequiredError",
      operation: "administration.archiveInvoice",
    });
    expect(archives).toEqual([invoiceId]);
  });

  test("marks an invoice as paid only with confirmation and a real date", async () => {
    const payments: unknown[] = [];
    const { layer } = makeCommandLayer({
      getInvoice: () =>
        Effect.succeed({ invoiceNumber: "WS-FV-2026-000009" } as never),
      markInvoicePaid: (_accessToken, id, input) =>
        Effect.sync(() => {
          payments.push({ id, ...input });
          return { invoiceId: id, ...input, changed: true };
        }),
    });
    const markPaid = (...args: readonly string[]) =>
      runCommand(
        ["--json", "invoices", "mark-paid", invoiceId, ...args],
        layer
      );

    const unconfirmed = await markPaid("--paid-on", "2026-11-15").pipe(
      Effect.flip,
      Effect.runPromise
    );
    await markPaid("--paid-on", "2026-02-30", "--yes").pipe(
      Effect.flip,
      Effect.runPromise
    );
    expect(payments).toEqual([]);
    await markPaid("--paid-on", "2026-11-15", "--yes").pipe(Effect.runPromise);

    expect(unconfirmed).toMatchObject({
      _tag: "ConfirmationRequiredError",
      operation: "administration.markInvoicePaid",
    });
    expect(payments).toEqual([{ id: invoiceId, paidOn: "2026-11-15" }]);
  });

  test("marks a partially credited invoice as paid when confirmed", async () => {
    const payments: unknown[] = [];
    const { layer } = makeCommandLayer({
      getInvoice: () =>
        Effect.succeed({
          invoiceNumber: "WS-FV-2026-000010",
          currency: "CZK",
          remainingAmount: "700.00",
          partialCredits: [{ documentNumber: "WS-OD-2026-000001" }],
        } as never),
      markInvoicePaid: (_accessToken, id, input) =>
        Effect.sync(() => {
          payments.push({ id, ...input });
          return { invoiceId: id, ...input, changed: true };
        }),
    });

    await runCommand(
      [
        "--json",
        "invoices",
        "mark-paid",
        invoiceId,
        "--paid-on",
        "2026-11-15",
        "--yes",
      ],
      layer
    ).pipe(Effect.runPromise);

    expect(payments).toEqual([{ id: invoiceId, paidOn: "2026-11-15" }]);
  });

  test("lists archived invoices only with the flag", async () => {
    const queries: unknown[] = [];
    const { layer } = makeCommandLayer({
      listInvoices: (_accessToken, query) =>
        Effect.sync(() => {
          queries.push(query);
          return {
            items: [],
            total: 0,
            filtersApplied: true,
            page: 1,
            pageSize: 50,
            pageCount: 1,
          };
        }),
    });

    await runCommand(["--json", "invoices", "list"], layer).pipe(
      Effect.runPromise
    );
    await runCommand(
      ["--json", "invoices", "list", "--include-archived"],
      layer
    ).pipe(Effect.runPromise);

    expect(queries).toEqual([{}, { includeArchived: true }]);
  });

  test("downloads the credit note with --corrective", async () => {
    const downloads: string[] = [];
    const pdf = (kind: string) => (_accessToken: unknown, id: string) =>
      Effect.sync(() => {
        downloads.push(`${kind}:${id}`);
        return new Uint8Array([37, 80, 68, 70]);
      });
    const directory = await mkdtemp(join(tmpdir(), "dhw-command-invoice-"));
    const { layer } = makeCommandLayer({
      getInvoicePdf: pdf("invoice"),
      getInvoiceCorrectiveDocumentPdf: pdf("corrective"),
    });

    try {
      await runCommand(
        [
          "--json",
          "invoices",
          "download",
          invoiceId,
          "--corrective",
          "--output",
          join(directory, "credit-note.pdf"),
        ],
        layer
      ).pipe(Effect.runPromise);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    expect(downloads).toEqual([`corrective:${invoiceId}`]);
  });
});

const runCommand = <R>(
  args: ReadonlyArray<string>,
  layer: Layer.Layer<R, never, never>
) =>
  Command.runWith(dhwCommand, { version: "1.3.0" })(args).pipe(
    Effect.provide(layer)
  );

const money = (value: number, currency = "CZK") => ({
  value,
  exponent: 2,
  currency,
});
const paymentFacts = {
  funding: "paid",
  amounts: [
    {
      paid: money(45_000),
      returned: money(10_000),
      toReturn: money(35_000),
      dropped: money(0),
    },
    {
      paid: money(2000, "EUR"),
      returned: money(0, "EUR"),
      toReturn: money(2000, "EUR"),
      dropped: money(0, "EUR"),
    },
  ],
  passEntry: null,
} as const;

const reservationSummary = {
  id: "01980000-0000-7000-8000-0000000000d2",
  date: "2026-11-20",
  startsAt: null,
  endsAt: null,
  typeLabel: "Meeting room",
  customer: { displayName: "Synthetic Customer" },
  customerId: "customer-d1",
  status: { label: "Confirmed" },
};

const makeCommandLayer = ({
  cancelReservation = () =>
    Effect.succeed({
      outcome: "already_cancelled",
      email: "not_requested",
      invoice: null,
    }),
  restoreReservation = () => Effect.die("not used"),
  clear = Effect.succeed(true),
  createInvoice = () => Effect.die("not used"),
  createStandaloneAccessCode = () => Effect.die("not used"),
  getCustomerReservationActivity = () => Effect.die("not used"),
  getReservationActivity = () => Effect.die("not used"),
  getReservationAudit = () => Effect.die("not used"),
  getInvoiceCreationDefaults = () => Effect.die("not used"),
  getInvoice = () => Effect.die("not used"),
  cancelInvoice = () => Effect.die("not used"),
  creditInvoice = () => Effect.die("not used"),
  archiveInvoice = () => Effect.die("not used"),
  markInvoicePaid = () => Effect.die("not used"),
  listInvoices = () => Effect.die("not used"),
  getInvoicePdf = () => Effect.die("not used"),
  getInvoiceCorrectiveDocumentPdf = () => Effect.die("not used"),
  getOverview = () => Effect.die("not used"),
  listDiscountGroups = () => Effect.die("not used"),
  previewInvoice = () => Effect.die("not used"),
  getReservation = () =>
    Effect.succeed({
      reservation: reservationSummary,
      accessGrant: { updatedAt: "2026-08-10T10:00:00.000Z" },
    } as never),
  authenticatedSession = session,
  revokeSession = () => Effect.succeed({ changed: false }),
  retryReservationWithdrawal = () => Effect.die("not used"),
  listHeldPassChanges = () => Effect.die("not used"),
  listHeldPassWithdrawals = () => Effect.die("not used"),
  retryPassWithdrawal = () => Effect.die("not used"),
  stateDirectory = `/tmp/dhw-command-test-${crypto.randomUUID()}`,
}: {
  readonly cancelReservation?: WorkspaceAdminApiClient["Service"]["cancelReservation"];
  readonly restoreReservation?: WorkspaceAdminApiClient["Service"]["restoreReservation"];
  readonly clear?: AuthenticationService["Service"]["clear"];
  readonly createInvoice?: WorkspaceAdminApiClient["Service"]["createInvoice"];
  readonly createStandaloneAccessCode?: WorkspaceAdminApiClient["Service"]["createStandaloneAccessCode"];
  readonly getCustomerReservationActivity?: WorkspaceAdminApiClient["Service"]["getCustomerReservationActivity"];
  readonly getReservationActivity?: WorkspaceAdminApiClient["Service"]["getReservationActivity"];
  readonly getReservationAudit?: WorkspaceAdminApiClient["Service"]["getReservationAudit"];
  readonly getInvoiceCreationDefaults?: WorkspaceAdminApiClient["Service"]["getInvoiceCreationDefaults"];
  readonly getInvoice?: WorkspaceAdminApiClient["Service"]["getInvoice"];
  readonly cancelInvoice?: WorkspaceAdminApiClient["Service"]["cancelInvoice"];
  readonly creditInvoice?: WorkspaceAdminApiClient["Service"]["creditInvoice"];
  readonly archiveInvoice?: WorkspaceAdminApiClient["Service"]["archiveInvoice"];
  readonly markInvoicePaid?: WorkspaceAdminApiClient["Service"]["markInvoicePaid"];
  readonly listInvoices?: WorkspaceAdminApiClient["Service"]["listInvoices"];
  readonly getInvoicePdf?: WorkspaceAdminApiClient["Service"]["getInvoicePdf"];
  readonly getInvoiceCorrectiveDocumentPdf?: WorkspaceAdminApiClient["Service"]["getInvoiceCorrectiveDocumentPdf"];
  readonly getOverview?: WorkspaceAdminApiClient["Service"]["getOverview"];
  readonly listDiscountGroups?: WorkspaceAdminApiClient["Service"]["listDiscountGroups"];
  readonly previewInvoice?: WorkspaceAdminApiClient["Service"]["previewInvoice"];
  readonly getReservation?: WorkspaceAdminApiClient["Service"]["getReservation"];
  readonly authenticatedSession?: CliSessionType;
  readonly revokeSession?: WorkspaceAdminApiClient["Service"]["revokeSession"];
  readonly retryReservationWithdrawal?: WorkspaceAdminApiClient["Service"]["retryReservationWithdrawal"];
  readonly listHeldPassChanges?: WorkspaceAdminApiClient["Service"]["listHeldPassChanges"];
  readonly listHeldPassWithdrawals?: WorkspaceAdminApiClient["Service"]["listHeldPassWithdrawals"];
  readonly retryPassWithdrawal?: WorkspaceAdminApiClient["Service"]["retryPassWithdrawal"];
  readonly stateDirectory?: string;
} = {}) => {
  const mutations: unknown[] = [];
  const accessMutations: unknown[] = [];
  const accessCodeCreations: Array<{
    readonly accessToken: Redacted.Redacted<CliAccessTokenType>;
    readonly attemptId: AdministrationStandaloneAccessCodeAttemptIdType;
    readonly input: AdministrationStandaloneAccessCodeCreateInputType;
    readonly providerCredentialRemovedAttemptId?: AdministrationStandaloneAccessCodeAttemptIdType;
  }> = [];
  const output: string[] = [];
  const api = Layer.succeed(WorkspaceAdminApiClient, {
    ...({} as WorkspaceAdminApiClient["Service"]),
    cancelReservation,
    retryReservationWithdrawal,
    listHeldPassChanges,
    listHeldPassWithdrawals,
    retryPassWithdrawal,
    restoreReservation,
    createInvoice,
    createStandaloneAccessCode: (
      accessToken: Redacted.Redacted<CliAccessTokenType>,
      attemptId: AdministrationStandaloneAccessCodeAttemptIdType,
      input: AdministrationStandaloneAccessCodeCreateInputType,
      providerCredentialRemovedAttemptId?: AdministrationStandaloneAccessCodeAttemptIdType
    ) =>
      Effect.suspend(() => {
        accessCodeCreations.push({
          accessToken,
          attemptId,
          input,
          providerCredentialRemovedAttemptId,
        });
        return createStandaloneAccessCode(
          accessToken,
          attemptId,
          input,
          providerCredentialRemovedAttemptId
        );
      }),
    getCustomerReservationActivity,
    getReservationActivity,
    getReservationAudit,
    getInvoiceCreationDefaults,
    getInvoice,
    cancelInvoice,
    creditInvoice,
    archiveInvoice,
    markInvoicePaid,
    listInvoices,
    getInvoicePdf,
    getInvoiceCorrectiveDocumentPdf,
    getOverview,
    getReservation,
    listDiscountGroups,
    mutateDiscounts: (_accessToken, _requestId, mutation) =>
      Effect.sync(() => {
        mutations.push(mutation);
        return {
          kind: mutation.kind,
          createdDiscountId: null,
          createdCodeId:
            mutation.kind === "create-code" ||
            mutation.kind === "create-customer-code"
              ? codeId
              : null,
          createdVoucherId:
            mutation.kind === "create-voucher" ||
            mutation.kind === "create-customer-voucher"
              ? voucherId
              : null,
        };
      }),
    mutateReservationAccess: (
      _accessToken,
      _requestId,
      reservationId,
      mutation
    ) =>
      Effect.sync(() => {
        accessMutations.push([reservationId, mutation]);
        const timestamp = "2026-08-10T10:00:00.000Z";
        return {
          id: "access-1",
          state: "issued" as const,
          provider: "igloohome",
          credentialType: "algopin-hourly",
          deviceId: "EK1X16f8898a",
          providerCredentialId: "pin-1",
          accessName: `Deskohub ${reservationId}`,
          scheduledStartsAt: timestamp,
          startsAt: timestamp,
          endsAt: timestamp,
          provisioningStartedAt: timestamp,
          issuedAt: timestamp,
          failedAt: null,
          failureCode: null,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
      }),
    previewInvoice,
    revokeSession,
  });
  const errors: string[] = [];
  const console = Layer.succeed(Console.Console, {
    ...globalThis.console,
    log: (...args: ReadonlyArray<unknown>) => {
      output.push(args.join(" "));
    },
    error: (...args: ReadonlyArray<unknown>) => {
      errors.push(args.join(" "));
    },
  } satisfies Console.Console);
  const authentication = Layer.succeed(AuthenticationService, {
    current: Effect.succeed(
      Option.some({
        accessToken: Redacted.make(accessToken),
        session: authenticatedSession,
      })
    ),
    save: () => Effect.void,
    clear,
  });
  const config = Layer.succeed(DhwConfig, {
    baseUrl: new URL("https://workspace.example.test"),
    requestHeaders: {},
    isCi: true,
    stateDirectory,
    updateChecksDisabled: true,
  });

  return {
    accessCodeCreations,
    accessMutations,
    errors,
    mutations,
    layer: Layer.mergeAll(
      api,
      authentication,
      console,
      AccessCodeAttemptStore.Default,
      UnreachedClientIdentity,
      UnreachedUpdateService
    ).pipe(Layer.provideMerge(config), Layer.provideMerge(PlatformLive)),
    output,
  };
};
