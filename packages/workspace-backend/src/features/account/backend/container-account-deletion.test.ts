import { describe, expect, test } from "bun:test";
import { CloudinaryPublicIdSchema } from "@deskohub/cloudinary";
import { CloudinaryService } from "@deskohub/cloudinary/runtime";
import {
  DotyposCloudIdSchema,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposCustomerSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import {
  ExternalAPIError,
  isNexiRequestRejection,
  type NetworkError,
  NexiContractIdSchema,
  NexiCorrelationIdSchema,
  NexiOperationIdSchema,
  NexiOrderIdSchema,
  NexiService,
} from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { Cause, Effect, Layer, Option, Result } from "effect";
import { makeRecordingAdvisoryLock } from "../../../db/postgres-advisory-lock.test-utils";
import {
  makeRecordingWorkspaceDatabase,
  rowValues,
} from "../../../db/recording-database.test-utils";
import {
  type CustomerCardContractRow,
  type CustomerCardEnrollmentRow,
  customerCardContracts,
  customerCardEnrollments,
} from "../../../db/schema";
import { previewExternalProviders } from "../../../shared/preview-external-providers";
import { makePreviewHarness } from "../../../shared/preview-external-providers.test-utils";
import { makeRecordingCloudinary } from "../../../shared/preview-media.test-utils";
import {
  bindingFor,
  configured,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
  withAmbientEnv,
} from "../../../shared/preview-runtime.test-utils";
import { checkRefusedInvoiceHosts } from "../../accounting/installed-invoice-host.test-utils";
import {
  forbidCheckoutNetwork,
  withNexiCredentials,
} from "../../checkout/checkout-payment-host.test-utils";
import {
  containerAccountDeletion,
  makeContainerAccountDeletion,
} from "./container-account-deletion";
import { CustomerAccountDeletionService } from "./customer-account-deletion";
import { PreviewUnavailableNexi } from "./preview-account-deletion";
import { getSavedCardCustomerReference } from "./saved-card/saved-card-customer-reference";

forbidCheckoutNetwork();

const accountId = customerAccountIdSchema.make("deletion-preview-account");
const accountEmail = testEmailAddress("deletion-preview");
const sealedKey = `k1:${Buffer.alloc(32, 7).toString("base64url")}`;
const sha256Digest = "a".repeat(64);
const now = Temporal.Now.instant();

const syntheticCloudinarySettings: Settings = {
  NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic-cloud",
  CLOUDINARY_API_KEY: "synthetic-key",
  CLOUDINARY_API_SECRET: "synthetic-secret",
};

const syntheticDotyposSettings: Settings = {
  DOTYPOS_API_URL: "https://dotypos.invalid",
  DOTYPOS_API_TIMEOUT: "1000",
  DOTYPOS_BRANCH_ID: "1",
  DOTYPOS_CLIENT_ID: "synthetic-client",
  DOTYPOS_CLIENT_SECRET: "synthetic-secret",
  DOTYPOS_CLOUD_ID: "1",
  DOTYPOS_EMPLOYEE_ID: "1",
  DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
};

const validRuntime = runtimeFor(1878, "api");
const validSettings: Settings = {
  ...runtimeSettingsFor(validRuntime),
  CHECKOUT_PAY_STATE_KEYS: sealedKey,
  ...syntheticCloudinarySettings,
};

interface SyntheticAccountDatabaseOptions {
  readonly review?: boolean;
  readonly linkedCustomerId?: DotyposCustomerId | null;
  readonly enrollments?: readonly CustomerCardEnrollmentRow[];
  readonly activeContracts?: readonly CustomerCardContractRow[];
  readonly hasRenewalContracts?: boolean;
}

const makeDeletionDatabase = (
  options: SyntheticAccountDatabaseOptions = {}
) => {
  const {
    review = false,
    linkedCustomerId = null,
    enrollments = [],
    activeContracts = [],
    hasRenewalContracts = false,
  } = options;
  return makeRecordingWorkspaceDatabase((sql) => {
    if (sql.includes('"customer_accounts"') && sql.includes('"review"')) {
      return review ? [[accountId]] : [];
    }
    if (sql.includes('from "auth"."user"')) {
      return [[accountEmail, null]];
    }
    if (sql.includes('from "customer_card_enrollments"')) {
      return enrollments.map((row) => rowValues(customerCardEnrollments, row));
    }
    if (sql.includes('from "customer_card_contracts"')) {
      return activeContracts.map((row) =>
        rowValues(customerCardContracts, row)
      );
    }
    if (sql.includes('from "unlimited_renewal_agreements"')) {
      return hasRenewalContracts ? [["renewal-agreement-1"]] : [];
    }
    if (sql.includes('"dotypos_customer_id"') && sql.includes("select")) {
      return linkedCustomerId ? [[linkedCustomerId]] : [];
    }
    if (sql.includes('"provisioning_id"') && sql.includes("select")) {
      return [];
    }
    return [];
  });
};

const makeEnrollmentRow = (
  state: CustomerCardEnrollmentRow["state"],
  overrides: Partial<CustomerCardEnrollmentRow> = {}
): CustomerCardEnrollmentRow => ({
  id: "enrollment-1",
  customerAccountId: accountId,
  orderId: NexiOrderIdSchema.make("dhcard000000000001"),
  providerCustomerId: getSavedCardCustomerReference(accountId),
  providerContractId: NexiContractIdSchema.make("dhcontract000001"),
  securityTokenDigest: sha256Digest,
  state,
  failureCode:
    state === "failed" || state === "cancelled" ? "enrollment.failed" : null,
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const makeActiveContractRow = (
  overrides: Partial<CustomerCardContractRow> = {}
): CustomerCardContractRow => ({
  id: "contract-1",
  customerAccountId: accountId,
  providerCustomerId: getSavedCardCustomerReference(accountId),
  providerContractId: NexiContractIdSchema.make("dhcontract000001"),
  state: "active",
  displayCircuit: "VISA",
  displaySuffix: "4242",
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const runDeletion = (
  target: CustomerAccountId,
  layer: Layer.Layer<CustomerAccountDeletionService, unknown, never>
) =>
  Effect.runPromise(
    Effect.flatMap(CustomerAccountDeletionService, (service) =>
      service.requestDeletion(target)
    ).pipe(Effect.provide(layer), Effect.exit)
  );

describe("PreviewUnavailableNexi", () => {
  test("every NexiService operation fails retryably with ExternalAPIError (never 404 or definitive rejection)", async () => {
    const orderId = NexiOrderIdSchema.make("dhcard000000000001");
    const contractId = NexiContractIdSchema.make("dhcontract000001");
    const correlationId = NexiCorrelationIdSchema.make(
      "00000000-0000-4000-8000-000000000001"
    );
    const operationId = NexiOperationIdSchema.make("op-synthetic-1");
    const customerId = getSavedCardCustomerReference(accountId);
    const amount = "100";

    const calls: readonly (readonly [
      string,
      (
        nexi: NexiService["Service"]
      ) => Effect.Effect<unknown, ExternalAPIError | NetworkError, never>,
    ])[] = [
      [
        "createHostedPaymentPage",
        (nexi) =>
          nexi.createHostedPaymentPage({
            orderId,
            correlationId,
            amount,
            currency: "CZK",
            locale: "en-US",
            resultUrl: "https://workspace.invalid/result",
            cancelUrl: "https://workspace.invalid/cancel",
            notificationUrl: "https://workspace.invalid/notify",
          }),
      ],
      [
        "createMerchantInitiatedPayment",
        (nexi) =>
          nexi.createMerchantInitiatedPayment({
            orderId,
            correlationId,
            contractId,
            amount: { amount, currency: "CZK" },
          }),
      ],
      [
        "deactivateContract",
        (nexi) => nexi.deactivateContract({ contractId, correlationId }),
      ],
      [
        "getOperation",
        (nexi) => nexi.getOperation({ operationId, correlationId }),
      ],
      ["getOrder", (nexi) => nexi.getOrder({ orderId, correlationId })],
      [
        "listCustomerContracts",
        (nexi) => nexi.listCustomerContracts({ customerId, correlationId }),
      ],
      ["listOperations", (nexi) => nexi.listOperations({ correlationId })],
      ["listOrders", (nexi) => nexi.listOrders({ correlationId })],
      [
        "verifyPaymentOutcome",
        (nexi) =>
          nexi.verifyPaymentOutcome({
            securityToken: null,
            orderId,
            correlationId,
            amount,
            currency: "CZK",
          }),
      ],
    ];

    for (const [name, invoke] of calls) {
      const error = await Effect.runPromise(
        Effect.flatMap(NexiService, invoke).pipe(
          Effect.provide(PreviewUnavailableNexi),
          Effect.flip
        )
      );
      expect(error, name).toBeInstanceOf(ExternalAPIError);
      expect(error, name).toMatchObject({
        _tag: "ExternalAPIError",
        service: "Nexi",
        operation: name,
        reason: "preview_payment_provider_unavailable",
      });
      if (error instanceof ExternalAPIError) {
        expect(error.statusCode, name).toBeUndefined();
      }
      expect(isNexiRequestRejection(error), name).toBe(false);
    }
  });
});

describe("container account deletion preview isolation", () => {
  test("refuses every invalid, worker, partial, forged, or unconfigured marked installation before constructing providers or touching the database", async () => {
    await checkRefusedInvoiceHosts(
      {
        CHECKOUT_PAY_STATE_KEYS: sealedKey,
        ...syntheticCloudinarySettings,
        ...syntheticDotyposSettings,
        ...withNexiCredentials({}),
      },
      async ({ label, host }) => {
        const database = await makeDeletionDatabase();
        const lock = makeRecordingAdvisoryLock();
        const exit = await runDeletion(
          accountId,
          containerAccountDeletion.pipe(
            Layer.provide(Layer.mergeAll(database.layer, lock.layer, host))
          )
        );
        expect(exit._tag, label).toBe("Failure");
        expect(database.statements, label).toEqual([]);
        expect(lock.entered, label).toEqual([]);
      }
    );
  });

  test("makeContainerAccountDeletion also rejects marked-but-refused installations before building supplied providers", async () => {
    await checkRefusedInvoiceHosts(
      {
        CHECKOUT_PAY_STATE_KEYS: sealedKey,
        ...syntheticCloudinarySettings,
        ...syntheticDotyposSettings,
        ...withNexiCredentials({}),
      },
      async ({ label, host }) => {
        let providerBuilds = 0;
        const database = await makeDeletionDatabase();
        const lock = makeRecordingAdvisoryLock();
        const syntheticProviders = Layer.mergeAll(
          Layer.effect(
            CloudinaryService,
            Effect.sync(() => {
              providerBuilds += 1;
              return makeRecordingCloudinary();
            }).pipe(
              Effect.flatMap(() =>
                Effect.die(new Error("cloudinary must not build"))
              )
            )
          ),
          Layer.mock(DotyposService)({}),
          PreviewUnavailableNexi
        );
        const exit = await runDeletion(
          accountId,
          makeContainerAccountDeletion(() => syntheticProviders).pipe(
            Layer.provide(Layer.mergeAll(database.layer, lock.layer, host))
          )
        );
        expect(exit._tag, label).toBe("Failure");
        expect(providerBuilds, label).toBe(0);
        expect(database.statements, label).toEqual([]);
        expect(lock.entered, label).toEqual([]);
      }
    );
  });

  test("installed mock API completes a zero-card deletion through real repositories, lock, preview Dotypos, media, invitees, and tombstone without reading Nexi config", async () => {
    const linkedCustomerId = DotyposCustomerIdSchema.make("60991");
    const seededCustomer = DotyposCustomerSchema.make({
      id: linkedCustomerId,
      _cloudId: DotyposCloudIdSchema.make("synthetic-cloud"),
      email: accountEmail,
      firstName: "Ada",
      lastName: "Lovelace",
      points: "0",
      flags: "0",
      deleted: false,
      display: true,
    });
    const inMemoryDotypos = makeInMemoryDotypos({
      customers: [seededCustomer],
    });
    let dotyposBuilds = 0;
    const previewDotyposLayer = Layer.effect(
      DotyposService,
      Effect.sync(() => {
        dotyposBuilds += 1;
        return inMemoryDotypos.service;
      })
    );
    const database = await makeDeletionDatabase({
      linkedCustomerId,
    });
    const lock = makeRecordingAdvisoryLock();
    const cloudinary = makeRecordingCloudinary();
    const observed = observingConfig(withNexiCredentials(validSettings));
    const providers = previewExternalProviders({
      binding: bindingFor(validRuntime),
      role: "api",
      checkoutPayment: "mock",
      dotypos: previewDotyposLayer,
      cloudinary: cloudinary.layer,
    });

    const exit = await withAmbientEnv(
      withNexiCredentials({
        ...validSettings,
        ...syntheticDotyposSettings,
      }),
      () =>
        runDeletion(
          accountId,
          containerAccountDeletion.pipe(
            Layer.provide(
              Layer.mergeAll(
                database.layer,
                lock.layer,
                providers,
                observed.layer
              )
            )
          )
        )
    );

    expect(exit._tag).toBe("Success");
    expect(
      [...observed.observedConfigKeys].filter((key) => key.startsWith("NEXI_"))
    ).toEqual([]);
    expect(
      [...observed.observedConfigKeys].filter((key) =>
        key.startsWith("DOTYPOS_")
      )
    ).toEqual([]);
    expect(dotyposBuilds).toBe(1);
    expect(lock.entered).toEqual([["customer-account", accountId]]);

    // Real SavedCardContractRepository checked enrollments, active contracts, and renewals.
    expect(
      database.statements.some((s) =>
        s.sql.includes('from "customer_card_enrollments"')
      )
    ).toBe(true);
    expect(
      database.statements.some((s) =>
        s.sql.includes('from "customer_card_contracts"')
      )
    ).toBe(true);
    expect(
      database.statements.some((s) =>
        s.sql.includes('from "unlimited_renewal_agreements"')
      )
    ).toBe(true);

    // Durable deletion marker, Dotypos expiration, avatar destroy, invitee erasure, and tombstone all ran.
    expect(
      database.statements.some((s) => s.sql.includes('update "auth"."user"'))
    ).toBe(true);
    const expired = await Effect.runPromise(
      inMemoryDotypos.service.getCustomer(linkedCustomerId)
    );
    expect(Option.isSome(expired)).toBe(true);
    if (Option.isSome(expired)) {
      expect(expired.value.expireDate).toBeDefined();
    }
    expect(cloudinary.destroyed).toEqual([
      CloudinaryPublicIdSchema.make(
        `avatars/preview/${validRuntime.input.expected.commitSha}/${accountId}`
      ),
    ]);
    expect(cloudinary.deletedPrefixes).toEqual([
      `avatars/preview/${validRuntime.input.expected.commitSha}-staging/${accountId}/`,
    ]);
    expect(
      database.statements.some((s) =>
        s.sql.includes('delete from "reservation_invitees"')
      )
    ).toBe(true);
    expect(
      database.statements.some((s) =>
        s.sql.includes('insert into "customer_accounts"')
      )
    ).toBe(true);
  });

  test.each([
    {
      label: "pending card enrollment",
      options: { enrollments: [makeEnrollmentRow("pending")] },
      blocksBeforeDeletionMarker: true,
    },
    {
      label: "active saved-card contract",
      options: { activeContracts: [makeActiveContractRow()] },
      blocksBeforeDeletionMarker: true,
    },
    {
      label: "confirmed historical card enrollment",
      options: { enrollments: [makeEnrollmentRow("confirmed")] },
      blocksBeforeDeletionMarker: false,
    },
    {
      label: "failed historical card enrollment",
      options: { enrollments: [makeEnrollmentRow("failed")] },
      blocksBeforeDeletionMarker: false,
    },
    {
      label: "unlimited renewal contract",
      options: { hasRenewalContracts: true },
      blocksBeforeDeletionMarker: false,
    },
  ])(
    "installed mock API fails retryably without reading Nexi config or tombstoning on $label",
    async ({ options, blocksBeforeDeletionMarker }) => {
      const harness = makePreviewHarness("deletion-card-state");
      const database = await makeDeletionDatabase(options);
      const lock = makeRecordingAdvisoryLock();
      const observed = observingConfig(withNexiCredentials(validSettings));

      const providers = previewExternalProviders({
        binding: bindingFor(validRuntime),
        role: "api",
        checkoutPayment: "mock",
        dotypos: harness.dotypos,
        cloudinary: makeRecordingCloudinary().layer,
      });

      const exit = await withAmbientEnv(
        withNexiCredentials({
          ...validSettings,
          ...syntheticDotyposSettings,
        }),
        () =>
          runDeletion(
            accountId,
            containerAccountDeletion.pipe(
              Layer.provide(
                Layer.mergeAll(
                  database.layer,
                  lock.layer,
                  providers,
                  observed.layer
                )
              )
            )
          )
      );

      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        const failure = Cause.findError(exit.cause);
        expect(Result.isSuccess(failure)).toBe(true);
        if (Result.isSuccess(failure)) {
          expect(failure.success).toMatchObject({
            _tag: "SavedCardError",
            code: "unavailable",
          });
        }
      }
      expect(
        [...observed.observedConfigKeys].filter((key) =>
          key.startsWith("NEXI_")
        )
      ).toEqual([]);
      // Never simulates settled enrollments/contracts or writes a tombstone.
      expect(
        database.statements.some((s) =>
          s.sql.includes('update "customer_card_enrollments"')
        )
      ).toBe(false);
      expect(
        database.statements.some((s) =>
          s.sql.includes('update "customer_card_contracts"')
        )
      ).toBe(false);
      expect(
        database.statements.some((s) =>
          s.sql.includes('delete from "reservation_invitees"')
        )
      ).toBe(false);
      expect(
        database.statements.some((s) =>
          s.sql.includes('insert into "customer_accounts"')
        )
      ).toBe(false);
      if (blocksBeforeDeletionMarker) {
        expect(
          database.statements.some((s) =>
            s.sql.includes('update "auth"."user"')
          )
        ).toBe(false);
      }
    }
  );

  test("installed mock API preserves review account deletion refusal before taking the account lock", async () => {
    const harness = makePreviewHarness("deletion-review-account");
    const database = await makeDeletionDatabase({ review: true });
    const lock = makeRecordingAdvisoryLock();
    const observed = observingConfig(withNexiCredentials(validSettings));
    const providers = previewExternalProviders({
      binding: bindingFor(validRuntime),
      role: "api",
      checkoutPayment: "mock",
      dotypos: harness.dotypos,
      cloudinary: makeRecordingCloudinary().layer,
    });

    const exit = await runDeletion(
      accountId,
      containerAccountDeletion.pipe(
        Layer.provide(
          Layer.mergeAll(database.layer, lock.layer, providers, observed.layer)
        )
      )
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const failure = Cause.findError(exit.cause);
      expect(Result.isSuccess(failure)).toBe(true);
      if (Result.isSuccess(failure)) {
        expect(failure.success).toMatchObject({
          _tag: "ReviewAccountDeletionRefusedError",
        });
      }
    }
    expect(lock.entered).toEqual([]);
    expect(
      [...observed.observedConfigKeys].filter((key) => key.startsWith("NEXI_"))
    ).toEqual([]);
  });

  test("installed mock API fails on missing media configuration without ambient fallback", async () => {
    const harness = makePreviewHarness("deletion-missing-media");
    const database = await makeDeletionDatabase();
    const lock = makeRecordingAdvisoryLock();
    const settingsWithoutMedia: Settings = {
      ...runtimeSettingsFor(validRuntime),
      CHECKOUT_PAY_STATE_KEYS: sealedKey,
    };
    const providers = previewExternalProviders({
      binding: bindingFor(validRuntime),
      role: "api",
      checkoutPayment: "mock",
      dotypos: harness.dotypos,
    });

    const exit = await withAmbientEnv(
      withNexiCredentials({
        ...validSettings,
        ...syntheticDotyposSettings,
      }),
      () =>
        runDeletion(
          accountId,
          containerAccountDeletion.pipe(
            Layer.provide(
              Layer.mergeAll(
                database.layer,
                lock.layer,
                providers,
                configured(settingsWithoutMedia)
              )
            )
          )
        )
    );

    expect(exit._tag).toBe("Failure");
    expect(database.statements).toEqual([]);
    expect(lock.entered).toEqual([]);
  });

  test("ordinary host still requires real Nexi, Cloudinary, and Dotypos configuration", async () => {
    const baseOrdinary: Settings = {
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
      WORKSPACE_PREVIEW_COMMIT_SHA: "a".repeat(40),
      CHECKOUT_PAY_STATE_KEYS: sealedKey,
      ...syntheticCloudinarySettings,
      ...syntheticDotyposSettings,
      ...withNexiCredentials({}),
    };
    // Check missing Dotypos before any valid ordinary Dotypos config populates shareAcrossRequests.
    const missingProviderCases: readonly {
      readonly label: string;
      readonly omit: readonly string[];
    }[] = [
      {
        label: "missing Dotypos",
        omit: ["DOTYPOS_API_URL", "DOTYPOS_CLIENT_ID", "DOTYPOS_CLIENT_SECRET"],
      },
      { label: "missing Nexi", omit: ["NEXI_API_ORIGIN", "NEXI_API_KEY"] },
      {
        label: "missing Cloudinary",
        omit: [
          "NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME",
          "CLOUDINARY_API_KEY",
          "CLOUDINARY_API_SECRET",
        ],
      },
    ];

    for (const { label, omit } of missingProviderCases) {
      const settings = Object.fromEntries(
        Object.entries(baseOrdinary).filter(([key]) => !omit.includes(key))
      );
      const database = await makeDeletionDatabase();
      const lock = makeRecordingAdvisoryLock();

      const exit = await runDeletion(
        accountId,
        containerAccountDeletion.pipe(
          Layer.provide(
            Layer.mergeAll(database.layer, lock.layer, configured(settings))
          )
        )
      );

      expect(exit._tag, label).toBe("Failure");
      expect(database.statements, label).toEqual([]);
      expect(lock.entered, label).toEqual([]);
    }
  });
});
