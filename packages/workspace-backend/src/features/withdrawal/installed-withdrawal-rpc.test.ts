import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import {
  CustomerAccountAccessError,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { withdrawalIdSchema } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import type { WithdrawalQuote } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-read-model";
import { currencyCZK } from "@deskohub/workspace-domain/shared/money/currencies";
import {
  Caller,
  layerCallerContextClient,
  RequireCustomer,
  WithdrawalRpcs,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import {
  type Duration,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Predicate,
  References,
  Schema,
} from "effect";
import { RpcTest } from "effect/rpc";
import { TestClock } from "effect/testing";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import {
  makeRecordingWorkspaceDatabase,
  rowValues,
} from "../../db/recording-database.test-utils";
import {
  type ContractWithdrawalRow,
  contractWithdrawals,
} from "../../db/schema";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "../../shared/backend/queue/preview-task-publication";
import { CacheInvalidation } from "../../shared/cache-invalidation";
import { configurationSourceError } from "../../shared/env/inherited-configuration";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import {
  forbidCheckoutNetwork,
  refusedCheckoutProviders,
} from "../checkout/checkout-payment-host.test-utils";
import { onlyReleased } from "../feature-flags/backend/fixed-release-switches.test-utils";
import {
  StandaloneFeatureFlagSourcesLayer,
  standaloneFeatureFlagSources,
} from "../feature-flags/backend/standalone-feature-flag-sources";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { contractWithdrawalFixture } from "./backend/contract-withdrawal.test-utils";
import { WithdrawalService } from "./backend/withdrawal.service";
import {
  WithdrawalNameRequiredError,
  WithdrawalRecording,
  WithdrawalRefundChangedError,
  WithdrawalRefusedError,
  WithdrawalUnavailableError,
} from "./backend/withdrawal-recording";
import { ContainerWithdrawalService } from "./container-withdrawal-service";
import {
  makeWithdrawalRpcHandlers,
  WithdrawalRpcHandlers,
} from "./withdrawal-rpc-handlers";

forbidCheckoutNetwork();

const accountId = Schema.decodeSync(customerAccountIdSchema)(
  "synthetic-account"
);
const receiptEmail = testEmailAddress("installed-withdrawal-rpc");
const reservationContract = {
  kind: "reservation",
  id: "synthetic-reservation-1",
} as const;
const entryPackContract = {
  kind: "entry-pack",
  id: "72823c14-d2de-4a19-94ec-8b70ad590242",
} as const;
const unlimitedPassContract = {
  kind: "unlimited-pass",
  id: "2d7f63f6-a7f8-4f41-91f7-54d2b4531b53",
} as const;

const allContracts = [
  reservationContract,
  entryPackContract,
  unlimitedPassContract,
] as const;

const quoteFor = (contract: {
  readonly kind: "reservation" | "entry-pack" | "unlimited-pass";
  readonly id: string;
}): WithdrawalQuote => ({
  contractId: contract.id,
  contractLabel: `Synthetic ${contract.kind}`,
  customerName: "Synthetic Customer",
  receiptEmail,
  paidAmount: currencyCZK(120_000),
  refundAmount: currencyCZK(120_000),
  refundBasis: { kind: "full" },
  refundTermsKey: "terms",
  periodEndsAt: Temporal.Instant.from("2026-06-15T08:00:00Z"),
});

const submittedAt = Temporal.Instant.from("2026-06-02T08:00:00Z");
const withdrawalId = withdrawalIdSchema.make(
  "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11"
);

const makeWithdrawalClient = () => RpcTest.makeClient(WithdrawalRpcs);

const installedPreviewHost = (
  prNumber: number,
  extraSettings: Settings = {},
  options: { readonly omitDotypos?: boolean } = {}
) => {
  const runtime = runtimeFor(prNumber, "api");
  const harness = makePreviewHarness(`pr-${prNumber}`);
  return {
    runtime,
    harness,
    layer: Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        checkoutPayment: "mock",
        ...(!options.omitDotypos && { dotypos: harness.dotypos }),
      }),
      configured({
        ...runtimeSettingsFor(runtime),
        ...extraSettings,
      })
    ),
  };
};

type SettledInput = Parameters<
  WithdrawalService["Service"]["settleRecorded"]
>[0];

const unused = () => Effect.die("unused");

const runWithHandlers = <A, E>(options: {
  readonly host: Layer.Layer<never>;
  readonly quote?: WithdrawalRecording["Service"]["quote"];
  readonly record?: WithdrawalRecording["Service"]["record"];
  readonly settleRecorded?: WithdrawalService["Service"]["settleRecorded"];
  readonly settlementLayer?: Layer.Layer<WithdrawalService, unknown>;
  readonly outerFlags?: Layer.Layer<never>;
  readonly call: (
    client: Effect.Success<ReturnType<typeof makeWithdrawalClient>>
  ) => Effect.Effect<A, E>;
}) => {
  const logs: Array<{ readonly level: string; readonly text: string }> = [];
  const captureLogs = Logger.layer([
    Logger.make(({ logLevel, message, fiber }) => {
      logs.push({
        level: String(logLevel),
        text: JSON.stringify({
          message,
          annotations: fiber.getRef(References.CurrentLogAnnotations),
        }),
      });
    }),
  ]);
  let settlementBuilds = 0;
  const settledCalls: SettledInput[] = [];
  const settlement =
    options.settlementLayer ??
    Layer.effect(
      WithdrawalService,
      Effect.sync(() => {
        settlementBuilds += 1;
        return {
          quote: unused,
          withdraw: unused,
          settleRecorded: (input) =>
            Effect.suspend(() => {
              settledCalls.push(input);
              return options.settleRecorded
                ? options.settleRecorded(input)
                : Effect.void;
            }),
          settleNow: unused,
          settleDue: unused,
        };
      })
    );
  const handlers = makeWithdrawalRpcHandlers(
    Layer.succeed(WithdrawalRecording, {
      quote:
        options.quote ?? ((input) => Effect.succeed(quoteFor(input.contract))),
      record:
        options.record ??
        ((input) =>
          Effect.succeed({
            withdrawal: contractWithdrawalFixture({
              id: withdrawalId,
              contract: input.contract,
              accountId: input.accountId,
              submittedAt,
              settlementClaimedAt: submittedAt,
              refundAmount: currencyCZK(120_000),
            }),
            recorded: true,
            receiptEmail,
          })),
    }),
    settlement
  );
  const customer = Layer.succeed(RequireCustomer, (effect) =>
    Effect.provideService(effect, CurrentCustomerSession, {
      accountId,
      email: receiptEmail,
      locale: null,
    })
  );
  return Effect.runPromise(
    makeWithdrawalClient().pipe(
      Effect.flatMap(options.call),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          handlers,
          customer,
          CallerContextLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          }),
          captureLogs,
          options.outerFlags ?? Layer.empty
        ).pipe(Layer.provideMerge(options.host))
      ),
      Effect.exit,
      Effect.map((exit) => ({
        exit,
        logs,
        settlementBuilds,
        settledCalls,
      }))
    )
  );
};

describe("withdrawal RPC hosts", () => {
  test("fails closed for every refused/unverified installed host shape before recording or settlement", async () => {
    const forgedUndefinedProviders: Layer.Layer<PreviewExternalProviders> =
      Reflect.apply(Layer.succeed, undefined, [
        PreviewExternalProviders,
        undefined,
      ]);
    const forgedPublication: Layer.Layer<PreviewTaskPublication> =
      Reflect.apply(Layer.succeed, undefined, [PreviewTaskPublication, {}]);
    const validRuntime = runtimeFor(1878, "api");

    const cases: readonly {
      readonly label: string;
      readonly host: Layer.Layer<never>;
    }[] = [
      ...refusedCheckoutProviders().map((entry, index) => ({
        label: `refusedCheckoutProviders[${index}]`,
        host: Layer.merge(entry.providers, configured(entry.settings)),
      })),
      {
        label: "forged undefined PreviewExternalProviders",
        host: Layer.merge(
          forgedUndefinedProviders,
          configured(runtimeSettingsFor(validRuntime))
        ),
      },
      {
        label: "valid PreviewExternalProviders with absent ConfigProvider",
        host: previewExternalProviders({
          binding: bindingFor(validRuntime),
          role: "api",
          checkoutPayment: "mock",
        }),
      },
      {
        label:
          "PreviewTaskPublication(undefined) without PreviewExternalProviders",
        host: Layer.merge(
          previewTaskPublication(undefined),
          configured(runtimeSettingsFor(validRuntime))
        ),
      },
      {
        label: "forged PreviewTaskPublication without PreviewExternalProviders",
        host: Layer.merge(
          forgedPublication,
          configured(runtimeSettingsFor(validRuntime))
        ),
      },
    ];

    for (const { label, host } of cases) {
      let called = 0;
      const quoteRun = await runWithHandlers({
        host,
        quote: () =>
          Effect.sync(() => {
            called += 1;
            return quoteFor(reservationContract);
          }),
        call: (client) =>
          client["Withdrawals.quote"]({ contract: reservationContract }),
      });
      expect(quoteRun.exit._tag, `quote: ${label}`).toBe("Failure");
      expect(JSON.stringify(quoteRun.exit), `quote: ${label}`).toContain(
        "WithdrawalUnavailable"
      );
      expect(called, `quote must not call recording: ${label}`).toBe(0);
      expect(quoteRun.settlementBuilds, `quote settlement: ${label}`).toBe(0);
      expect(
        quoteRun.logs.some((entry) => entry.level.includes("Error")),
        `quote must log error: ${label}`
      ).toBe(true);

      const recordRun = await runWithHandlers({
        host,
        record: () =>
          Effect.sync(() => {
            called += 1;
            return {
              withdrawal: contractWithdrawalFixture({
                id: withdrawalId,
                submittedAt,
              }),
              recorded: true,
              receiptEmail,
            };
          }),
        call: (client) =>
          client["Withdrawals.record"]({
            contract: reservationContract,
            refundTermsKey: "terms",
          }),
      });
      expect(recordRun.exit._tag, `record: ${label}`).toBe("Failure");
      expect(JSON.stringify(recordRun.exit), `record: ${label}`).toContain(
        "WithdrawalUnavailable"
      );
      expect(called, `record must not call recording: ${label}`).toBe(0);
      expect(recordRun.settlementBuilds, `record settlement: ${label}`).toBe(0);
    }
  });

  test("enforces online_withdrawal and cowork_passes gates on verified installed previews without error logs or network", async () => {
    const postHogCredentials: Settings = {
      POSTHOG_API_KEY: "phx_synthetic",
      POSTHOG_API_HOST: "https://eu.posthog.invalid",
      POSTHOG_PROJECT_ID: "99999",
      NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: "phc_synthetic",
    };
    const noOverrides = installedPreviewHost(1878, postHogCredentials);
    const malformedOverrides = installedPreviewHost(1882, {
      ...postHogCredentials,
      POSTHOG_FEATURE_FLAG_OVERRIDES: "{not-json",
    });
    const withdrawalOnly = installedPreviewHost(1879, {
      ...postHogCredentials,
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
        online_withdrawal: true,
      }),
    });
    const passesOnly = installedPreviewHost(1880, {
      ...postHogCredentials,
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
        online_withdrawal: false,
        cowork_passes: true,
      }),
    });
    const bothOpen = installedPreviewHost(1881, {
      ...postHogCredentials,
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
        online_withdrawal: true,
        cowork_passes: true,
      }),
    });

    // Even if outer flags say everything is open, installed preview uses host StandaloneFeatureFlagSourcesLayer.
    for (const host of [noOverrides.layer, malformedOverrides.layer]) {
      for (const contract of allContracts) {
        let called = 0;
        const quoteRun = await runWithHandlers({
          host,
          outerFlags: onlyReleased("online_withdrawal", "cowork_passes"),
          quote: () =>
            Effect.sync(() => {
              called += 1;
              return quoteFor(contract);
            }),
          call: (client) => client["Withdrawals.quote"]({ contract }),
        });
        expect(quoteRun.exit._tag).toBe("Failure");
        expect(JSON.stringify(quoteRun.exit)).toContain(
          "WithdrawalUnavailable"
        );
        expect(called).toBe(0);
        expect(
          quoteRun.logs.some((entry) => entry.level.includes("Error"))
        ).toBe(false);
      }
    }

    // online_withdrawal=false, cowork_passes=true closes all contracts.
    for (const contract of allContracts) {
      let called = 0;
      const run = await runWithHandlers({
        host: passesOnly.layer,
        record: () =>
          Effect.sync(() => {
            called += 1;
            return {
              withdrawal: contractWithdrawalFixture({ contract, submittedAt }),
              recorded: true,
              receiptEmail,
            };
          }),
        call: (client) =>
          client["Withdrawals.record"]({ contract, refundTermsKey: "terms" }),
      });
      expect(run.exit._tag).toBe("Failure");
      expect(JSON.stringify(run.exit)).toContain("WithdrawalUnavailable");
      expect(called).toBe(0);
      expect(run.settlementBuilds).toBe(0);
      expect(run.logs.some((entry) => entry.level.includes("Error"))).toBe(
        false
      );
    }

    // online_withdrawal=true, cowork_passes omitted: reservation opens, pass contracts close.
    const reservationQuoted = await runWithHandlers({
      host: withdrawalOnly.layer,
      call: (client) =>
        client["Withdrawals.quote"]({ contract: reservationContract }),
    });
    expect(reservationQuoted.exit._tag).toBe("Success");

    const reservationRecorded = await runWithHandlers({
      host: withdrawalOnly.layer,
      call: (client) =>
        client["Withdrawals.record"]({
          contract: reservationContract,
          refundTermsKey: "terms",
        }),
    });
    expect(reservationRecorded.exit._tag).toBe("Success");
    expect(reservationRecorded.settledCalls).toEqual([
      {
        contract: reservationContract,
        receiptEmail,
        submittedAt,
      },
    ]);

    for (const passContract of [entryPackContract, unlimitedPassContract]) {
      let called = 0;
      const quoteRun = await runWithHandlers({
        host: withdrawalOnly.layer,
        quote: () =>
          Effect.sync(() => {
            called += 1;
            return quoteFor(passContract);
          }),
        call: (client) =>
          client["Withdrawals.quote"]({ contract: passContract }),
      });
      expect(quoteRun.exit._tag).toBe("Failure");
      expect(JSON.stringify(quoteRun.exit)).toContain("WithdrawalUnavailable");
      expect(called).toBe(0);

      const recordRun = await runWithHandlers({
        host: withdrawalOnly.layer,
        record: () =>
          Effect.sync(() => {
            called += 1;
            return {
              withdrawal: contractWithdrawalFixture({
                contract: passContract,
                submittedAt,
              }),
              recorded: true,
              receiptEmail,
            };
          }),
        call: (client) =>
          client["Withdrawals.record"]({
            contract: passContract,
            refundTermsKey: "terms",
          }),
      });
      expect(recordRun.exit._tag).toBe("Failure");
      expect(JSON.stringify(recordRun.exit)).toContain("WithdrawalUnavailable");
      expect(called).toBe(0);
      expect(recordRun.settlementBuilds).toBe(0);
    }

    // Both gates open: all contract kinds quote and record+settle cleanly.
    for (const contract of allContracts) {
      const quoteRun = await runWithHandlers({
        host: bothOpen.layer,
        call: (client) => client["Withdrawals.quote"]({ contract }),
      });
      expect(quoteRun.exit._tag).toBe("Success");

      const recordRun = await runWithHandlers({
        host: bothOpen.layer,
        call: (client) =>
          client["Withdrawals.record"]({ contract, refundTermsKey: "terms" }),
      });
      expect(recordRun.exit._tag).toBe("Success");
      expect(recordRun.settledCalls).toEqual([
        { contract, receiptEmail, submittedAt },
      ]);
    }
  });

  test("isolates conflicting gate overrides across concurrent installed preview hosts", async () => {
    // Warm the ordinary process singleton first to ensure installed hosts do not share it.
    await standaloneFeatureFlagSources.globalValue("online_withdrawal");

    const hostReservationOnly = installedPreviewHost(1891, {
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
        online_withdrawal: true,
        cowork_passes: false,
      }),
    });
    const hostClosed = installedPreviewHost(1892, {
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
        online_withdrawal: false,
        cowork_passes: true,
      }),
    });
    const hostAllOpen = installedPreviewHost(1893, {
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
        online_withdrawal: true,
        cowork_passes: true,
      }),
    });

    const [resA, passA, resB, passC] = await Promise.all([
      runWithHandlers({
        host: hostReservationOnly.layer,
        call: (client) =>
          client["Withdrawals.quote"]({ contract: reservationContract }),
      }),
      runWithHandlers({
        host: hostReservationOnly.layer,
        call: (client) =>
          client["Withdrawals.quote"]({ contract: entryPackContract }),
      }),
      runWithHandlers({
        host: hostClosed.layer,
        call: (client) =>
          client["Withdrawals.quote"]({ contract: reservationContract }),
      }),
      runWithHandlers({
        host: hostAllOpen.layer,
        call: (client) =>
          client["Withdrawals.quote"]({ contract: unlimitedPassContract }),
      }),
    ]);

    expect(resA.exit._tag).toBe("Success");
    expect(passA.exit._tag).toBe("Failure");
    expect(resB.exit._tag).toBe("Failure");
    expect(passC.exit._tag).toBe("Success");
  });

  test("settles newly recorded withdrawals on verified installed previews and skips replay or non-withdrawn outcomes", async () => {
    const host = installedPreviewHost(1884, {
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
        online_withdrawal: true,
        cowork_passes: true,
      }),
    });

    // Newly recorded: settles once with exact receipt/claim and collects settlement cache invalidations.
    const recordedRun = await runWithHandlers({
      host: host.layer,
      settleRecorded: () =>
        Effect.gen(function* () {
          const cache = yield* Effect.serviceOption(CacheInvalidation);
          yield* Option.getOrThrow(cache).invalidate([
            workspaceCacheTag(workspaceCacheTags.reservations),
            workspaceCacheTag(workspaceCacheTags.reservationRecords),
          ]);
        }),
      call: (client) =>
        client["Withdrawals.record"]({
          contract: reservationContract,
          refundTermsKey: "terms",
        }),
    });
    expect(recordedRun.exit).toMatchObject({
      _tag: "Success",
      value: {
        result: {
          status: "withdrawn",
          recorded: true,
          receipt: {
            withdrawalId,
            submittedAt: "2026-06-02T08:00:00Z",
            refundAmount: currencyCZK(120_000),
            receiptEmail,
          },
        },
        invalidated: [
          workspaceCacheTags.reservations,
          workspaceCacheTags.reservationRecords,
        ],
      },
    });
    expect(recordedRun.settlementBuilds).toBe(1);
    expect(recordedRun.settledCalls).toEqual([
      {
        contract: reservationContract,
        receiptEmail,
        submittedAt,
      },
    ]);

    // Replay (recorded: false): never builds or starts settlement, keeps recorded: false wire meaning.
    const replayRun = await runWithHandlers({
      host: host.layer,
      record: (input) =>
        Effect.succeed({
          withdrawal: contractWithdrawalFixture({
            id: withdrawalId,
            contract: input.contract,
            accountId: input.accountId,
            submittedAt,
            refundAmount: currencyCZK(120_000),
          }),
          recorded: false,
          receiptEmail,
        }),
      call: (client) =>
        client["Withdrawals.record"]({
          contract: reservationContract,
          refundTermsKey: "terms",
        }),
    });
    expect(replayRun.exit).toMatchObject({
      _tag: "Success",
      value: {
        result: {
          status: "withdrawn",
          recorded: false,
          receipt: {
            withdrawalId,
            submittedAt: "2026-06-02T08:00:00Z",
            refundAmount: currencyCZK(120_000),
            receiptEmail,
          },
        },
        invalidated: [],
      },
    });
    expect(replayRun.settlementBuilds).toBe(0);
    expect(replayRun.settledCalls).toEqual([]);

    // Non-withdrawn outcomes and recording errors never start settlement.
    const nonWithdrawnErrors = [
      new WithdrawalRefusedError({ reason: "already_withdrawn" }),
      new WithdrawalNameRequiredError(),
      new WithdrawalRefundChangedError({
        quote: quoteFor(entryPackContract),
      }),
      new CustomerAccountAccessError({ reason: "unverified-email" }),
      new WithdrawalUnavailableError({ message: "ledger", cause: null }),
    ] as const;

    for (const error of nonWithdrawnErrors) {
      const run = await runWithHandlers({
        host: host.layer,
        record: () => Effect.fail(error),
        call: (client) =>
          client["Withdrawals.record"]({
            contract: entryPackContract,
            refundTermsKey: "terms",
          }),
      });
      expect(run.settlementBuilds).toBe(0);
      expect(run.settledCalls).toEqual([]);
    }
  });

  test("preserves committed receipts on recoverable settlement failures and defects without logging PII", async () => {
    const hosts = [
      installedPreviewHost(1885, {
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          online_withdrawal: true,
        }),
      }).layer,
      configured({ WORKSPACE_DEPLOYMENT_STAGE: "production" }),
    ];

    const failureCases: readonly {
      readonly label: string;
      readonly expectedTag: string;
      readonly settleRecorded?: WithdrawalService["Service"]["settleRecorded"];
      readonly settlementLayer?: Layer.Layer<WithdrawalService, unknown>;
    }[] = [
      {
        label: "WithdrawalUnavailableError during settleRecorded",
        expectedTag: "WithdrawalUnavailableError",
        settleRecorded: () =>
          Effect.fail(
            new WithdrawalUnavailableError({
              message: `ledger unavailable for ${receiptEmail}`,
              cause: null,
            })
          ),
      },
      {
        label: "ConfigError while building settlement layer",
        expectedTag: "ConfigError",
        settlementLayer: Layer.unwrap(
          Effect.fail(
            configurationSourceError(`missing config for ${receiptEmail}`)
          )
        ),
      },
      {
        label: "recoverable defect during settleRecorded",
        expectedTag: "defect",
        settleRecorded: () =>
          Effect.die(new Error(`unexpected crash for ${receiptEmail}`)),
      },
    ];

    const runs = hosts.flatMap((host) =>
      failureCases.map((testCase) => ({ host, testCase }))
    );
    for (const { host, testCase } of runs) {
      const run = await runWithHandlers({
        host,
        ...(testCase.settleRecorded && {
          settleRecorded: testCase.settleRecorded,
        }),
        ...(testCase.settlementLayer && {
          settlementLayer: testCase.settlementLayer,
        }),
        call: (client) =>
          client["Withdrawals.record"]({
            contract: reservationContract,
            refundTermsKey: "terms",
          }),
      });
      expect(run.exit, testCase.label).toMatchObject({
        _tag: "Success",
        value: {
          result: {
            status: "withdrawn",
            recorded: true,
            receipt: {
              withdrawalId,
              submittedAt: "2026-06-02T08:00:00Z",
              refundAmount: currencyCZK(120_000),
              receiptEmail,
            },
          },
          invalidated: [],
        },
      });
      const warnings = run.logs.filter((entry) => entry.level.includes("Warn"));
      expect(warnings.length, testCase.label).toBeGreaterThanOrEqual(1);
      expect(warnings[0]?.text, testCase.label).toContain(testCase.expectedTag);
      expect(run.logs.map((entry) => entry.text).join("\n")).not.toContain(
        receiptEmail
      );
    }
  });

  test.each(["preview", "production"])(
    "an ordinary %s host settles what it records and enforces no preview gates",
    async (stage) => {
      const ordinaryHost = configured({
        WORKSPACE_DEPLOYMENT_STAGE: stage,
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          online_withdrawal: false,
          cowork_passes: false,
        }),
      });

      for (const contract of allContracts) {
        const quoteRun = await runWithHandlers({
          host: ordinaryHost,
          call: (client) => client["Withdrawals.quote"]({ contract }),
        });
        expect(quoteRun.exit._tag).toBe("Success");
        expect(quoteRun.settlementBuilds).toBe(0);

        const recordRun = await runWithHandlers({
          host: ordinaryHost,
          call: (client) =>
            client["Withdrawals.record"]({ contract, refundTermsKey: "terms" }),
        });
        expect(recordRun.exit).toMatchObject({
          _tag: "Success",
          value: {
            result: {
              status: "withdrawn",
              recorded: true,
              receipt: {
                withdrawalId,
                submittedAt: "2026-06-02T08:00:00Z",
                refundAmount: currencyCZK(120_000),
                receiptEmail,
              },
            },
            invalidated: [],
          },
        });
        expect(recordRun.settledCalls).toEqual([
          { contract, receiptEmail, submittedAt },
        ]);
      }

      const replay = await runWithHandlers({
        host: ordinaryHost,
        record: (input) =>
          Effect.succeed({
            withdrawal: contractWithdrawalFixture({
              id: withdrawalId,
              contract: input.contract,
              accountId: input.accountId,
              submittedAt,
            }),
            recorded: false,
            receiptEmail,
          }),
        call: (client) =>
          client["Withdrawals.record"]({ contract: reservationContract }),
      });
      expect(replay.exit._tag).toBe("Success");
      expect(replay.settlementBuilds).toBe(0);
    }
  );

  /** Records a withdrawal for `recordsFor`, then settles it without end. */
  const recordUntil = async (recordsFor: Duration.Input) => {
    let answeredBefore = false;
    const run = await runWithHandlers({
      host: Layer.mergeAll(
        configured({ WORKSPACE_DEPLOYMENT_STAGE: "production" }),
        TestClock.layer()
      ),
      record: (input) =>
        Effect.succeed({
          withdrawal: contractWithdrawalFixture({
            id: withdrawalId,
            contract: input.contract,
            accountId: input.accountId,
            submittedAt,
          }),
          recorded: true,
          receiptEmail,
        }).pipe(Effect.delay(recordsFor)),
      settleRecorded: () => Effect.never,
      call: (client) =>
        Effect.gen(function* () {
          const recording = yield* Effect.forkChild(
            client["Withdrawals.record"]({ contract: reservationContract })
          );
          yield* TestClock.adjust("19 seconds");
          answeredBefore = recording.pollUnsafe() !== undefined;
          yield* TestClock.adjust("5 seconds");
          const answer = recording.pollUnsafe();
          yield* Fiber.interrupt(recording);
          return answer?._tag ?? "no answer";
        }),
    });
    return { ...run, answeredBefore };
  };

  test.each(["0 seconds", "15 seconds"] as const)(
    "a settlement that never ends behind a recording of %s answers before the caller gives up",
    async (recordsFor) => {
      const run = await recordUntil(recordsFor);
      expect(run.exit).toMatchObject({ _tag: "Success", value: "Success" });
      expect(run.settledCalls).toHaveLength(1);
      // The website acts on the answer, so only once this run has ended.
      expect(run.answeredBefore).toBe(false);
    }
  );

  test("a recording that used up the request leaves the settlement to the schedule", async () => {
    const run = await recordUntil("21 seconds");
    expect(run.exit).toMatchObject({ _tag: "Success", value: "Success" });
    expect(run.settledCalls).toEqual([]);
  });

  test("real WithdrawalRpcHandlers fails closed when installed preview omits dotypos even with ambient DOTYPOS credentials", async () => {
    const host = installedPreviewHost(
      1886,
      {
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          online_withdrawal: true,
        }),
        DOTYPOS_API_URL: "https://dotypos.invalid",
        DOTYPOS_BRANCH_ID: "1",
        DOTYPOS_CLIENT_ID: "synthetic-client",
        DOTYPOS_CLIENT_SECRET: "synthetic-secret",
        DOTYPOS_CLOUD_ID: "1",
        DOTYPOS_EMPLOYEE_ID: "1",
        DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
      },
      { omitDotypos: true }
    );
    const database = await makeRecordingWorkspaceDatabase(() => []);
    const lock = Layer.succeed(
      WorkspaceDatabaseAdvisoryLock,
      WorkspaceDatabaseAdvisoryLock.make({
        client: database.db.$client,
        maxConnections: 2,
      })
    );
    const reviews = Layer.mock(ReviewAccounts)({
      isReviewAccount: () => Effect.succeed(false),
    });
    const session = Layer.succeed(WorkspaceSessionAuthority, {
      getSession: async () => ({
        user: {
          id: accountId,
          email: receiptEmail,
          emailVerified: true,
          name: "Synthetic Customer",
          createdAt: new Date(0),
          updatedAt: new Date(0),
          deletionRequestedAt: null,
        },
      }),
    });
    const customer = Layer.succeed(RequireCustomer, (effect) =>
      Effect.provideService(effect, CurrentCustomerSession, {
        accountId,
        email: receiptEmail,
        locale: null,
      })
    );

    const exit = await Effect.runPromiseExit(
      makeWithdrawalClient().pipe(
        Effect.flatMap((client) =>
          client["Withdrawals.quote"]({ contract: reservationContract })
        ),
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            WithdrawalRpcHandlers,
            customer,
            CallerContextLive,
            layerCallerContextClient({
              correlationId: crypto.randomUUID(),
              locale: "cs-CZ",
              clientAddress: Option.none(),
              userAgent: Option.none(),
            })
          ).pipe(
            Layer.provide(
              Layer.mergeAll(database.layer, lock, reviews, session)
            ),
            Layer.provideMerge(host.layer)
          )
        )
      )
    );

    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("WithdrawalUnavailable");
    expect(database.statements).toEqual([]);
  });

  test("real shared ContainerWithdrawalService settles a recorded withdrawal via host DB, Console email, Dotypos and accounting retry semantics without real providers", async () => {
    const host = installedPreviewHost(1887, {
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
        online_withdrawal: true,
      }),
    });
    const storedRow: ContractWithdrawalRow = {
      id: withdrawalId,
      contractKind: "reservation",
      contractId: "synthetic-reservation-missing",
      customerAccountId: accountId,
      locale: "en-US",
      contractLabel: "Open Space · Synthetic",
      statementName: null,
      submittedAt,
      periodEndsAt: submittedAt.add({ hours: 14 * 24 }),
      paidAmountValue: 120_000,
      refundAmountValue: 120_000,
      amountExponent: 2,
      currency: "CZK",
      refundUnit: null,
      refundUnstartedUnits: null,
      refundTotalUnits: null,
      receiptSentAt: null,
      operatorNotifiedAt: null,
      contractCancelledAt: null,
      settledAt: null,
      settlementClaimedAt: submittedAt,
      nextSettlementAt: submittedAt,
      receiptAttempts: 0,
      receiptFailureCode: null,
      receiptRetryAt: null,
      operatorNoticeAttempts: 0,
      operatorNoticeFailureCode: null,
      operatorNoticeRetryAt: null,
      cancellationAttempts: 0,
      cancellationFailureCode: null,
      cancellationRetryAt: null,
      createdAt: submittedAt,
      updatedAt: submittedAt,
    };
    const withdrawalTuple = rowValues(contractWithdrawals, storedRow);
    const database = await makeRecordingWorkspaceDatabase((sql, params) => {
      if (
        sql.includes('update "contract_withdrawals"') &&
        sql.includes('"contract_label"')
      ) {
        // Only a run that names the recording's instant takes its claim.
        return Temporal.Instant.from(String(params.at(-1))).equals(submittedAt)
          ? [withdrawalTuple]
          : [];
      }
      if (
        sql.includes('update "contract_withdrawals"') &&
        sql.includes("returning")
      ) {
        return [[withdrawalId]];
      }
      return [];
    });
    const lock = Layer.succeed(
      WorkspaceDatabaseAdvisoryLock,
      WorkspaceDatabaseAdvisoryLock.make({
        client: database.db.$client,
        maxConnections: 2,
      })
    );
    const reviews = Layer.mock(ReviewAccounts)({
      isReviewAccount: () => Effect.succeed(false),
    });
    const sentEmails: string[] = [];
    const seenLogs: string[] = [];
    const emailLogs = Logger.layer([
      Logger.make(({ logLevel, message, fiber }) => {
        seenLogs.push(
          `${String(logLevel)} ${JSON.stringify(message)} ${JSON.stringify(fiber.getRef(References.CurrentLogAnnotations))}`
        );
        if (!Array.isArray(message)) return;
        const [event, detail] = message;
        if (
          event === "Console Email Provider - Sending Email" &&
          Predicate.isObject(detail) &&
          Predicate.hasProperty(detail, "subject")
        ) {
          sentEmails.push(String(detail.subject));
        }
      }),
    ]);

    const installedService = ContainerWithdrawalService.pipe(
      Layer.provide(
        Layer.mergeAll(
          checkoutAccountAuthentication,
          StandaloneFeatureFlagSourcesLayer
        )
      )
    );

    // Matching claim: sends both receipt and operator notice via Console,
    // attempts reservation cancellation, records cancellation step failure
    // (because synthetic-reservation-missing is absent) and defers retry.
    await Effect.runPromise(
      Effect.flatMap(WithdrawalService, (service) =>
        service.settleRecorded({
          contract: {
            kind: "reservation",
            id: "synthetic-reservation-missing",
          },
          receiptEmail,
          submittedAt,
        })
      ).pipe(
        Effect.provide(
          installedService.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                database.layer,
                lock,
                reviews,
                emailLogs,
                host.layer
              )
            )
          )
        ),
        Effect.provideService(Caller, {
          correlationId: crypto.randomUUID(),
          locale: "en-US",
          clientAddress: Option.none(),
          userAgent: Option.none(),
          session: undefined,
        })
      )
    );

    expect(sentEmails.length, seenLogs.join("\n")).toBe(2);
    expect(host.harness.builds.dotypos).toBeGreaterThanOrEqual(1);
    expect(
      database.statements.some(
        (statement) =>
          statement.sql.includes('update "contract_withdrawals"') &&
          statement.sql.includes('"receipt_sent_at"')
      )
    ).toBe(true);
    expect(
      database.statements.some(
        (statement) =>
          statement.sql.includes('update "contract_withdrawals"') &&
          statement.sql.includes('"operator_notified_at"')
      )
    ).toBe(true);
    expect(
      database.statements.some(
        (statement) =>
          statement.sql.includes('update "contract_withdrawals"') &&
          statement.sql.includes('"next_settlement_at"')
      )
    ).toBe(true);

    // Mismatched claim instant: settleRecorded skips without sending emails.
    sentEmails.length = 0;
    await Effect.runPromise(
      Effect.flatMap(WithdrawalService, (service) =>
        service.settleRecorded({
          contract: {
            kind: "reservation",
            id: "synthetic-reservation-missing",
          },
          receiptEmail,
          submittedAt: submittedAt.add({ seconds: 1 }),
        })
      ).pipe(
        Effect.provide(
          installedService.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                database.layer,
                lock,
                reviews,
                emailLogs,
                host.layer
              )
            )
          )
        ),
        Effect.provideService(Caller, {
          correlationId: crypto.randomUUID(),
          locale: "en-US",
          clientAddress: Option.none(),
          userAgent: Option.none(),
          session: undefined,
        })
      )
    );

    expect(sentEmails).toEqual([]);
  });

  test("rejects unauthenticated, unverified, deletion-pending and review sessions before installed recording or settlement", async () => {
    const host = installedPreviewHost(1889, {
      POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
        online_withdrawal: true,
        cowork_passes: true,
      }),
    });

    const authCases = [
      {
        label: "unauthenticated",
        cookie: undefined,
        session: null,
        review: false,
        expected: "CallerUnauthenticated",
      },
      {
        label: "unverified email",
        cookie: "__Secure-better-auth.session_token=synthetic-unverified",
        session: {
          user: {
            id: accountId,
            email: receiptEmail,
            emailVerified: false,
            name: "Synthetic Customer",
            createdAt: new Date(0),
            updatedAt: new Date(0),
            deletionRequestedAt: null,
          },
        },
        review: false,
        expected: "CallerEmailUnverified",
      },
      {
        label: "deletion pending",
        cookie: "__Secure-better-auth.session_token=synthetic-deleting",
        session: {
          user: {
            id: accountId,
            email: receiptEmail,
            emailVerified: true,
            name: "Synthetic Customer",
            createdAt: new Date(0),
            updatedAt: new Date(0),
            deletionRequestedAt: new Date(0),
          },
        },
        review: false,
        expected: "CallerDeletionPending",
      },
      {
        label: "review account",
        cookie: "__Secure-better-auth.session_token=synthetic-review",
        session: {
          user: {
            id: accountId,
            email: receiptEmail,
            emailVerified: true,
            name: "Synthetic Customer",
            createdAt: new Date(0),
            updatedAt: new Date(0),
            deletionRequestedAt: null,
          },
        },
        review: true,
        expected: "CallerForbidden",
      },
    ] as const;

    for (const authCase of authCases) {
      let recordingCalls = 0;
      let settlementBuilds = 0;
      const handlers = makeWithdrawalRpcHandlers(
        Layer.succeed(WithdrawalRecording, {
          quote: () =>
            Effect.sync(() => {
              recordingCalls += 1;
              return quoteFor(reservationContract);
            }),
          record: () =>
            Effect.sync(() => {
              recordingCalls += 1;
              return {
                withdrawal: contractWithdrawalFixture({
                  id: withdrawalId,
                  submittedAt,
                }),
                recorded: true,
                receiptEmail,
              };
            }),
        }),
        Layer.effect(
          WithdrawalService,
          Effect.sync(() => {
            settlementBuilds += 1;
            return {
              quote: unused,
              withdraw: unused,
              settleRecorded: unused,
              settleNow: unused,
              settleDue: unused,
            };
          })
        )
      );
      const exit = await Effect.runPromiseExit(
        makeWithdrawalClient().pipe(
          Effect.flatMap((client) =>
            client["Withdrawals.record"]({
              contract: reservationContract,
              refundTermsKey: "terms",
            })
          ),
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              handlers,
              RequireCustomerLive,
              CallerContextLive,
              layerCallerContextClient({
                correlationId: crypto.randomUUID(),
                locale: "cs-CZ",
                clientAddress: Option.none(),
                userAgent: Option.none(),
                ...(authCase.cookie !== undefined && {
                  cookie: authCase.cookie,
                }),
              })
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(WorkspaceSessionAuthority, {
                    getSession: async () => authCase.session,
                  }),
                  Layer.mock(ReviewAccounts)({
                    isReviewAccount: () => Effect.succeed(authCase.review),
                  })
                )
              ),
              Layer.provideMerge(host.layer)
            )
          )
        )
      );
      expect(exit._tag, authCase.label).toBe("Failure");
      expect(JSON.stringify(exit), authCase.label).toContain(authCase.expected);
      expect(recordingCalls, authCase.label).toBe(0);
      expect(settlementBuilds, authCase.label).toBe(0);
    }
  });
});
