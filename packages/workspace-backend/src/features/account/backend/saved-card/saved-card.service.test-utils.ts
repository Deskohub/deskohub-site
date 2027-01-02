import { expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  type CreateHostedPaymentPageInput,
  ExternalAPIError,
  NetworkError,
  type NexiCardContract,
  type NexiContractId,
  NexiContractIdSchema,
  type NexiCustomerReference,
  type NexiOrder,
  type NexiOrderId,
  NexiOrderIdSchema,
  type NexiService,
} from "@deskohub/nexi";
import { NexiServiceMock } from "@deskohub/nexi/backend/service.mock";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CustomerAccountAccessError,
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { cloudLoggingRecord } from "@deskohub/workspace-telemetry/cloud-logging";
import { Cause, ConfigProvider, Effect, Layer, Logger, Schema } from "effect";
import { SqlError } from "effect/sql";
import type {
  CustomerCardContractRow,
  CustomerCardEnrollmentRow,
} from "../../../../db/schema";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "../customer-account-sections";
import { SavedCardService } from "./saved-card.service";
import { SavedCardContractRepository } from "./saved-card-contract.repository";
import { getSavedCardCustomerReference } from "./saved-card-customer-reference";

/*
 * The saved-card service over in-memory fakes: a Nexi fake that records its
 * calls, a repository fake that records its writes, and account sections
 * that record each entry and whether it is still held.
 */

const decodeAccountId = Schema.decodeSync(customerAccountIdSchema);
export const accountId = decodeAccountId("saved-card-account");
export const otherAccountId = decodeAccountId("saved-card-other-account");
export const customerReference = getSavedCardCustomerReference(accountId);
const accountEmail = testEmailAddress("saved-card");
export const locale: SupportedLocale = "cs-CZ";
export const callbackOrigin = "https://workspace.test";

export const orderIdOf = (value: string) => NexiOrderIdSchema.make(value);
export const contractIdOf = (value: string) => NexiContractIdSchema.make(value);
export const sha256Hex = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const minutesAgo = (minutes: number) =>
  Temporal.Now.instant().subtract({ minutes });

// --- Nexi fake -------------------------------------------------------------

type NexiFailure = ExternalAPIError | NetworkError;

export const nexiStatus = (statusCode: number, operation = "synthetic") =>
  new ExternalAPIError({ service: "nexi", operation, statusCode });
export const nexiNetworkFailure = () =>
  new NetworkError({ message: "synthetic connection reset" });

export type NexiState = {
  /** An order id missing here reads as Nexi's 404. */
  readonly orders: Map<NexiOrderId, NexiOrder | NexiFailure>;
  contracts: NexiCardContract[];
  listFailure?: NexiFailure;
  readonly deactivation: Map<
    NexiContractId,
    { readonly failure?: NexiFailure; readonly staysListed?: boolean }
  >;
  /** Nexi creates no order and answers a creation with this. */
  hostedPageFailure?: NexiFailure;
  /** Nexi creates the order, but its answer is lost as this. */
  hostedPageAnswerLost?: NexiFailure;
  /** Runs before every order read. */
  beforeOrderRead?: Effect.Effect<void>;
  /** Runs before every order read and contract listing. */
  beforeRead?: Effect.Effect<void>;
  readonly issuedTokens: string[];
  readonly calls: {
    readonly getOrder: NexiOrderId[];
    readonly listCustomerContracts: NexiCustomerReference[];
    readonly deactivateContract: NexiContractId[];
    readonly createHostedPaymentPage: CreateHostedPaymentPageInput[];
    /** Every call in order, as `operation` or `operation:id`. */
    readonly sequence: string[];
  };
};

const makeNexiState = (): NexiState => ({
  orders: new Map(),
  contracts: [],
  deactivation: new Map(),
  issuedTokens: [],
  calls: {
    getOrder: [],
    listCustomerContracts: [],
    deactivateContract: [],
    createHostedPaymentPage: [],
    sequence: [],
  },
});

const nexiCallCount = (nexi: NexiState) => nexi.calls.sequence.length;

const nexiLayer = (nexi: NexiState) =>
  NexiServiceMock({
    getOrder: ({ orderId }) =>
      Effect.suspend(() => {
        nexi.calls.getOrder.push(orderId);
        nexi.calls.sequence.push(`getOrder:${orderId}`);
        const entry = nexi.orders.get(orderId);
        if (!entry) return Effect.fail(nexiStatus(404, "getOrder"));
        return "_tag" in entry ? Effect.fail(entry) : Effect.succeed(entry);
      }).pipe(
        (read) =>
          nexi.beforeOrderRead
            ? Effect.andThen(nexi.beforeOrderRead, read)
            : read,
        (read) =>
          nexi.beforeRead ? Effect.andThen(nexi.beforeRead, read) : read
      ),
    listCustomerContracts: ({ customerId }) =>
      Effect.suspend(() => {
        nexi.calls.listCustomerContracts.push(customerId);
        nexi.calls.sequence.push("listCustomerContracts");
        return nexi.listFailure
          ? Effect.fail(nexi.listFailure)
          : Effect.succeed([...nexi.contracts]);
      }).pipe((read) =>
        nexi.beforeRead ? Effect.andThen(nexi.beforeRead, read) : read
      ),
    deactivateContract: ({ contractId }) =>
      Effect.suspend(() => {
        nexi.calls.deactivateContract.push(contractId);
        nexi.calls.sequence.push(`deactivateContract:${contractId}`);
        const outcome = nexi.deactivation.get(contractId);
        if (!outcome?.staysListed) {
          nexi.contracts = nexi.contracts.filter(
            (contract) => contract.contractId !== contractId
          );
        }
        return outcome?.failure ? Effect.fail(outcome.failure) : Effect.void;
      }),
    createHostedPaymentPage: (input) =>
      Effect.suspend(() => {
        nexi.calls.createHostedPaymentPage.push(input);
        nexi.calls.sequence.push("createHostedPaymentPage");
        if (nexi.hostedPageFailure) return Effect.fail(nexi.hostedPageFailure);
        nexi.orders.set(input.orderId, {
          orderId: input.orderId,
          operations: [],
        });
        if (nexi.hostedPageAnswerLost)
          return Effect.fail(nexi.hostedPageAnswerLost);
        const securityToken = `synthetic-security-token-${randomUUID()}`;
        nexi.issuedTokens.push(securityToken);
        return Effect.succeed({
          orderId: input.orderId,
          hostedPage: `https://hpp.nexi.test/${input.orderId}`,
          securityToken,
        });
      }),
  });

export const cardContract = (
  contractId: NexiContractId,
  extra: Partial<Omit<NexiCardContract, "contractId">> = {}
): NexiCardContract => ({
  contractId,
  contractType: "CIT",
  ...extra,
});

export const verificationOrder = (
  orderId: NexiOrderId,
  operationResult: string,
  amount = "0"
): NexiOrder => ({
  orderId,
  operations: [
    { orderId, operationType: "CARD_VERIFICATION", operationResult, amount },
  ],
});

// --- Repository fake -------------------------------------------------------

type RepositoryMethod = keyof SavedCardContractRepository["Service"];

export type RepositoryState = {
  renewal?: NexiContractId;
  latest?: NexiOrderId;
  readonly enrollments: CustomerCardEnrollmentRow[];
  readonly contracts: CustomerCardContractRow[];
  /** The write methods called, in order. */
  readonly writes: RepositoryMethod[];
  readonly failing: Set<RepositoryMethod>;
};

const makeRepositoryState = (): RepositoryState => ({
  enrollments: [],
  contracts: [],
  writes: [],
  failing: new Set(),
});

const databaseOutage = () =>
  new SqlError.SqlError({
    reason: new SqlError.ConnectionError({
      cause: new Error("synthetic outage"),
    }),
  });

const compareInstants = (left: Temporal.Instant, right: Temporal.Instant) =>
  Temporal.Instant.compare(left, right);

const repositoryLayer = (state: RepositoryState) => {
  const read = <A>(method: RepositoryMethod, value: () => A) =>
    state.failing.has(method)
      ? Effect.fail(databaseOutage())
      : Effect.sync(value);
  const write = (method: RepositoryMethod, apply: () => void) =>
    state.failing.has(method)
      ? Effect.fail(databaseOutage())
      : Effect.sync(() => {
          state.writes.push(method);
          apply();
        });
  const findEnrollment = (key: {
    readonly orderId: NexiOrderId;
    readonly customerAccountId: CustomerAccountId;
  }) =>
    state.enrollments.find(
      (row) =>
        row.orderId === key.orderId &&
        row.customerAccountId === key.customerAccountId
    );
  return Layer.mock(SavedCardContractRepository, {
    hasRenewalContracts: () => Effect.succeed(false),
    renewalContract: () => Effect.succeed(state.renewal),
    activateReplacement: (row) =>
      Effect.sync(() => {
        if (row.orderId !== state.latest || row.state !== "pending")
          return undefined;
        const prior = state.renewal;
        if (prior) {
          state.renewal = row.providerContractId;
          row.state = "confirmed";
          state.latest = undefined;
        }
        return prior;
      }),
    countRecentPendingEnrollments: (customerAccountId) =>
      read("countRecentPendingEnrollments", () => {
        const windowStart = minutesAgo(30);
        return state.enrollments.filter(
          (row) =>
            row.customerAccountId === customerAccountId &&
            row.state === "pending" &&
            compareInstants(row.createdAt, windowStart) > 0
        ).length;
      }),
    findEnrollmentByOrderId: (orderId) =>
      read(
        "findEnrollmentByOrderId",
        () => state.enrollments.find((row) => row.orderId === orderId) ?? null
      ),
    listEnrollments: (customerAccountId) =>
      read("listEnrollments", () =>
        state.enrollments
          .filter((row) => row.customerAccountId === customerAccountId)
          .sort(
            (left, right) =>
              compareInstants(left.updatedAt, right.updatedAt) ||
              left.providerContractId.localeCompare(right.providerContractId)
          )
      ),
    createEnrollment: (input) =>
      write("createEnrollment", () => {
        const now = Temporal.Now.instant();
        if (input.replacement) state.latest = input.orderId;
        state.enrollments.push({
          id: randomUUID(),
          ...input,
          state: "pending",
          failureCode: null,
          createdAt: now,
          updatedAt: now,
        });
      }),
    closeEnrollment: ({ state: closedState, failureCode, ...key }) =>
      write("closeEnrollment", () => {
        const row = findEnrollment(key);
        if (row?.state !== "pending") return;
        row.state = closedState;
        row.failureCode = failureCode;
        row.updatedAt = Temporal.Now.instant();
      }),
    confirmEnrollment: (key) =>
      write("confirmEnrollment", () => {
        const row = findEnrollment(key);
        if (!row) return;
        row.state = "confirmed";
        row.failureCode = null;
        row.updatedAt = Temporal.Now.instant();
      }),
    touchEnrollment: (key) =>
      write("touchEnrollment", () => {
        const row = findEnrollment(key);
        if (row) row.updatedAt = Temporal.Now.instant();
      }),
    listActiveContracts: (customerAccountId) =>
      read("listActiveContracts", () =>
        state.contracts
          .filter(
            (row) =>
              row.customerAccountId === customerAccountId &&
              row.state === "active"
          )
          .sort((left, right) =>
            left.providerContractId.localeCompare(right.providerContractId)
          )
      ),
    findContract: (key) =>
      read(
        "findContract",
        () =>
          state.contracts.find(
            (row) =>
              row.customerAccountId === key.customerAccountId &&
              row.providerContractId === key.providerContractId
          ) ?? null
      ),
    saveActiveContract: (input) =>
      write("saveActiveContract", () => {
        if (
          state.contracts.some(
            (row) => row.providerContractId === input.providerContractId
          )
        ) {
          return;
        }
        const now = Temporal.Now.instant();
        state.contracts.push({
          id: randomUUID(),
          customerAccountId: input.customerAccountId,
          providerCustomerId: input.providerCustomerId,
          providerContractId: input.providerContractId,
          state: "active",
          displayCircuit: input.displayCircuit ?? null,
          displaySuffix: input.displaySuffix ?? null,
          createdAt: now,
          updatedAt: now,
        });
      }),
    markContractRemoved: (key) =>
      write("markContractRemoved", () => {
        const row = state.contracts.find(
          (candidate) =>
            candidate.customerAccountId === key.customerAccountId &&
            candidate.providerContractId === key.providerContractId
        );
        if (row?.state === "active") row.state = "removed";
      }),
  });
};

let seedSequence = 0;

/** A stored enrollment started `startedMinutesAgo` minutes ago. */
export const seedEnrollment = (
  state: RepositoryState,
  {
    startedMinutesAgo = 5,
    token,
    ...overrides
  }: Partial<CustomerCardEnrollmentRow> & {
    readonly startedMinutesAgo?: number;
    readonly token?: string;
  } = {}
) => {
  seedSequence += 1;
  const startedAt = minutesAgo(startedMinutesAgo);
  const row: CustomerCardEnrollmentRow = {
    id: randomUUID(),
    customerAccountId: accountId,
    orderId: orderIdOf(`dhcardseed${seedSequence}`),
    providerCustomerId: customerReference,
    providerContractId: contractIdOf(`dhseed${seedSequence}`),
    securityTokenDigest: sha256Hex(token ?? `seed-token-${seedSequence}`),
    state: "pending",
    failureCode: null,
    createdAt: startedAt,
    updatedAt: startedAt,
    ...overrides,
  };
  state.enrollments.push(row);
  return row;
};

export const seedContract = (
  state: RepositoryState,
  contractId: NexiContractId,
  overrides: Partial<CustomerCardContractRow> = {}
) => {
  const now = Temporal.Now.instant();
  const row: CustomerCardContractRow = {
    id: randomUUID(),
    customerAccountId: accountId,
    providerCustomerId: customerReference,
    providerContractId: contractId,
    state: "active",
    displayCircuit: null,
    displaySuffix: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  state.contracts.push(row);
  return row;
};

export const enrollmentOf = (state: RepositoryState, orderId: NexiOrderId) =>
  state.enrollments.find((row) => row.orderId === orderId);
export const contractOf = (
  state: RepositoryState,
  contractId: NexiContractId
) => state.contracts.find((row) => row.providerContractId === contractId);

// --- Account sections fake -------------------------------------------------

type SectionOptions = Parameters<
  CustomerAccountSections["Service"]["withActiveAccount"]
>[2];

type SectionsState = {
  readonly entries: {
    readonly accountId: CustomerAccountId;
    readonly recheck: string | undefined;
  }[];
  /** Sections currently held. */
  held: number;
  readonly deletionMarked: Set<CustomerAccountId>;
};

const sectionsLayer = (sections: SectionsState) =>
  Layer.mock(CustomerAccountSections, {
    withActiveAccount: <A, E, R>(
      id: CustomerAccountId,
      section: Effect.Effect<A, E, R>,
      options?: SectionOptions
    ) =>
      Effect.suspend(
        (): Effect.Effect<
          A,
          E | CustomerAccountAccessError,
          Exclude<R, HeldCustomerAccount>
        > => {
          sections.entries.push({ accountId: id, recheck: options?.recheck });
          if (sections.deletionMarked.has(id)) {
            return Effect.fail(
              new CustomerAccountAccessError({
                reason: "link-required",
                linkReason: "deletion-requested",
              })
            );
          }
          sections.held += 1;
          return section.pipe(
            Effect.provideService(HeldCustomerAccount, {
              accountId: id,
              email: accountEmail,
            }),
            Effect.ensuring(
              Effect.sync(() => {
                sections.held -= 1;
              })
            )
          );
        }
      ),
  });

// --- Harness ---------------------------------------------------------------

const syntheticEnv = {
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  WORKSPACE_PUBLIC_ORIGIN: callbackOrigin,
  NEXI_API_KEY: "synthetic-nexi-key",
  NEXI_API_ORIGIN: "https://nexi.test",
};

/** Work against the service; deletion steps run held for the test account. */
type ServiceUse<A, E> = (
  service: SavedCardService["Service"]
) => Effect.Effect<A, E, HeldCustomerAccount>;

export const makeHarness = (
  env: Record<string, string> = {},
  provider?: Layer.Layer<NexiService>
) => {
  const repository = makeRepositoryState();
  const nexi = makeNexiState();
  const sections: SectionsState = {
    entries: [],
    held: 0,
    deletionMarked: new Set(),
  };
  const logs: unknown[] = [];
  const records: ReturnType<typeof cloudLoggingRecord>[] = [];
  const captureLogs = Logger.make((options) => {
    logs.push(options.message, Cause.pretty(options.cause));
    records.push(cloudLoggingRecord({ serviceRole: "api" }, options));
  });
  const serviceLayer = SavedCardService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        provider ?? nexiLayer(nexi),
        repositoryLayer(repository),
        sectionsLayer(sections)
      )
    )
  );
  const provide = <A, E>(
    effect: Effect.Effect<A, E, SavedCardService | HeldCustomerAccount>
  ) =>
    effect.pipe(
      Effect.provideService(HeldCustomerAccount, {
        accountId,
        email: accountEmail,
      }),
      Effect.provide(
        serviceLayer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Logger.layer([captureLogs]),
              ConfigProvider.layer(
                ConfigProvider.fromEnvRecord({ ...syntheticEnv, ...env })
              )
            )
          )
        )
      )
    );
  const withService = <A, E>(use: ServiceUse<A, E>) =>
    Effect.gen(function* () {
      return yield* use(yield* SavedCardService);
    });
  return {
    repository,
    nexi,
    sections,
    logs,
    records,
    provide,
    run: <A, E>(use: ServiceUse<A, E>) =>
      Effect.runPromise(provide(withService(use))),
    /** Runs `use` and returns its failure; a success fails the test. */
    failure: <A, E>(use: ServiceUse<A, E>) =>
      Effect.runPromise(provide(Effect.flip(withService(use)))),
  };
};

export type Harness = ReturnType<typeof makeHarness>;

export const expectNoSideEffects = (harness: Harness) => {
  expect(nexiCallCount(harness.nexi)).toBe(0);
  expect(harness.repository.writes).toEqual([]);
};
