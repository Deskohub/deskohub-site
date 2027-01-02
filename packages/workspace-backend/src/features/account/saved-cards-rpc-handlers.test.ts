import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import {
  NexiContractIdSchema,
  NexiCorrelationIdSchema,
  NexiOrderIdSchema,
} from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAgentClientIdSchema } from "@deskohub/workspace-domain/features/account/customer-agent-client";
import {
  checkoutAttemptKeySchema,
  checkoutSessionIdSchema,
  checkoutSessionKeySchema,
  paymentAttemptIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  CheckoutSavedCardsRequest,
  layerCallerContextClient,
  SavedCardsRpcs,
} from "@deskohub/workspace-rpc";
import { Effect, Fiber, Layer, Option, Result, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import payStateSample from "../../../../workspace-rpc/fixtures/open-pay-state-sample.json" with {
  type: "json",
};
import type { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import {
  makeRecordingWorkspaceDatabase,
  rowValues,
} from "../../db/recording-database.test-utils";
import {
  customerCardContracts,
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../db/schema";
import { previewTaskPublication } from "../../shared/backend/queue/preview-task-publication";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import {
  installedPreviewStatement,
  ordinaryHostStatement,
  refusedHosts,
} from "../../shared/preview-host-markers.test-utils";
import {
  bindingFor,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { capturedCloudLog } from "../../shared/testing/cloud-log-fixtures";
import { type WorkspaceHost, workspaceHost } from "../../shared/workspace-host";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  decodeSignedPayState,
  sealPayState,
} from "../checkout/backend/checkout/pay-state";
import { deriveCheckoutSessionKeys } from "../checkout/backend/checkout-lookup-keys";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import { forbidCheckoutNetwork } from "../checkout/checkout-payment-host.test-utils";
import { ContainerCurrentAccount } from "../customer-api/container-customer-account";
import { releasedWhile } from "../feature-flags/backend/fixed-release-switches.test-utils";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { WorkspaceSessionAuthority } from "./auth/rpc-session";
import { SavedCardService } from "./backend/saved-card/saved-card.service";
import {
  accountId,
  cardContract,
  contractOf,
  customerReference,
  enrollmentOf,
  expectNoSideEffects,
  type Harness,
  makeHarness,
  nexiNetworkFailure,
  nexiStatus,
  otherAccountId,
  seedContract,
  seedEnrollment,
  verificationOrder,
} from "./backend/saved-card/saved-card.service.test-utils";
import {
  makeSavedCardsRpcHandlers,
  SavedCardsRpcHandlers,
} from "./saved-cards-rpc-handlers";

forbidCheckoutNetwork();

const createdAt = new Date("2026-01-01T00:00:00Z");
const instant = Temporal.Instant.from("2026-01-01T00:00:00Z");
const contractId = NexiContractIdSchema.make("dh000000000001");
const cardOrderId = NexiOrderIdSchema.make("dhcard012345abcdef");
const replacementOrderId = NexiOrderIdSchema.make("dhswap012345abcdef");
const passId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");
const requestId = "0198c1a2-61c4-7e64-83f3-b3b69dc0dac5";
const renewalContract = NexiContractIdSchema.make("urprevious");
const PayStateToken = CheckoutSavedCardsRequest.fields.payState;
const payStateKeys = `test:${Buffer.alloc(32, 1).toString("base64url")}`;

const signedPayState = await Effect.runPromise(
  decodeSignedPayState({ ...payStateSample, changedKeys: undefined })
);

const payStateToken = ({
  changed = false,
  locale = "cs-CZ",
}: {
  readonly changed?: boolean;
  readonly locale?: "cs-CZ" | "en-US";
} = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return Effect.runPromise(
    sealPayState({
      ...signedPayState,
      locale,
      iat: now,
      exp: now + 600,
      ...(changed && { changedKeys: payStateSample.changedKeys }),
    }).pipe(
      Effect.flatMap(Schema.decodeEffect(PayStateToken)),
      Effect.provide(SealedStateKeys.fromConfiguration(payStateKeys))
    )
  );
};

const [checkoutSessionKey] = await Effect.runPromise(
  deriveCheckoutSessionKeys(
    checkoutSessionIdSchema.make(payStateSample.checkoutSessionId)
  ).pipe(
    Effect.map(({ accepted }) => accepted),
    Effect.provide(SealedStateKeys.fromConfiguration(payStateKeys))
  )
);

/** A held order, payable until its deadline. */
const reservation: WorkspaceReservationRow = {
  id: signedPayState.orderId,
  passId: null,
  serviceDate: null,
  passDayTableId: null,
  passDayHoldRequestedAt: null,
  passDayHoldGeneration: null,
  checkoutSessionKey,
  checkoutAttemptKey: checkoutAttemptKeySchema.make("synthetic-attempt"),
  correlationId: NexiCorrelationIdSchema.make("synthetic-correlation"),
  dotyposCustomerId: DotyposCustomerIdSchema.make("60111"),
  authorAccountId: accountId,
  agentClientId: null,
  agentSelectionKey: null,
  reservationPurpose: "personal",
  dotyposReservationId: DotyposReservationIdSchema.make("80111"),
  reservationState: "held",
  paymentState: "not_started",
  fulfillmentState: "not_started",
  activePaymentAttemptId: null,
  activeCustomerEmailDeliveryId: null,
  activeCustomerEmailDeliveryLocale: null,
  activeCustomerEmailDeliveryOpenSpaceTables: null,
  accessDeliveryRefreshAt: null,
  accessDeliveryRefreshAfterAccepted: false,
  reservationDetails: { kind: "cowork", entryTier: "basic", coffee: false },
  reservationContactAttends: null,
  locale: "cs-CZ",
  paymentReturnTarget: null,
  reservationHoldExpiresAt: Temporal.Now.instant().add({ minutes: 20 }),
  reservationHoldExpiredAt: null,
  reservationCreatedAt: instant,
  reservationConfirmedAt: null,
  reservationCancelledAt: null,
  cancellationCause: null,
  cancellationEmailSentAt: null,
  dotyposCancellationSeenAt: null,
  paidAt: null,
  fulfilledAt: null,
  fulfillmentFailedAt: null,
  holdOutcome: null,
  failureCode: null,
  fulfillmentEmailFailed: false,
  fulfillmentFailureCode: null,
  createdAt: instant,
  updatedAt: instant,
};

const storedCard = {
  id: "0198c1a2-61c4-7e64-83f3-b3b69dc0dac6",
  customerAccountId: accountId,
  providerCustomerId: customerReference,
  providerContractId: contractId,
  state: "active" as const,
  displayCircuit: "VISA",
  displaySuffix: "4242",
  createdAt: instant,
  updatedAt: instant,
};

/** Who calls: the session behind the forwarded cookie, and its account. */
type Visitor = {
  readonly signedOut?: true;
  /** Names another signed-in customer. */
  readonly account?: typeof accountId;
  readonly emailVerified?: false;
  readonly deletionRequested?: true;
  readonly review?: true;
  readonly unlinked?: true;
  readonly sessionFails?: true;
};

type HostOptions = {
  readonly visitor?: Visitor;
  readonly released?: boolean;
  readonly reservation?: Partial<WorkspaceReservationRow> | null;
  /** The session's current reservation; the order itself by default. */
  readonly current?: Partial<WorkspaceReservationRow> | null;
  readonly failing?: "workspace_reservations" | "customer_card_contracts";
  readonly settings?: Settings;
  /** What the host states it is, with its preview parts; ordinary by default. */
  readonly stated?: Layer.Layer<WorkspaceHost>;
  readonly locale?: "cs-CZ" | "en-US";
};

const savedCardsClient = RpcTest.makeClient(SavedCardsRpcs);
type SavedCardsClient = Effect.Success<typeof savedCardsClient>;

const ordinarySettings: Settings = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  CHECKOUT_PAY_STATE_KEYS: payStateKeys,
};

/**
 * Serves one call with the real session, account and release reads over a
 * recording database, for a visitor known only by the forwarded cookie.
 */
const serve = async <A, E, EHandlers>(
  handlers: Layer.Layer<
    Layer.Success<typeof SavedCardsRpcHandlers>,
    EHandlers,
    | ReviewAccounts
    | WorkspaceDatabase
    | WorkspaceDatabaseAdvisoryLock
    | WorkspaceHost
    | WorkspaceSessionAuthority
  >,
  options: HostOptions,
  call: (client: SavedCardsClient) => Effect.Effect<A, E>
) => {
  const visitor = options.visitor ?? {};
  const caller = visitor.account ?? accountId;
  const queried: string[] = [];
  const database = await makeRecordingWorkspaceDatabase((sql) => {
    const from = sql.slice(sql.indexOf(" from "));
    queried.push(from);
    if (from.startsWith(' from "customer_accounts"')) {
      if (options.failing === "customer_card_contracts") failNextQuery();
      return visitor.unlinked ? [] : [["60111"]];
    }
    if (from.startsWith(' from "workspace_reservations"')) {
      const overrides =
        from.includes('"checkout_session_key" =') &&
        options.current !== undefined
          ? options.current
          : options.reservation;
      return overrides === null
        ? []
        : [
            rowValues(workspaceReservations, {
              ...reservation,
              ...options.reservation,
              ...overrides,
            }),
          ];
    }
    if (from.startsWith(' from "customer_card_contracts"')) {
      return [rowValues(customerCardContracts, storedCard)];
    }
    return [];
  });
  const failNextQuery = () =>
    database.failNextQueriesWith(new Error("Synthetic outage"), 1);
  if (options.failing === "workspace_reservations") failNextQuery();
  const config = observingConfig({ ...ordinarySettings, ...options.settings });
  const log = capturedCloudLog();
  let sessionReads = 0;
  const host = Layer.mergeAll(
    database.layer,
    makeRecordingAdvisoryLock().layer,
    Layer.succeed(WorkspaceSessionAuthority, {
      getSession: async () => {
        sessionReads += 1;
        if (visitor.sessionFails) throw new Error("Synthetic session outage");
        return {
          user: {
            id: caller,
            email: testEmailAddress("saved-cards-rpc"),
            emailVerified: visitor.emailVerified ?? true,
            name: "Synthetic Customer",
            createdAt,
            updatedAt: createdAt,
            deletionRequestedAt: visitor.deletionRequested ? createdAt : null,
          },
        };
      },
    }),
    Layer.mock(ReviewAccounts, {
      isReviewAccount: () => Effect.succeed(visitor.review ?? false),
    }),
    releasedWhile(
      (key) => key === "saved_payment_methods" && options.released !== false
    ),
    config.layer,
    log.layer,
    (options.stated ?? ordinaryHostStatement).pipe(Layer.provide(config.layer))
  );
  const result = await Effect.runPromise(
    savedCardsClient.pipe(
      Effect.flatMap(call),
      Effect.result,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          handlers,
          CallerContextLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: options.locale ?? "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
            ...(!visitor.signedOut && {
              cookie: "__Secure-better-auth.session_token=ada",
            }),
          })
        ).pipe(Layer.provide(host))
      )
    )
  );
  return {
    answer: Result.isSuccess(result) ? result.success : undefined,
    refusal: Result.isFailure(result) ? result.failure : undefined,
    configKeys: [...config.observedConfigKeys],
    queried,
    sessionReads,
    errors: log.lines.filter((line) => line.includes('"severity":"ERROR"')),
  };
};

const callbackSettings: Settings = {
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  WORKSPACE_PUBLIC_ORIGIN: "https://workspace.deskohub.test",
  NEXI_API_KEY: "synthetic-nexi-key",
  NEXI_API_ORIGIN: "https://nexi.invalid",
};

/** Calls with the real card service over `harness`'s provider and storage. */
const withHarness = <A, E>(
  harness: Harness,
  call: (client: SavedCardsClient) => Effect.Effect<A, E>,
  options: HostOptions = {}
) =>
  serve(
    makeSavedCardsRpcHandlers({
      currentAccount: ContainerCurrentAccount.pipe(
        Layer.provide(checkoutAccountAuthentication)
      ),
      savedCards: Layer.effect(
        SavedCardService,
        harness.provide(Effect.service(SavedCardService))
      ),
    }),
    { ...options, settings: { ...callbackSettings, ...options.settings } },
    call
  );

const operations = {
  "SavedCards.list": (client) => client["SavedCards.list"](),
  "SavedCards.startEnrollment": (client) =>
    client["SavedCards.startEnrollment"]({ requestId }),
  "SavedCards.startReplacement": (client) =>
    client["SavedCards.startReplacement"]({ orderId: passId, requestId }),
  "SavedCards.verifyReplacement": (client) =>
    client["SavedCards.verifyReplacement"]({ orderId: replacementOrderId }),
  "SavedCards.settleEnrollment": (client) =>
    client["SavedCards.settleEnrollment"]({
      orderId: cardOrderId,
      exit: "return",
    }),
  "SavedCards.remove": (client) => client["SavedCards.remove"]({ contractId }),
} satisfies Record<
  string,
  (client: SavedCardsClient) => Effect.Effect<unknown, unknown>
>;
type Operation = keyof typeof operations;
const operationNames = Object.keys(operations).filter(
  (name): name is Operation => Object.hasOwn(operations, name)
);

/** An operation whose answer the test doesn't read. */
const callOf = (
  operation: Operation
): ((client: SavedCardsClient) => Effect.Effect<unknown, unknown>) =>
  operations[operation];

const refusedUnavailable = { _tag: "SavedCardRefused", code: "unavailable" };

/** An account with a saved card, an open verification and a renewal card. */
const stockedHarness = () => {
  const harness = makeHarness();
  seedContract(harness.repository, contractId);
  seedEnrollment(harness.repository, { orderId: cardOrderId });
  harness.repository.renewal = renewalContract;
  harness.nexi.contracts = [
    cardContract(contractId, {
      circuit: "VISA",
      maskedInstrumentSuffix: "4242",
    }),
    cardContract(renewalContract, { contractType: "MIT_SCHEDULED" }),
  ];
  return harness;
};

describe("who the saved-card methods act for", () => {
  test.each(
    operationNames.flatMap((operation) =>
      (
        [
          [{ signedOut: true }, { reason: "unauthenticated" }],
          [{ emailVerified: false }, { reason: "unverified-email" }],
          [
            { unlinked: true },
            { reason: "link-required", linkReason: "not-found" },
          ],
          [
            { deletionRequested: true },
            { reason: "link-required", linkReason: "deletion-requested" },
          ],
          [{ review: true }, { reason: "unavailable" }],
          [{ sessionFails: true }, { reason: "unavailable" }],
        ] as const satisfies readonly (readonly [Visitor, object])[]
      ).map(([visitor, refusal]) => ({ operation, visitor, refusal }))
    )
  )("$operation refuses $visitor", async ({ operation, visitor, refusal }) => {
    const harness = stockedHarness();
    const { refusal: refused } = await withHarness(harness, callOf(operation), {
      visitor,
    });
    expect(refused).toMatchObject({ _tag: "AccountAccessRefused", ...refusal });
    expectNoSideEffects(harness);
  });

  test("another customer's verification is not found and stays as it was", async () => {
    for (const exit of ["return", "cancel"] as const) {
      const harness = stockedHarness();
      harness.nexi.orders.set(
        cardOrderId,
        verificationOrder(cardOrderId, "AUTHORIZED")
      );
      const { answer } = await withHarness(
        harness,
        (client) =>
          client["SavedCards.settleEnrollment"]({ orderId: cardOrderId, exit }),
        { visitor: { account: otherAccountId } }
      );
      expect(answer?.result).toEqual({ status: "not_found" });
      expectNoSideEffects(harness);
    }
  });

  test("another customer's card is never deactivated", async () => {
    const harness = stockedHarness();
    const { answer } = await withHarness(
      harness,
      operations["SavedCards.remove"],
      { visitor: { account: otherAccountId } }
    );
    // As today: the answer doesn't tell that the card exists.
    expect(answer?.result).toEqual({ status: "removed" });
    expect(contractOf(harness.repository, contractId)?.state).toBe("active");
    expectNoSideEffects(harness);
  });

  test("a pass without an own open renewal refuses a replacement", async () => {
    const harness = makeHarness();
    const { refusal } = await withHarness(
      harness,
      operations["SavedCards.startReplacement"]
    );
    expect(refusal).toMatchObject(refusedUnavailable);
    expectNoSideEffects(harness);
  });
});

describe("the saved-card release", () => {
  test.each([
    "SavedCards.list",
    "SavedCards.startEnrollment",
    "SavedCards.remove",
  ] as const)("%s refuses while it is closed", async (operation) => {
    const harness = stockedHarness();
    const { refusal, errors } = await withHarness(harness, callOf(operation), {
      released: false,
    });
    expect(refusal).toMatchObject(refusedUnavailable);
    expectNoSideEffects(harness);
    expect(errors).toEqual([]);
  });

  test("a renewal card stays replaceable and a begun verification settles while it is closed", async () => {
    const harness = stockedHarness();
    const closed = { released: false };
    const started = await withHarness(
      harness,
      operations["SavedCards.startReplacement"],
      closed
    );
    const [page] = harness.nexi.calls.createHostedPaymentPage;
    if (!page) throw new Error("No hosted page was requested");
    expect(started.answer).toEqual({
      result: { hostedPage: `https://hpp.nexi.test/${page.orderId}` },
      invalidated: [],
    });

    harness.nexi.orders.set(
      page.orderId,
      verificationOrder(page.orderId, "DECLINED")
    );
    const verified = await withHarness(
      harness,
      (client) =>
        client["SavedCards.verifyReplacement"]({ orderId: page.orderId }),
      closed
    );
    expect(verified.answer?.result).toEqual({ status: "failed" });

    harness.nexi.orders.set(
      cardOrderId,
      verificationOrder(cardOrderId, "CANCELED")
    );
    const settled = await withHarness(
      harness,
      operations["SavedCards.settleEnrollment"],
      closed
    );
    expect(settled.answer?.result).toEqual({ status: "cancelled" });
  });
});

describe("SavedCards.list", () => {
  test("shows the account's cards with their masked details only", async () => {
    const harness = stockedHarness();
    harness.repository.enrollments.length = 0;
    const { answer } = await withHarness(
      harness,
      operations["SavedCards.list"]
    );
    expect(answer).toEqual([{ contractId, circuit: "VISA", suffix: "4242" }]);
  });

  test("fails instead of reading an outage as an empty list", async () => {
    const harness = stockedHarness();
    harness.nexi.listFailure = nexiNetworkFailure();
    const { refusal, errors } = await withHarness(
      harness,
      operations["SavedCards.list"]
    );
    expect(refusal).toMatchObject(refusedUnavailable);
    expect(contractOf(harness.repository, contractId)?.state).toBe("active");
    expect(errors).toHaveLength(1);
  });
});

describe("SavedCards.startEnrollment", () => {
  test("opens a verification for the session's account in the caller's language", async () => {
    const harness = makeHarness();
    const { answer } = await withHarness(
      harness,
      operations["SavedCards.startEnrollment"],
      { locale: "en-US" }
    );
    const [page] = harness.nexi.calls.createHostedPaymentPage;
    expect(page).toMatchObject({
      locale: "en-US",
      contract: { customerReference },
    });
    expect(page?.resultUrl).toBe(
      `https://workspace.deskohub.test/en-US/account/billing/cards/return/${page?.orderId}`
    );
    // The order id and the security token stay in the backend.
    expect(answer).toEqual({
      result: { hostedPage: `https://hpp.nexi.test/${page?.orderId}` },
      invalidated: [],
    });
    expect(harness.repository.enrollments).toMatchObject([
      { customerAccountId: accountId, state: "pending" },
    ]);
  });

  test("a repeated request never opens a second verification", async () => {
    const harness = makeHarness();
    await withHarness(harness, operations["SavedCards.startEnrollment"]);
    const { refusal, errors } = await withHarness(
      harness,
      operations["SavedCards.startEnrollment"]
    );
    expect(refusal).toMatchObject({
      _tag: "SavedCardRefused",
      code: "already_started",
    });
    expect(harness.nexi.calls.createHostedPaymentPage).toHaveLength(1);
    expect(harness.repository.enrollments).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test.each([
    { failure: nexiStatus(400), code: "card_failed" },
    { failure: nexiNetworkFailure(), code: "unavailable" },
  ])(
    "answers $code when the provider fails, and the same request may try again",
    async ({ failure, code }) => {
      const harness = makeHarness();
      harness.nexi.hostedPageFailure = failure;
      const first = await withHarness(
        harness,
        operations["SavedCards.startEnrollment"]
      );
      expect(first.refusal).toMatchObject({ _tag: "SavedCardRefused", code });
      expect(harness.repository.enrollments).toEqual([]);

      harness.nexi.hostedPageFailure = undefined;
      const retried = await withHarness(
        harness,
        operations["SavedCards.startEnrollment"]
      );
      expect(retried.answer).toBeDefined();
      const [lost, opened] = harness.nexi.calls.createHostedPaymentPage;
      expect(lost).toBeDefined();
      expect(opened?.orderId).toBe(lost?.orderId);
      expect(harness.repository.enrollments).toHaveLength(1);
    }
  );

  test("a lost answer is followed by already_started, never by a second verification", async () => {
    const harness = makeHarness();
    harness.nexi.hostedPageAnswerLost = nexiNetworkFailure();
    const start = operations["SavedCards.startEnrollment"];
    const lost = await withHarness(harness, start);
    expect(lost.refusal).toMatchObject(refusedUnavailable);
    expect(lost.errors).toHaveLength(1);

    harness.nexi.hostedPageAnswerLost = undefined;
    const repeated = await withHarness(harness, start);
    expect(repeated.refusal).toMatchObject({
      _tag: "SavedCardRefused",
      code: "already_started",
    });
    expect(harness.nexi.calls.createHostedPaymentPage).toHaveLength(1);

    const { answer } = await withHarness(harness, (client) =>
      client["SavedCards.startEnrollment"]({ requestId: crypto.randomUUID() })
    );
    expect(answer).toBeDefined();
  });

  test("stops at the limit of open verifications", async () => {
    const harness = makeHarness();
    for (let started = 0; started < 8; started += 1) {
      seedEnrollment(harness.repository);
    }
    const { refusal } = await withHarness(
      harness,
      operations["SavedCards.startEnrollment"]
    );
    expect(refusal).toMatchObject({ code: "enrollment_limit" });
    expectNoSideEffects(harness);
  });
});

describe("a website that stops waiting", () => {
  test("still stores the verification the provider opened", async () => {
    const harness = stockedHarness();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // The renewal start lists contracts before it opens its page.
    harness.nexi.beforeRead = Effect.promise(() => {
      entered.resolve();
      return release.promise;
    });
    await withHarness(harness, (client) =>
      Effect.gen(function* () {
        const call = yield* Effect.forkChild(
          operations["SavedCards.startReplacement"](client)
        );
        yield* Effect.promise(() => entered.promise);
        const interruption = yield* Effect.forkChild(Fiber.interrupt(call));
        release.resolve();
        yield* Fiber.join(interruption);
      })
    );
    const [page] = harness.nexi.calls.createHostedPaymentPage;
    expect(page).toBeDefined();
    if (!page) return;
    expect(enrollmentOf(harness.repository, page.orderId)?.state).toBe(
      "pending"
    );
  });
});

describe("SavedCards.verifyReplacement", () => {
  test("never settles an ordinary card's verification", async () => {
    const harness = stockedHarness();
    const { answer } = await withHarness(harness, (client) =>
      client["SavedCards.verifyReplacement"]({ orderId: cardOrderId })
    );
    expect(answer?.result).toEqual({ status: "not_found" });
    expectNoSideEffects(harness);
  });
});

describe("SavedCards.settleEnrollment", () => {
  test("saves an authorized card once, however often the customer returns", async () => {
    const harness = makeHarness();
    const enrollment = seedEnrollment(harness.repository, {
      orderId: cardOrderId,
      providerContractId: contractId,
    });
    harness.nexi.orders.set(
      cardOrderId,
      verificationOrder(cardOrderId, "AUTHORIZED")
    );
    harness.nexi.contracts = [cardContract(contractId)];
    for (const exit of ["return", "return", "cancel"] as const) {
      const { answer } = await withHarness(harness, (client) =>
        client["SavedCards.settleEnrollment"]({ orderId: cardOrderId, exit })
      );
      expect(answer?.result).toEqual({ status: "confirmed" });
    }
    expect(harness.repository.contracts).toHaveLength(1);
    expect(enrollment.state).toBe("confirmed");
  });

  test("reads an open verification as left: pending on return, cancelled on cancel", async () => {
    for (const [exit, status] of [
      ["return", "pending"],
      ["cancel", "cancelled"],
    ] as const) {
      const harness = stockedHarness();
      const { answer } = await withHarness(harness, (client) =>
        client["SavedCards.settleEnrollment"]({ orderId: cardOrderId, exit })
      );
      expect(answer?.result).toEqual({ status });
      expect(enrollmentOf(harness.repository, cardOrderId)?.state).toBe(
        "pending"
      );
    }
  });

  test("keeps the verification open when the provider or the account section fails", async () => {
    const outage = stockedHarness();
    outage.nexi.orders.set(cardOrderId, nexiNetworkFailure());
    const deleting = stockedHarness();
    deleting.sections.deletionMarked.add(accountId);
    for (const harness of [outage, deleting]) {
      const { refusal } = await withHarness(
        harness,
        operations["SavedCards.settleEnrollment"]
      );
      expect(refusal).toMatchObject(refusedUnavailable);
      expect(enrollmentOf(harness.repository, cardOrderId)?.state).toBe(
        "pending"
      );
    }
  });
});

describe("SavedCards.remove", () => {
  test("removes only the named card, and repeating it changes nothing", async () => {
    const harness = stockedHarness();
    const kept = NexiContractIdSchema.make("dh000000000002");
    seedContract(harness.repository, kept);
    harness.nexi.contracts.push(cardContract(kept));
    for (const _attempt of [1, 2]) {
      const { answer } = await withHarness(
        harness,
        operations["SavedCards.remove"]
      );
      expect(answer).toEqual({
        result: { status: "removed" },
        invalidated: [],
      });
    }
    expect(harness.nexi.calls.deactivateContract).toEqual([contractId]);
    expect(contractOf(harness.repository, contractId)?.state).toBe("removed");
    expect(contractOf(harness.repository, kept)?.state).toBe("active");
  });

  test("keeps a card the provider still lists", async () => {
    const harness = stockedHarness();
    harness.nexi.deactivation.set(contractId, {
      failure: nexiNetworkFailure(),
      staysListed: true,
    });
    const { refusal } = await withHarness(
      harness,
      operations["SavedCards.remove"]
    );
    expect(refusal).toMatchObject(refusedUnavailable);
    expect(contractOf(harness.repository, contractId)?.state).toBe("active");
  });
});

describe("SavedCards.checkoutCards", () => {
  const checkoutCards = async (
    options: HostOptions = {},
    token: Parameters<typeof payStateToken>[0] = {}
  ) => {
    const payState = await payStateToken(token);
    return serve(SavedCardsRpcHandlers, options, (client) =>
      client["SavedCards.checkoutCards"]({ payState })
    );
  };

  test("offers the order's author their stored cards without asking the provider", async () => {
    const { answer, configKeys } = await checkoutCards();
    expect(answer).toEqual([{ contractId, circuit: "VISA", suffix: "4242" }]);
    expect(configKeys.filter((key) => /^(NEXI|DOTYPOS)_/.test(key))).toEqual(
      []
    );
  });

  const withoutCards: readonly {
    readonly to: string;
    readonly options?: HostOptions;
    readonly token?: Parameters<typeof payStateToken>[0];
  }[] = [
    { to: "a signed-out visitor", options: { visitor: { signedOut: true } } },
    {
      to: "another customer",
      options: { visitor: { account: otherAccountId } },
    },
    { to: "an unlinked account", options: { visitor: { unlinked: true } } },
    {
      to: "an account awaiting deletion",
      options: { visitor: { deletionRequested: true } },
    },
    { to: "anyone while the release is closed", options: { released: false } },
    {
      to: "an agent's booking",
      options: {
        reservation: {
          agentClientId: customerAgentClientIdSchema.make(
            "https://agent.example/client"
          ),
        },
      },
    },
    {
      to: "an order with a payment under way",
      options: {
        reservation: {
          activePaymentAttemptId: paymentAttemptIdSchema.make("active"),
        },
      },
    },
    { to: "an unknown order", options: { reservation: null } },
    {
      to: "a cancelled order",
      options: {
        reservation: { reservationState: "cancelled" },
        current: null,
      },
    },
    {
      to: "an order a later booking replaced",
      options: {
        current: {
          id: workspaceReservationIdSchema.make(
            "0198c1a2-61c4-7e64-83f3-b3b69dc0dac7"
          ),
        },
      },
    },
    {
      to: "an order of another checkout",
      options: {
        reservation: {
          checkoutSessionKey: checkoutSessionKeySchema.make("another-session"),
        },
      },
    },
    {
      to: "an order whose hold has run out",
      options: {
        reservation: {
          reservationHoldExpiresAt: Temporal.Now.instant().subtract({
            seconds: 1,
          }),
        },
      },
    },
    {
      to: "a paid and confirmed order",
      options: {
        reservation: {
          paymentState: "paid",
          reservationState: "confirmed",
          activePaymentAttemptId: paymentAttemptIdSchema.make("paid"),
        },
      },
    },
    {
      to: "a paid order not confirmed yet",
      options: {
        reservation: {
          paymentState: "paid",
          activePaymentAttemptId: paymentAttemptIdSchema.make("paid"),
        },
      },
    },
    {
      to: "an order whose payment ended unpaid",
      options: { reservation: { paymentState: "failed" } },
    },
    { to: "an order with a price to review", token: { changed: true } },
  ];
  test.each([...withoutCards])(
    "offers none to $to",
    async ({ options, token }) => {
      const { answer, queried, errors } = await checkoutCards(options, token);
      expect(answer).toEqual([]);
      expect(errors).toEqual([]);
      expect(
        queried.some((from) =>
          from.startsWith(' from "customer_card_contracts"')
        )
      ).toBe(false);
    }
  );

  test("refuses a Pay state of another language or one that isn't ours", async () => {
    const wrongPage = await checkoutCards({}, { locale: "en-US" });
    expect(wrongPage.refusal).toMatchObject({ _tag: "PayStateRejected" });
    const forged = await serve(SavedCardsRpcHandlers, {}, (client) =>
      client["SavedCards.checkoutCards"]({
        payState: PayStateToken.make("test.a.b.c"),
      })
    );
    expect(forged.refusal).toMatchObject({ _tag: "PayStateRejected" });
    expect(forged.queried).toEqual([]);
  });

  test.each(["workspace_reservations", "customer_card_contracts"] as const)(
    "fails when %s can't be read",
    async (failing) => {
      const { refusal } = await checkoutCards({ failing });
      expect(refusal).toMatchObject(refusedUnavailable);
    }
  );
});

/** Every saved-card method, by name. */
const everyMethod = async () => {
  const payState = await payStateToken();
  return [
    ...operationNames.map((name) => ({ name, call: callOf(name) })),
    {
      name: "SavedCards.checkoutCards",
      call: (client: SavedCardsClient) =>
        client["SavedCards.checkoutCards"]({ payState }),
    },
  ];
};

describe("the host behind the saved-card methods", () => {
  const runtime = runtimeFor(2382, "api");
  const sibling = runtimeFor(23820, "api");
  const settings = {
    ...runtimeSettingsFor(runtime),
    NEXI_API_KEY: "synthetic-nexi-key",
    NEXI_API_ORIGIN: "https://nexi.invalid",
    CHECKOUT_PAY_STATE_KEYS: payStateKeys,
  };
  const providersOf = (installation: typeof runtime) =>
    previewExternalProviders({
      binding: bindingFor(installation),
      role: "api",
      checkoutPayment: "mock",
      dotypos: Layer.succeed(DotyposService, makeInMemoryDotypos({}).service),
    });
  const installed: HostOptions = {
    settings,
    stated: Layer.merge(
      installedPreviewStatement(bindingFor(runtime)),
      providersOf(runtime)
    ),
  };

  test("the host cases cover every method of the contract", async () => {
    const names = (await everyMethod()).map(({ name }) => name);
    expect(names.sort()).toEqual([...SavedCardsRpcs.requests.keys()].sort());
  });

  test("an installed preview has no card vault and offers none at checkout", async () => {
    for (const { name, call } of await everyMethod()) {
      const { answer, refusal, configKeys, queried } = await serve(
        SavedCardsRpcHandlers,
        installed,
        call
      );
      if (name === "SavedCards.checkoutCards") {
        expect(answer).toEqual([]);
      } else {
        expect(refusal, name).toMatchObject(refusedUnavailable);
      }
      expect(configKeys.filter((key) => key.startsWith("NEXI_"))).toEqual([]);
      expect(queried).toEqual([]);
    }
  });

  const refused: readonly {
    readonly name: string;
    readonly options: HostOptions;
  }[] = [
    ...refusedHosts.map(({ name, layer }) => ({
      name: `${name}, on production settings`,
      options: { stated: layer },
    })),
    ...(
      [
        ["preview settings and no proof", workspaceHost("unproven")],
        [
          "a stated preview without any of its parts",
          workspaceHost("installed-preview"),
        ],
        [
          "a preview without its providers",
          installedPreviewStatement(bindingFor(runtime)),
        ],
        [
          "a preview without its task publication",
          Layer.merge(workspaceHost("installed-preview"), providersOf(runtime)),
        ],
        [
          "a preview with a malformed task publication",
          Layer.mergeAll(
            workspaceHost("installed-preview"),
            providersOf(runtime),
            previewTaskPublication(undefined)
          ),
        ],
        [
          "a preview with malformed providers",
          Layer.merge(
            installedPreviewStatement(bindingFor(runtime)),
            previewExternalProviders(undefined)
          ),
        ],
        [
          "another installation's providers",
          Layer.merge(
            installedPreviewStatement(bindingFor(runtime)),
            providersOf(sibling)
          ),
        ],
        [
          "another installation's task publication",
          Layer.merge(
            installedPreviewStatement(bindingFor(sibling)),
            providersOf(runtime)
          ),
        ],
      ] as const
    ).map(([name, stated]) => ({ name, options: { settings, stated } })),
  ];
  test.each([...refused])(
    "$name: every method is refused before a session is read",
    async ({ options }) => {
      for (const { name, call } of await everyMethod()) {
        const { refusal, configKeys, queried, sessionReads } = await serve(
          SavedCardsRpcHandlers,
          options,
          call
        );
        expect(refusal, name).toMatchObject({
          _tag: "AccountAccessRefused",
          reason: "unavailable",
        });
        expect(sessionReads, name).toBe(0);
        expect(configKeys.filter((key) => key.startsWith("NEXI_"))).toEqual([]);
        expect(queried).toEqual([]);
      }
    }
  );

  test("an ordinary host answers every method for the session's account", async () => {
    for (const { name, call } of await everyMethod()) {
      const { answer, sessionReads } =
        name === "SavedCards.checkoutCards"
          ? await serve(SavedCardsRpcHandlers, {}, call)
          : await withHarness(stockedHarness(), call);
      expect(answer, name).toBeDefined();
      expect(sessionReads, name).toBeGreaterThan(0);
    }
  });
});
