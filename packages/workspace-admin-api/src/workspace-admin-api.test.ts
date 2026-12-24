import { afterAll, describe, expect, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { testEmailAddress } from "@deskohub/test-email";
import { Context, Effect, Layer, Option, Schema, Struct } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
} from "effect/http-api";
import { administrationInputParseOptions } from "./administration-input-parse-options";
import {
  AdministrationOperationBehavior,
  CliOnly,
  readOperation,
} from "./administration-operation";
import { AdministrationCampaignLocale } from "./campaign-locale-and-purpose";
import {
  DhwVersion,
  MinimumDhwVersion,
  OutdatedDhwRefusal,
} from "./dhw-version";
import { AdministrationCampaignDetail } from "./email-campaigns";
import {
  AdminCliInfo,
  AdministrationAccountId,
  AdministrationActionRecord,
  AdministrationActorEmail,
  AdministrationAuthentication,
  AdministrationCustomerProfile,
  AdministrationCustomerQuery,
  AdministrationCustomerReservationsQuery,
  AdministrationCustomerSearchQuery,
  AdministrationDiscountCode,
  AdministrationDiscountCodeClaim,
  AdministrationDiscountDashboard,
  AdministrationDiscountMutation,
  AdministrationDiscountMutationResult,
  AdministrationDotyposCustomerId,
  AdministrationDotyposDiscountGroupId,
  AdministrationInvoiceCreateInput,
  AdministrationInvoiceDetail,
  AdministrationInvoiceListItem,
  AdministrationNexiOrderId,
  AdministrationOperation,
  AdministrationOrder,
  AdministrationOverview,
  AdministrationOverviewMetric,
  AdministrationPassId,
  AdministrationPaymentAttempt,
  AdministrationPaymentAttemptId,
  AdministrationReservationAccessGrant,
  AdministrationReservationAccessMutation,
  AdministrationReservationDetail,
  AdministrationReservationLookupQuery,
  AdministrationReservationProductDetailsBackfillBatch,
  AdministrationReservationProductDetailsBackfillInput,
  AdministrationReservationQuery,
  AdministrationReservationSummary,
  AdministrationStandaloneAccessCodeCreateInput,
  AdministrationStandaloneAccessCodeCreateRequest,
  AdministrationStandaloneAccessCodeCreationOutcome,
  AdministrationStandaloneAccessCodePin,
  AdministrationStandaloneAccessCodeResult,
  AdministrationVoucher,
  AdministrationWorkspaceSiteLocalWholeHourDateTime,
  administrationOperationGroup,
  administrationOperationGroupCheckingDhwFirst,
  CliBuildTarget,
  CliClientCompatibility,
  CliClientName,
  CliSession,
  CliSessionId,
  CurrentAdministrationCaller,
  isStandaloneAccessCodeWindowWithinContractDuration,
  requiresDhw,
  toAdministrationActorName,
} from "./workspace-admin-api";

const syntheticAddress = testEmailAddress("synthetic");

describe("standalone access-code contract", () => {
  const attemptId = "01980000-0000-7000-8000-000000000042";
  const validInput = {
    name: "  Booth A  ",
    startsAt: "2026-09-10T10:00",
    endsAt: "2026-09-10T12:00",
  };
  const decodeCreateInput = Schema.decodeUnknownSync(
    AdministrationStandaloneAccessCodeCreateInput,
    administrationInputParseOptions
  );
  const decodeSiteLocal = Schema.decodeUnknownSync(
    AdministrationWorkspaceSiteLocalWholeHourDateTime
  );

  test("decodes trimmed names and offset-free site-local times", () => {
    expect(decodeCreateInput(validInput)).toMatchObject({
      name: "Booth A",
      startsAt: "2026-09-10T10:00",
      endsAt: "2026-09-10T12:00",
    });
    expect(String(decodeSiteLocal("2026-03-29T03:00"))).toBe(
      "2026-03-29T03:00"
    );
    expect(String(decodeSiteLocal("2026-10-25T02:00"))).toBe(
      "2026-10-25T02:00"
    );
  });

  test("rejects excess creation properties", () => {
    expect(() =>
      decodeCreateInput({ ...validInput, deviceId: "EK1X" })
    ).toThrow();
    expect(() =>
      decodeCreateInput({ ...validInput, description: "Back booth" })
    ).toThrow();
  });

  test("rejects malformed, non-canonical, and non-whole-hour local times", () => {
    for (const value of [
      "not-a-date",
      "2026-13-01T10:00",
      "2026-02-30T10:00",
      "2026-09-10",
      "2026-09-10T10:30",
      "2026-09-10T10:00:00",
    ]) {
      expect(() => decodeSiteLocal(value)).toThrow();
    }
  });

  test("rejects nonexistent spring-forward local times", () => {
    expect(() => decodeSiteLocal("2026-03-29T02:00")).toThrow();
  });

  test("accepts windows that span Prague DST transitions on instants", () => {
    expect(() =>
      decodeCreateInput({
        ...validInput,
        startsAt: "2026-03-29T01:00",
        endsAt: "2026-03-29T04:00",
      })
    ).not.toThrow();
    expect(() =>
      decodeCreateInput({
        ...validInput,
        startsAt: "2026-10-25T00:00",
        endsAt: "2026-10-25T04:00",
      })
    ).not.toThrow();
  });

  test("discloses the PIN only through the created outcome", () => {
    const decodeOutcome = Schema.decodeUnknownSync(
      AdministrationStandaloneAccessCodeCreationOutcome,
      administrationInputParseOptions
    );
    const metadata = {
      attemptId,
      providerCredentialId: "provider-credential-id",
      name: "Booth A",
      startsAt: "2026-09-10T10:00",
      endsAt: "2026-09-10T12:00",
      issuedAt: "2026-09-10T08:00:00Z",
    };

    const created = decodeOutcome({
      ...metadata,
      outcome: "created",
      pin: "1234567",
    });
    if (created.outcome === "created") {
      expect(
        Schema.encodeSync(AdministrationStandaloneAccessCodePin)(created.pin)
      ).toBe("1234567");
    }

    expect(() => decodeOutcome({ ...metadata, outcome: "created" })).toThrow();

    const alreadyCreated = decodeOutcome({
      ...metadata,
      outcome: "already-created",
    });
    expect(alreadyCreated).toMatchObject({
      outcome: "already-created",
      attemptId,
      providerCredentialId: "provider-credential-id",
      name: "Booth A",
      issuedAt: "2026-09-10T08:00:00Z",
    });
    expect("pin" in alreadyCreated).toBe(false);
    expect(
      Schema.decodeUnknownSync(AdministrationStandaloneAccessCodeResult)(
        metadata
      )
    ).toMatchObject(metadata);
    expect(() =>
      decodeOutcome({
        ...metadata,
        outcome: "already-created",
        pin: "1234567",
      })
    ).toThrow();

    expect(() =>
      decodeOutcome({
        ...metadata,
        attemptId: "not-a-uuid",
        outcome: "created",
        pin: "1234567",
      })
    ).toThrow();
    expect(() =>
      decodeOutcome({ ...metadata, outcome: "created", pin: "1234567890" })
    ).toThrow();
    expect(() =>
      decodeOutcome({ ...metadata, outcome: "created", pin: "123456" })
    ).toThrow();
    expect(() => decodeOutcome({ ...metadata, outcome: "expired" })).toThrow();
  });
});

describe("standalone access-code duration contract", () => {
  const decodeSiteLocal = Schema.decodeUnknownSync(
    AdministrationWorkspaceSiteLocalWholeHourDateTime
  );
  const contractWindow = (startsAt: string, endsAt: string) => ({
    startsAt: decodeSiteLocal(startsAt),
    endsAt: decodeSiteLocal(endsAt),
  });

  test("accepts the bounds and counts the repeated fall-back hour on instants", () => {
    expect(
      isStandaloneAccessCodeWindowWithinContractDuration(
        contractWindow("2026-09-10T10:00", "2026-09-10T11:00")
      )
    ).toBe(true);
    expect(
      isStandaloneAccessCodeWindowWithinContractDuration(
        contractWindow("2026-09-10T10:00", "2026-10-08T10:00")
      )
    ).toBe(true);
    expect(
      isStandaloneAccessCodeWindowWithinContractDuration(
        contractWindow("2026-10-24T01:00", "2026-11-21T00:00")
      )
    ).toBe(true);
  });

  test("rejects empty, reversed, and overshooting windows", () => {
    expect(
      isStandaloneAccessCodeWindowWithinContractDuration(
        contractWindow("2026-09-10T10:00", "2026-09-10T10:00")
      )
    ).toBe(false);
    expect(
      isStandaloneAccessCodeWindowWithinContractDuration(
        contractWindow("2026-09-10T11:00", "2026-09-10T10:00")
      )
    ).toBe(false);
    expect(
      isStandaloneAccessCodeWindowWithinContractDuration(
        contractWindow("2026-09-10T10:00", "2026-10-08T11:00")
      )
    ).toBe(false);
    expect(
      isStandaloneAccessCodeWindowWithinContractDuration(
        contractWindow("2026-10-24T00:00", "2026-11-21T00:00")
      )
    ).toBe(false);
  });
});

describe("standalone access-code CLI endpoint contract", () => {
  const attemptId = "01980000-0000-7000-8000-000000000042";
  const decodeRequest = Schema.decodeUnknownSync(
    AdministrationStandaloneAccessCodeCreateRequest,
    administrationInputParseOptions
  );

  test("rejects excess properties and invalid windows before any handler runs", () => {
    const validInput = {
      name: "Booth A",
      startsAt: "2026-09-10T10:00",
      endsAt: "2026-09-10T12:00",
    };
    expect(() =>
      decodeRequest({ attemptId, input: validInput, source: "dhw-cli" })
    ).toThrow();
    expect(() =>
      decodeRequest({ attemptId: "not-a-uuid", input: validInput })
    ).toThrow();
    expect(() =>
      decodeRequest({
        attemptId,
        input: { ...validInput, endsAt: "2026-09-10T09:00" },
      })
    ).toThrow();
    expect(() =>
      decodeRequest({
        attemptId,
        input: {
          name: "Booth A",
          startsAt: "2026-09-10T10:00",
          endsAt: "2026-09-10T10:30",
        },
      })
    ).toThrow();
  });
});

describe("administration contract", () => {
  test("strictly decodes manual invoice input without restricting signed prices", () => {
    const input = {
      invoiceId: "01980000-0000-7000-8000-000000000009",
      customer: {
        kind: "new",
        details: {
          kind: "person",
          email: syntheticAddress,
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
      variableSymbol: "1234567890",
      lines: [{ description: "Space rental", price: "-12.34" }],
    };
    const decode = Schema.decodeUnknownSync(
      AdministrationInvoiceCreateInput,
      administrationInputParseOptions
    );

    expect(decode(input)).toMatchObject(input);
    expect(
      decode({
        ...input,
        payment: { status: "paid", date: "2026-08-10" },
      })
    ).toHaveProperty("payment.status", "paid");
    expect(() => decode({ ...input, typo: true })).toThrow();
    expect(() =>
      decode({ ...input, payment: { ...input.payment, typo: true } })
    ).toThrow();
    expect(() => decode({ ...input, variableSymbol: "12345678901" })).toThrow();
    expect(() =>
      decode({
        ...input,
        customer: {
          ...input.customer,
          details: { ...input.customer.details, typo: true },
        },
      })
    ).toThrow();
  });

  test("decodes pre-voucher administration responses", () => {
    expect(
      Schema.decodeUnknownSync(AdministrationDiscountMutationResult)({
        kind: "delete-code",
        createdDiscountId: null,
        createdCodeId: null,
      })
    ).toMatchObject({ createdVoucherId: null });

    expect(
      Schema.decodeUnknownSync(AdministrationDiscountDashboard)({
        discounts: [],
        codes: [],
        calendar: {
          events: [],
          unavailable: false,
          calendarUrl: "https://calendar.example.test",
          from: "2026-08-01",
          to: "2026-08-31",
        },
      })
    ).toMatchObject({ vouchers: [] });

    expect(
      Schema.decodeUnknownSync(AdministrationCustomerProfile)({
        customer: {
          id: "customer-id",
          displayName: "Synthetic Customer",
          email: null,
          phone: null,
          discountGroupId: null,
        },
        discountGroups: [],
        codes: [],
        claims: [],
      })
    ).toMatchObject({ vouchers: [], voucherClaims: [] });

    expect(
      Schema.decodeUnknownSync(AdministrationDiscountCodeClaim)({
        id: "claim-id",
        codeId: "01980000-0000-7000-8000-000000000001",
        dotyposCustomerId: "customer-id",
        state: "redeemed",
        paymentAttemptId: "payment-attempt-id",
        workspaceReservationId: "reservation-id",
        reservationExpiresAt: "2026-08-10T11:00:00Z",
        reservedAt: "2026-08-10T10:00:00Z",
        redeemedAt: "2026-08-10T10:01:00Z",
        releasedAt: null,
        releaseReason: null,
      }).appliedAmount
    ).toBeNull();
  });

  test("decodes info from a server without minimum dhw versions", () => {
    expect(
      Schema.decodeUnknownSync(AdminCliInfo)({
        apiVersion: "v1",
        service: "deskohub-workspace",
      })
    ).toEqual({
      apiVersion: "v1",
      service: "deskohub-workspace",
      minimumDhwVersions: {},
    });
  });

  test("decodes a campaign from before delivery modes as one-off", () => {
    // Also the shape of campaign results stored in the CLI mutation ledger.
    expect(
      Schema.decodeUnknownSync(AdministrationCampaignDetail)({
        id: "01980000-0000-7000-8000-000000000001",
        title: "October news",
        purpose: "operational",
        templateKey: "workspace",
        status: "sent",
        audienceId: null,
        locales: [],
        createdAt: "2026-10-01T10:00:00Z",
        updatedAt: "2026-10-01T10:00:00Z",
        content: {},
      })
    ).toMatchObject({ delivery: "once", status: "sent" });
  });

  test("keeps discount codes and vouchers as separate read models", () => {
    const decodeCode = Schema.decodeUnknownSync(AdministrationDiscountCode);
    const decodeVoucher = Schema.decodeUnknownSync(AdministrationVoucher);
    const common = {
      id: "01980000-0000-7000-8000-000000000001",
      code: "GIFT100",
      enabled: true,
      validFrom: null,
      validUntil: null,
      audienceSize: 0,
      reservedUses: 0,
      redeemedUses: 0,
      releasedUses: 0,
      createdAt: "2026-08-10T10:00:00Z",
      updatedAt: "2026-08-10T10:00:00Z",
    };

    expect(
      decodeCode({
        ...common,
        discountId: "01980000-0000-7000-8000-000000000002",
        maxUses: null,
        maxUsesPerCustomer: null,
        remainingUses: null,
      })
    ).toMatchObject({ code: "GIFT100", maxUses: null });
    expect(
      decodeVoucher({
        ...common,
        issuedCredit: { value: 10_000, exponent: 2, currency: "CZK" },
        remainingCredit: {
          value: 6500,
          exponent: 2,
          currency: "CZK",
        },
      })
    ).toMatchObject({ code: "GIFT100", remainingCredit: { value: 6500 } });
    expect(() =>
      decodeVoucher({
        ...common,
        issuedCredit: { value: 10_000, exponent: 2, currency: "CZK" },
        remainingCredit: {
          value: 11_000,
          exponent: 2,
          currency: "CZK",
        },
      })
    ).toThrow();
  });

  test("exposes refund work without changing successful payment state", () => {
    const attempt = Schema.decodeUnknownSync(AdministrationPaymentAttempt)({
      id: "payment-attempt-id",
      state: "paid",
      refundState: "required",
      providerOrderId: "order-id",
      providerLabel: "Online payment",
      stateLabel: "Paid",
      amount: { value: 1000, exponent: 2, currency: "CZK" },
      createdAt: "2026-08-13T12:00:00Z",
      providerOrderCreatedAt: "2026-08-13T12:00:01Z",
      updatedAt: "2026-08-13T12:01:00Z",
    });

    expect(attempt).toMatchObject({
      state: "paid",
      refundState: "required",
      refundedAmount: null,
      refundedAt: null,
    });
  });

  test("exposes access operations without exposing the PIN", () => {
    const grant = Schema.decodeUnknownSync(
      AdministrationReservationAccessGrant
    )({
      id: "grant-id",
      state: "issued",
      provider: "igloohome",
      credentialType: "algopin_hourly",
      deviceId: "EK1",
      providerCredentialId: "pin-id",
      accessName: "Deskohub reservation-id",
      scheduledStartsAt: "2099-07-01T08:00:00Z",
      startsAt: "2099-07-01T08:00:00Z",
      endsAt: "2099-07-01T16:00:00Z",
      provisioningStartedAt: null,
      issuedAt: "2099-06-01T08:00:00Z",
      failedAt: null,
      failureCode: null,
      createdAt: "2099-06-01T08:00:00Z",
      updatedAt: "2099-06-01T08:00:00Z",
      accessCode: null,
    });
    expect("accessCode" in grant).toBe(false);
    expect(
      Schema.decodeUnknownSync(AdministrationReservationAccessMutation)({
        kind: "confirm-provider-credential-removed",
        providerCredentialRemoved: true,
      })
    ).toEqual({
      kind: "confirm-provider-credential-removed",
      providerCredentialRemoved: true,
    });
    expect(() =>
      Schema.decodeUnknownSync(AdministrationReservationAccessMutation)({
        kind: "confirm-provider-credential-removed",
        providerCredentialRemoved: false,
      })
    ).toThrow();
  });

  test("exposes office reservation and invoice relationships", () => {
    const reservationInput = {
      id: "reservation-id",
      customerId: "customer-id",
      customer: null,
      liveDetailsAvailable: false,
      startsAt: "2026-08-10T00:00:00+02:00[Europe/Prague]",
      endsAt: "2026-08-11T00:00:00+02:00[Europe/Prague]",
      date: "2026-08-10",
      type: "office",
      typeLabel: "Office",
      status: { group: "in_progress", label: "In progress" },
      statusNote: null,
      createdAt: "2026-08-01T12:00:00Z",
      latestPayment: null,
      updatedAt: "2026-08-01T12:00:00Z",
    } as const;
    const reservation = Schema.decodeUnknownSync(
      AdministrationReservationSummary
    )({ ...reservationInput, purpose: "business" });
    expect(
      Schema.decodeUnknownSync(AdministrationReservationQuery)({
        type: "office",
      })
    ).toEqual({ type: "office" });
    expect(
      Schema.decodeUnknownSync(AdministrationReservationQuery)({
        type: "table",
      })
    ).toEqual({ type: "table" });
    expect(
      Schema.decodeUnknownSync(AdministrationReservationSummary)({
        ...reservationInput,
        type: "table",
        typeLabel: "Team Table",
      })
    ).toMatchObject({ type: "table", typeLabel: "Team Table" });
    expect(
      Schema.decodeUnknownSync(AdministrationReservationQuery)({
        status: "needs_attention",
      })
    ).toEqual({ status: "needs_attention" });
    const invoice = Schema.decodeUnknownSync(AdministrationInvoiceListItem)({
      id: "01980000-0000-7000-8000-000000000009",
      invoiceNumber: "WS-FV-2026-000001",
      issuedAt: "2026-08-12T12:00:00Z",
      customerId: "customer-id",
      customerName: "Synthetic Business",
      reservationId: "reservation-id",
      total: "1000",
      currency: "CZK",
      paymentStatus: "paid",
      source: "reservation-request",
      actor: null,
      delivery: { customer: "accepted", internal: "accepted" },
      needsAttention: false,
    });
    expect(reservation).toMatchObject({ purpose: "business", type: "office" });
    expect(invoice).toMatchObject({
      customerId: "customer-id",
      reservationId: "reservation-id",
    });
    expect(
      Schema.decodeUnknownSync(AdministrationReservationSummary)(
        reservationInput
      ).purpose
    ).toBeNull();
    const {
      customerId: _customerId,
      reservationId: _reservationId,
      ...rest
    } = invoice;
    expect(
      Schema.decodeUnknownSync(AdministrationInvoiceListItem)(rest)
    ).toMatchObject({ customerId: null, reservationId: null });
    expect(invoice.passProduct).toBeNull();
    expect(
      Schema.decodeUnknownSync(AdministrationInvoiceListItem)({
        ...invoice,
        source: "legacy",
        passProduct: "unlimited",
      })
    ).toMatchObject({ source: "legacy", passProduct: "unlimited" });
  });

  test("validates discount mutations at the shared HTTP boundary", () => {
    const discountId = "01980000-0000-7000-8000-000000000001";
    const decode = Schema.decodeUnknownSync(
      AdministrationDiscountMutation,
      administrationInputParseOptions
    );

    expect(
      decode({
        kind: "create-discount",
        discount: {
          labels: { "cs-CZ": "Léto", "en-US": "Summer" },
          adjustment: { kind: "percentage", basisPoints: 1500 },
          products: [{ kind: "cowork" }],
        },
      })
    ).toEqual({
      kind: "create-discount",
      discount: {
        labels: { "cs-CZ": "Léto", "en-US": "Summer" },
        adjustment: { kind: "percentage", basisPoints: 1500 },
        products: [{ kind: "cowork" }],
      },
    });

    expect(() =>
      decode({
        kind: "update-discount",
        discount: {
          id: discountId,
          labels: { "cs-CZ": "Léto", "en-US": "Summer" },
          adjustment: {
            kind: "fixed",
            amount: { value: 1000, exponent: 2, currency: "CZK" },
          },
          products: [{ kind: "cowork" }, { kind: "cowork" }],
        },
      })
    ).toThrow();

    const discountGroupMutation = decode({
      kind: "set-customer-discount-group",
      customerId: "customer-id",
      discountGroupId: "discount-group-id",
    });
    expect(discountGroupMutation.kind).toBe("set-customer-discount-group");
    if (discountGroupMutation.kind === "set-customer-discount-group") {
      expect(
        Schema.encodeSync(AdministrationDotyposCustomerId)(
          discountGroupMutation.customerId
        )
      ).toBe("customer-id");
      if (discountGroupMutation.discountGroupId) {
        expect(
          Schema.encodeSync(AdministrationDotyposDiscountGroupId)(
            discountGroupMutation.discountGroupId
          )
        ).toBe("discount-group-id");
      }
    }

    expect(() =>
      decode({
        kind: "create-discount",
        discount: {
          labels: {
            "cs-CZ": "Léto",
            "en-US": "Summer",
            "de-DE": "Sommer",
          },
          adjustment: { kind: "percentage", basisPoints: 1500 },
          products: [{ kind: "cowork" }],
        },
      })
    ).toThrow();

    expect(() =>
      decode({
        kind: "create-code",
        code: {
          code: "SUMMER10",
          enabled: true,
          validFrom: "2026-08-11T00:00:00Z",
          validUntil: "2026-08-10T00:00:00Z",
          maxUses: null,
        },
        discount: { kind: "existing", discountId },
      })
    ).toThrow();

    expect(
      decode({
        kind: "create-voucher",
        voucher: {
          code: "VOUCHER100",
          enabled: true,
          validFrom: null,
          validUntil: null,
          credit: { value: 10_000, exponent: 2, currency: "CZK" },
        },
      })
    ).toMatchObject({
      kind: "create-voucher",
      voucher: { credit: { value: 10_000 } },
    });
  });
  test("accepts Team Table and cowork tier targets and rejects invalid target combinations", () => {
    const decodeProducts = (
      products: ReadonlyArray<{ readonly kind: string; readonly tier?: string }>
    ) =>
      Schema.decodeUnknownSync(
        AdministrationDiscountMutation,
        administrationInputParseOptions
      )({
        kind: "create-discount",
        discount: {
          labels: { "cs-CZ": "Léto", "en-US": "Summer" },
          adjustment: { kind: "percentage", basisPoints: 1500 },
          products,
        },
      });

    for (const products of [
      [{ kind: "cowork", tier: "open-space" }],
      [
        { kind: "cowork", tier: "open-space" },
        { kind: "cowork", tier: "reserved-desk" },
        { kind: "office" },
      ],
      [{ kind: "cowork" }, { kind: "meeting-room" }],
      [{ kind: "table" }],
    ]) {
      expect(decodeProducts(products)).toMatchObject({
        discount: { products },
      });
    }

    for (const products of [
      [{ kind: "cowork" }, { kind: "cowork", tier: "reserved-desk" }],
      [
        { kind: "cowork", tier: "open-space" },
        { kind: "cowork", tier: "open-space" },
      ],
      [{ kind: "cowork", tier: "basic" }],
      [{ kind: "office", tier: "open-space" }],
      [{ kind: "table", tier: "open-space" }],
      [{ kind: "table" }, { kind: "table" }],
    ]) {
      expect(() => decodeProducts(products)).toThrow();
    }
  });

  test("decodes strict reservation product-details backfill batches", () => {
    const decodeInput = Schema.decodeUnknownSync(
      AdministrationReservationProductDetailsBackfillInput,
      administrationInputParseOptions
    );
    expect(decodeInput({ dryRun: true, after: null })).toEqual({
      dryRun: true,
      after: null,
    });
    expect(() => decodeInput({ dryRun: true })).toThrow();
    expect(() =>
      decodeInput({ dryRun: false, after: null, limit: 10 })
    ).toThrow();

    const decodeBatch = Schema.decodeUnknownSync(
      AdministrationReservationProductDetailsBackfillBatch
    );
    const batch = {
      updated: 1,
      alreadyComplete: 2,
      unresolved: [
        {
          reservationId: "reservation-a",
          family: "meeting-room",
          reason: "interval_not_in_catalog",
        },
      ],
      nextCursor: "reservation-b",
    };
    expect<unknown>(decodeBatch(batch)).toEqual(batch);
    for (const unresolved of [
      {
        reservationId: "reservation-a",
        family: "cowork",
        reason: "dotypos_seats_invalid",
      },
      {
        reservationId: "reservation-a",
        family: "office",
        reason: "note_unparsed",
      },
    ]) {
      expect(() =>
        decodeBatch({ ...batch, unresolved: [unresolved] })
      ).toThrow();
    }
  });

  test("rejects invalid reservation filters before service execution", () => {
    expect(() =>
      Schema.decodeUnknownSync(AdministrationReservationQuery)({ page: 0 })
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(AdministrationReservationQuery)({
        date: "10-08-2026",
      })
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(AdministrationReservationQuery)({
        date: "2026-13-01",
      })
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(AdministrationReservationLookupQuery)({
        identifier: "   ",
      })
    ).toThrow();
  });

  test("validates customer list and search queries", () => {
    expect(
      Schema.decodeUnknownSync(AdministrationCustomerQuery)({ page: 3 })
    ).toEqual({ page: 3 });
    expect(
      Schema.decodeUnknownSync(AdministrationCustomerSearchQuery)({
        query: "  Ada  ",
      })
    ).toEqual({ query: "Ada" });
    expect(() =>
      Schema.decodeUnknownSync(AdministrationCustomerQuery)({ page: 0 })
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(AdministrationCustomerSearchQuery)({
        query: "A",
      })
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(AdministrationCustomerSearchQuery)({
        query: "Ada;drop",
      })
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(AdministrationCustomerReservationsQuery)({
        page: 0,
      })
    ).toThrow();
  });
});

describe("overview contract", () => {
  // `AdministrationOverview` as released dhw binaries decode it, before the
  // customer counts and refund attention.
  const ReleasedAdministrationOverview = Schema.Struct({
    today: AdministrationOverviewMetric,
    upcoming: AdministrationOverviewMetric,
    lastSevenDays: AdministrationOverviewMetric,
  });
  const reservationMetrics = {
    today: { completed: 1, unavailable: false, value: 2 },
    upcoming: { completed: 0, unavailable: false, value: 5 },
    lastSevenDays: { completed: 3, unavailable: false, value: 4 },
  };
  const customerId = AdministrationDotyposCustomerId.make("customer-1");

  test("keeps the overview readable by released dhw", () => {
    const response = Schema.encodeSync(AdministrationOverview)({
      ...reservationMetrics,
      uniqueCustomers: {
        customers: [
          {
            customerId,
            customer: {
              id: customerId,
              displayName: "Synthetic Customer",
              email: syntheticAddress,
              phone: null,
            },
          },
        ],
        unavailable: false,
        value: 1,
      },
      newCustomers: { customers: [], unavailable: false, value: 0 },
      attention: { unavailable: false, value: 3 },
      refundAttention: { unavailable: false, value: 2 },
      passWithdrawalAttention: { unavailable: false, value: 1 },
      passChangeAttention: { unavailable: false, value: 1 },
      passBookingAttention: { unavailable: false, value: 1 },
    });

    expect(
      Schema.decodeUnknownSync(ReleasedAdministrationOverview)(response)
    ).toEqual(reservationMetrics);
  });

  test("reads an older server's overview as not reporting the newer counts", () => {
    const unreported = { unavailable: true, value: 0 };

    expect(
      Schema.decodeUnknownSync(AdministrationOverview)(reservationMetrics)
    ).toEqual({
      ...reservationMetrics,
      uniqueCustomers: { ...unreported, customers: [] },
      newCustomers: { ...unreported, customers: [] },
      attention: unreported,
      refundAttention: unreported,
      passWithdrawalAttention: unreported,
      passChangeAttention: unreported,
      passBookingAttention: unreported,
    });
  });
});

describe("payment order contract", () => {
  // As dhw binaries up to 1.44 decode them, before pass payments.
  const ReleasedAdministrationOrder = AdministrationOrder.mapFields(
    Struct.omit(["passLink"])
  );
  const ReleasedAdministrationOperation = AdministrationOperation.mapFields(
    Struct.omit(["linkedPassId"])
  );
  const releasedOrder = {
    orderId: AdministrationNexiOrderId.make("pass-order"),
    provider: null,
    providerAvailable: true,
    providerStatus: "not_returned",
    link: null,
  } as const;
  const passId = AdministrationPassId.make(
    "01980000-0000-7000-8000-0000000000bb"
  );

  test("keeps pass payments readable by released dhw, as unlinked", () => {
    const money = { value: 250_000, exponent: 2, currency: "CZK" };
    const order = Schema.encodeSync(AdministrationOrder)({
      ...releasedOrder,
      passLink: {
        paymentAttemptId: AdministrationPaymentAttemptId.make("attempt-1"),
        passId,
        state: "paid",
        statusLabel: "Paid",
        refundState: "required",
        amount: money,
        refundTarget: money,
        refundedAmount: null,
        refundedAt: null,
        attemptCreatedAt: "2026-12-01T09:00:00Z",
        providerOrderCreatedAt: null,
        providerOrderCreatedAtEstimated: true,
      },
    });
    expect(
      Schema.decodeUnknownSync(ReleasedAdministrationOrder)(order)
    ).toEqual(releasedOrder);
    expect(
      Schema.decodeUnknownSync(ReleasedAdministrationOperation)(
        Schema.encodeSync(AdministrationOperation)({
          linkedReservationId: null,
          linkedPassId: passId,
        })
      )
    ).toEqual({ linkedReservationId: null });
  });

  test("reads an older server's payments as having no pass", () => {
    expect(
      Schema.decodeUnknownSync(AdministrationOrder)(releasedOrder)
    ).toEqual({ ...releasedOrder, passLink: null });
    expect(
      Schema.decodeUnknownSync(AdministrationOperation)({
        linkedReservationId: null,
      })
    ).toEqual({ linkedReservationId: null, linkedPassId: null });
  });
});

describe("reservation summary contract", () => {
  // `AdministrationReservationSummary` as released dhw binaries decode it,
  // before the early-setup start.
  const ReleasedAdministrationReservationSummary =
    AdministrationReservationSummary.mapFields(Struct.omit(["setupStartsAt"]));
  const summary = {
    id: "reservation-id",
    customerId: "customer-id",
    customer: null,
    liveDetailsAvailable: true,
    startsAt: "2026-08-10T08:00:00Z",
    endsAt: "2026-08-10T09:00:00Z",
    date: "2026-08-10",
    type: "meeting-room",
    typeLabel: "Meeting Room",
    purpose: null,
    status: { group: "complete", label: "Complete" },
    statusNote: null,
    createdAt: "2026-08-01T12:00:00Z",
    latestPayment: null,
    updatedAt: "2026-08-01T12:00:00Z",
  } as const;

  test("keeps an early-setup summary readable by released dhw", () => {
    const response = Schema.encodeSync(AdministrationReservationSummary)(
      Schema.decodeUnknownSync(AdministrationReservationSummary)({
        ...summary,
        setupStartsAt: "2026-08-10T07:45:00Z",
      })
    );

    expect(
      Schema.decodeUnknownSync(ReleasedAdministrationReservationSummary)(
        response
      )
    ).toEqual(
      Schema.decodeUnknownSync(ReleasedAdministrationReservationSummary)(
        summary
      )
    );
  });

  test("reads an older server's summary as having no early setup", () => {
    expect(
      Schema.decodeUnknownSync(AdministrationReservationSummary)(summary)
        .setupStartsAt
    ).toBeNull();
  });
});

describe("reservation detail contract", () => {
  // `AdministrationReservationDetail` as released dhw binaries decode it,
  // before restoring reservations.
  const ReleasedAdministrationReservationDetail =
    AdministrationReservationDetail.mapFields(
      Struct.omit(["canRestore", "restoration", "restorationOwed"])
    );
  const detail = {
    reservation: {
      id: "reservation-id",
      customerId: "customer-id",
      customer: null,
      liveDetailsAvailable: true,
      startsAt: "2026-08-10T08:00:00Z",
      endsAt: "2026-08-10T09:00:00Z",
      date: "2026-08-10",
      type: "meeting-room",
      typeLabel: "Meeting Room",
      purpose: null,
      status: { group: "cancelled", label: "Cancelled" },
      statusNote: null,
      createdAt: "2026-08-01T12:00:00Z",
      latestPayment: null,
      updatedAt: "2026-08-01T12:00:00Z",
    },
    booking: null,
    lifecycle: {
      currentStage: "cancelled",
      label: "Reservation cancelled",
      reachedStages: ["started", "held", "cancelled"],
      tone: "neutral",
    },
    timeline: [],
    paymentAttempts: [],
    orders: [],
    discounts: [],
    accessGrant: null,
    otherCustomerReservations: [],
    sameDateReservations: [],
    references: {
      workspaceReservationId: "reservation-id",
      dotyposReservationId: "booking-id",
      customerId: "customer-id",
    },
    canCancel: false,
  } as const;

  test("keeps a restorable detail readable by released dhw", () => {
    const restorable = {
      ...detail,
      canRestore: true,
      restoration: {
        cancellationEmailRecorded: true,
        issuesNewAccess: true,
        clearsRefundRequirement: false,
        refundedPayment: {
          amount: { value: 25_000, exponent: 2, currency: "CZK" },
          coverage: "partial",
        },
      },
    } as const;
    const response = Schema.encodeSync(AdministrationReservationDetail)(
      Schema.decodeUnknownSync(AdministrationReservationDetail)(restorable)
    );

    expect(response).toMatchObject(restorable);
    expect(
      Schema.decodeUnknownSync(ReleasedAdministrationReservationDetail)(
        response
      )
    ).toEqual(
      Schema.decodeUnknownSync(ReleasedAdministrationReservationDetail)(detail)
    );
  });

  test("reads an older server's detail as not restorable", () => {
    const decoded = Schema.decodeUnknownSync(AdministrationReservationDetail)(
      detail
    );

    expect(decoded.canRestore).toBe(false);
    expect(decoded.restoration).toBeNull();
    expect(decoded.restorationOwed).toBeNull();
  });
});

describe("CLI session contract", () => {
  // `CliSession` as released dhw-v1.17.0 binaries decode it; they read a null
  // approver as a legacy session that can't issue invoices or access codes.
  const ReleasedCliSession = Schema.Struct({
    id: CliSessionId,
    approvedBy: Schema.NullOr(
      Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(80))
    ).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(null))),
    clientName: CliClientName,
    cliVersion: Schema.String,
    buildTarget: CliBuildTarget,
    createdAt: Schema.String,
    lastUsedAt: Schema.String,
    expiresAt: Schema.NullOr(Schema.String).pipe(
      Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
    ),
  });
  const shortEmail = AdministrationActorEmail.make(syntheticAddress);
  const longEmail = AdministrationActorEmail.make(
    testEmailAddress("a".repeat(120))
  );
  const sessionFor = (email: AdministrationActorEmail) =>
    Schema.encodeSync(CliSession)({
      id: CliSessionId.make("123e4567-e89b-42d3-a456-426614174000"),
      approvedBy: toAdministrationActorName(email),
      approvedByEmail: email,
      clientName: "synthetic compatibility client",
      cliVersion: "1.17.0",
      buildTarget: "linux-x64-baseline",
      createdAt: "2026-10-16T00:00:00.000Z",
      lastUsedAt: "2026-10-16T00:00:00.000Z",
      expiresAt: null,
    });

  test.each([shortEmail, longEmail])(
    "keeps a session approved by %s readable by released dhw",
    (email) => {
      const released = Schema.decodeUnknownSync(ReleasedCliSession)(
        sessionFor(email)
      );

      const approvedBy = released.approvedBy;
      if (approvedBy === null) {
        throw new Error("The released session lost its approver.");
      }
      expect(approvedBy.length).toBeLessThanOrEqual(80);
    }
  );

  test("gives current dhw the full approver email", () => {
    expect(
      Schema.decodeUnknownSync(CliSession)(sessionFor(longEmail))
    ).toMatchObject({
      approvedBy: `${longEmail.slice(0, 79)}…`,
      approvedByEmail: longEmail,
    });
  });

  test("reads a session from a server without the approver email", () => {
    const { approvedByEmail: _, ...released } = sessionFor(shortEmail);

    expect(Schema.decodeUnknownSync(CliSession)(released)).toMatchObject({
      approvedBy: shortEmail,
      approvedByEmail: null,
    });
  });

  test("shortens an approver email without splitting a character", () => {
    const email = AdministrationActorEmail.make(
      testEmailAddress(`${"a".repeat(78)}😀`)
    );

    expect<string>(toAdministrationActorName(email)).toBe(`${"a".repeat(78)}…`);
    expect<string>(toAdministrationActorName(shortEmail)).toBe(shortEmail);
  });
});

describe("administration operation groups", () => {
  const minimum = DhwVersion.make("1.2.3");
  const read = <const Name extends string, const Path extends `/${string}`>(
    name: Name,
    path: Path
  ) =>
    HttpApiEndpoint.get(name, path, { success: Schema.String }).annotate(
      AdministrationOperationBehavior,
      readOperation
    );

  const SampleApi = HttpApi.make("sampleApi")
    .add(
      administrationOperationGroupCheckingDhwFirst(
        HttpApiGroup.make("checkedFirst").add(
          read("read", "/first").annotate(
            MinimumDhwVersion,
            Option.some(minimum)
          )
        )
      )
    )
    .add(
      HttpApiGroup.make("checkedPerEndpoint")
        .add(read("read", "/unversioned"))
        .add(read("readVersioned", "/versioned").pipe(requiresDhw(minimum)))
        .pipe(administrationOperationGroup)
    );

  const ran: Array<string> = [];
  const recording =
    (name: string) =>
    <A, E, R>(httpEffect: Effect.Effect<A, E, R>) =>
      Effect.andThen(
        Effect.sync(() => ran.push(name)),
        httpEffect
      );
  const answered = Effect.succeed("answered");

  const server = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(SampleApi).pipe(
      Layer.provide(
        Layer.mergeAll(
          HttpApiBuilder.group(SampleApi, "checkedFirst", (handlers) =>
            handlers.handle("read", () => answered)
          ),
          HttpApiBuilder.group(SampleApi, "checkedPerEndpoint", (handlers) =>
            handlers
              .handle("read", () => answered)
              .handle("readVersioned", () => answered)
          )
        )
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(AdministrationAuthentication, {
            bearer: (httpEffect) =>
              recording("authentication")(
                Effect.provideService(httpEffect, CurrentAdministrationCaller, {
                  actor: {
                    accountId: AdministrationAccountId.make("account-1"),
                    email: syntheticAddress,
                  },
                  channel: {
                    _tag: "CliSession",
                    sessionId: CliSessionId.make(
                      "01980000-0000-7000-8000-000000000000"
                    ),
                  },
                })
              ),
          }),
          Layer.succeed(AdministrationActionRecord, recording("action record")),
          Layer.succeed(CliClientCompatibility, recording("dhw version check"))
        )
      ),
      Layer.provide(HttpServer.layerServices)
    ),
    { disableLogger: true }
  );
  afterAll(() => server.dispose());

  test.each([
    ["/first", ["dhw version check", "authentication", "action record"]],
    ["/unversioned", ["authentication", "action record"]],
    ["/versioned", ["authentication", "action record", "dhw version check"]],
  ])(
    "serves %s under the CLI prefix, recording inside authentication",
    async (path, expected) => {
      ran.length = 0;
      const response = await server.handler(
        new Request(`https://workspace.deskohub.test/api/v1/cli${path}`)
      );

      expect(response.status).toBe(200);
      expect(ran).toEqual(expected);
    }
  );

  test("an endpoint requiring a dhw names its refusal only when given one", () => {
    const defaulted = read("read", "/read").pipe(requiresDhw(minimum));
    const unavailable = read("read", "/read").pipe(
      requiresDhw(minimum, "CliServiceUnavailable")
    );

    expect(Context.get(defaulted.annotations, MinimumDhwVersion)).toEqual(
      Option.some(minimum)
    );
    expect(defaulted.annotations.mapUnsafe.has(OutdatedDhwRefusal.key)).toBe(
      false
    );
    expect(Context.get(unavailable.annotations, OutdatedDhwRefusal)).toBe(
      "CliServiceUnavailable"
    );
    expect(
      [defaulted, unavailable].map(({ middlewares }) =>
        middlewares.has(CliClientCompatibility)
      )
    ).toEqual([true, true]);
  });

  test("a group's type requires the dhw check exactly when it installs one", () => {
    const checkedFirst = administrationOperationGroupCheckingDhwFirst(
      HttpApiGroup.make("checkedFirst").add(read("read", "/read"))
    );
    const unchecked = administrationOperationGroup(
      HttpApiGroup.make("unchecked").add(read("read", "/read"))
    );
    const checkedFirstRequires: CliClientCompatibility extends HttpApiEndpoint.Middleware<
      typeof checkedFirst.endpoints.read
    >
      ? true
      : false = true;
    const uncheckedRequires: CliClientCompatibility extends HttpApiEndpoint.Middleware<
      typeof unchecked.endpoints.read
    >
      ? true
      : false = false;

    const uncheckedMiddlewares: ReadonlySet<unknown> =
      unchecked.endpoints.read.middlewares;
    expect([
      checkedFirst.endpoints.read.middlewares.has(CliClientCompatibility),
      uncheckedMiddlewares.has(CliClientCompatibility),
    ]).toEqual([checkedFirstRequires, uncheckedRequires]);
  });

  test("refuses a minimum nothing checks, a check after a first one, and a CLI-only endpoint", () => {
    const declare =
      <Id extends string, Endpoints extends HttpApiEndpoint.Constraint>(
        group: HttpApiGroup.HttpApiGroup<Id, Endpoints>,
        checksFirst?: "checksFirst"
      ) =>
      () =>
        checksFirst === undefined
          ? administrationOperationGroup(group)
          : administrationOperationGroupCheckingDhwFirst(group);

    expect(
      declare(
        HttpApiGroup.make("unchecked").add(
          read("read", "/read").annotate(
            MinimumDhwVersion,
            Option.some(minimum)
          )
        )
      )
    ).toThrow("unchecked.read");
    expect(
      declare(
        HttpApiGroup.make("unchecked")
          .add(read("read", "/read"))
          .annotate(MinimumDhwVersion, Option.some(minimum))
      )
    ).toThrow("unchecked.read");
    expect(
      declare(
        HttpApiGroup.make("checkedTwice").add(
          read("read", "/read").pipe(requiresDhw(minimum))
        ),
        "checksFirst"
      )
    ).toThrow("checkedTwice.read");
    expect(
      declare(
        HttpApiGroup.make("cli").add(
          HttpApiEndpoint.get("handshake", "/handshake", {
            success: Schema.String,
          }).annotate(CliOnly, { reason: "Signs the CLI in." })
        )
      )
    ).toThrow("cli.handshake");
    // An endpoint's own annotation overrides its group's.
    expect(
      declare(
        HttpApiGroup.make("exempt")
          .add(read("read", "/read").annotate(MinimumDhwVersion, Option.none()))
          .annotate(MinimumDhwVersion, Option.some(minimum))
      )
    ).not.toThrow();
  });
});

test("campaign and invoice contracts accept exactly the supported locales", () => {
  for (const schema of [
    AdministrationCampaignLocale,
    AdministrationInvoiceCreateInput.fields.locale,
    AdministrationInvoiceDetail.fields.locale,
  ]) {
    expect([...schema.literals]).toEqual([...supportedLocales]);
    const decode = Schema.decodeUnknownSync(schema);
    expect(supportedLocales.map((locale) => decode(locale))).toEqual([
      ...supportedLocales,
    ]);
  }
});

describe("discount code service dates contract", () => {
  const discountId = "01980000-0000-7000-8000-000000000002";
  const codeId = "01980000-0000-7000-8000-000000000001";
  const decodeMutation = Schema.decodeUnknownSync(
    AdministrationDiscountMutation,
    administrationInputParseOptions
  );
  const codeConfiguration = {
    code: "SUMMER10",
    enabled: true,
    validFrom: null,
    validUntil: null,
    maxUses: null,
  };
  type CodeServiceDates = {
    readonly serviceDateFrom?: string | null;
    readonly serviceDateUntil?: string | null;
  };
  const updateCode = (serviceDates: CodeServiceDates) =>
    decodeMutation({
      kind: "update-code",
      code: { id: codeId, discountId, ...codeConfiguration, ...serviceDates },
    });
  const createCode = (serviceDates: CodeServiceDates) =>
    decodeMutation({
      kind: "create-code",
      code: { ...codeConfiguration, ...serviceDates },
      discount: { kind: "existing", discountId },
    });
  const storedCode = {
    id: codeId,
    discountId,
    code: "SUMMER10",
    enabled: true,
    validFrom: null,
    validUntil: null,
    audienceSize: 0,
    reservedUses: 0,
    redeemedUses: 0,
    releasedUses: 0,
    createdAt: "2026-08-10T10:00:00Z",
    updatedAt: "2026-08-10T10:00:00Z",
    maxUses: null,
    maxUsesPerCustomer: null,
    remainingUses: null,
  };

  test("accepts an omitted, cleared, one-day, or longer pair", () => {
    const omitted = updateCode({});
    expect(omitted.kind).toBe("update-code");
    expect(
      omitted.kind === "update-code" ? Object.keys(omitted.code) : []
    ).not.toContain("serviceDateFrom");
    for (const serviceDates of [
      { serviceDateFrom: null, serviceDateUntil: null },
      { serviceDateFrom: "2026-07-15", serviceDateUntil: "2026-07-15" },
      { serviceDateFrom: "2026-07-01", serviceDateUntil: "2026-07-31" },
    ]) {
      expect(updateCode(serviceDates)).toMatchObject({ code: serviceDates });
      expect(createCode(serviceDates)).toMatchObject({ code: serviceDates });
    }
  });

  test("rejects half, inverted, and non-canonical pairs", () => {
    for (const serviceDates of [
      { serviceDateFrom: "2026-07-01" },
      { serviceDateUntil: "2026-07-31" },
      { serviceDateFrom: null },
      { serviceDateFrom: "2026-07-01", serviceDateUntil: null },
      { serviceDateFrom: null, serviceDateUntil: "2026-07-31" },
      { serviceDateFrom: "2026-07-31", serviceDateUntil: "2026-07-01" },
      { serviceDateFrom: "2026-7-1", serviceDateUntil: "2026-07-31" },
      { serviceDateFrom: "2026-02-30", serviceDateUntil: "2026-03-31" },
      {
        serviceDateFrom: "2026-07-01T00:00:00Z",
        serviceDateUntil: "2026-07-31",
      },
    ]) {
      expect(() => updateCode(serviceDates)).toThrow();
      expect(() => createCode(serviceDates)).toThrow();
    }
  });

  test("keeps service dates off vouchers", () => {
    expect(() =>
      decodeMutation({
        kind: "create-voucher",
        voucher: {
          ...codeConfiguration,
          credit: { value: 10_000, exponent: 2, currency: "CZK" },
          serviceDateFrom: "2026-07-01",
          serviceDateUntil: "2026-07-31",
        },
      })
    ).toThrow();
  });

  test("keeps a code with service dates readable by released dhw", () => {
    const {
      serviceDateFrom: _from,
      serviceDateUntil: _until,
      ...released
    } = AdministrationDiscountCode.fields;
    const response = Schema.encodeSync(AdministrationDiscountCode)(
      Schema.decodeUnknownSync(AdministrationDiscountCode)({
        ...storedCode,
        serviceDateFrom: "2026-07-01",
        serviceDateUntil: "2026-07-31",
      })
    );

    expect(
      Schema.decodeUnknownSync(Schema.Struct(released))(response)
    ).toMatchObject({ id: codeId, code: "SUMMER10" });
  });

  test("reads an older server's code as having no service dates", () => {
    expect(
      Schema.decodeUnknownSync(AdministrationDiscountCode)(storedCode)
    ).toMatchObject({ serviceDateFrom: null, serviceDateUntil: null });
  });
});
