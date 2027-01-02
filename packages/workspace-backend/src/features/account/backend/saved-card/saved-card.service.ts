import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  type ExternalAPIError,
  isNexiRequestRejection,
  type NetworkError,
  type NexiCardContract,
  type NexiContractId,
  NexiContractIdSchema,
  NexiCorrelationIdSchema,
  type NexiCustomerReference,
  type NexiOperation,
  type NexiOrder,
  type NexiOrderId,
  NexiOrderIdSchema,
  NexiService,
} from "@deskohub/nexi";
import type {
  CustomerAccountAccessError,
  CustomerAccountId,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { isUnlimitedRenewalCardReplacementOrderId } from "@deskohub/workspace-domain/features/account/renewal-card-replacement";
import { getProviderOrderAbandonment } from "@deskohub/workspace-domain/features/checkout/provider-order-abandonment";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { appendVercelPreviewProtectionBypass } from "@deskohub/workspace-domain/shared/deployment/vercel-preview-protection-bypass";
import { Context, Data, Duration, Effect, Layer, Match, Result } from "effect";
import type { CustomerCardEnrollmentRow } from "../../../../db/schema";
import { deploymentStageConfig } from "../../../../shared/deployment/deployment-stage.config";
import {
  vercelPreviewProtectionBypassSecretConfig,
  workspaceCallbackOriginConfig,
} from "../../../../shared/deployment/workspace-url.config";
import { nexiCurrencyOverride } from "../../../checkout/backend/payment/nexi-currency";
import { getNexiRequestTimeoutMilliseconds } from "../../../checkout/backend/payment/nexi-request-timeout";
import { newUnlimitedRenewalContract } from "../../../passes/backend/unlimited-renewal-contract";
import type {
  SavedCardEnrollmentOutcome,
  SavedCardView,
} from "../../saved-cards";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "../customer-account-sections";
import {
  SavedCardContractRepository,
  type SavedCardEnrollmentKey,
} from "./saved-card-contract.repository";
import { getSavedCardCustomerReference } from "./saved-card-customer-reference";

/**
 * Why a saved-card operation failed:
 *
 * - `unavailable`: Nexi, the database, or the deployment's configuration
 *   didn't answer usefully; a retry may succeed.
 * - `card_failed`: Nexi refused to open the hosted card verification.
 * - `enrollment_limit`: the account started too many card verifications that
 *   Nexi hasn't settled yet.
 * - `enrollment_unresolved`: a card verification Nexi hasn't settled could
 *   still create a card, so account deletion has to wait for it.
 */
export class SavedCardError extends Data.TaggedError("SavedCardError")<{
  readonly code:
    | "unavailable"
    | "card_failed"
    | "enrollment_limit"
    | "enrollment_unresolved";
  readonly cause?: unknown;
}> {}

/**
 * An earlier call with the same `requestId` already created its card
 * verification: it is stored, or Nexi holds its order. Only that call's answer
 * carried the hosted page, so the customer starts again with a new request.
 */
export class SavedCardEnrollmentRepeatedError extends Data.TaggedError(
  "SavedCardEnrollmentRepeatedError"
) {}

/** Where Nexi notifies Workspace about card enrollments. */
export const savedCardNotificationPath = "/api/webhooks/nexi/cards";

/** The account billing route a hosted card verification returns to. */
export const savedCardReturnPath = (locale: string, orderId: string) =>
  `/${locale}/account/billing/cards/return/${orderId}`;

/** The account billing route a cancelled hosted card verification opens. */
export const savedCardCancelPath = (locale: string, orderId: string) =>
  `/${locale}/account/billing/cards/cancel/${orderId}`;

export type SavedCardReturnTarget = "native-app" | "web-app";

/**
 * At most this many enrollments may be pending within the abandonment
 * window, and a card listing reconciles at most this many.
 */
const pendingEnrollmentLimit = 8;

/**
 * How long an enrollment whose card verification shows activity but no
 * outcome, or an authorization without a listed contract, stays pending
 * before it is settled as failed. Measured from the enrollment's start.
 */
const enrollmentResolutionWindow = { hours: 2 } as const;

/** A card verification authorizes zero; it never charges the card. */
const verificationAmount = "0";

const authorizedVerificationResults = new Set(["AUTHORIZED", "EXECUTED"]);

const cancelledVerificationResults = new Set([
  "CANCELED",
  "CANCELLED",
  "VOIDED",
]);

const failedVerificationResults = new Set([
  "DECLINED",
  "DENIED",
  "DENIED_BY_RISK",
  "THREEDS_FAILED",
  "FAILED",
  "EXPIRED",
  "TIMEOUT",
  "TIMED_OUT",
]);

const unavailable = (cause: unknown) =>
  new SavedCardError({ code: "unavailable", cause });

/**
 * A hosted page Nexi refused definitively is `card_failed`; any other
 * failure, including every failed read or deactivation, is `unavailable`.
 */
const fromHostedPageFailure = (cause: ExternalAPIError | NetworkError) =>
  isNexiRequestRejection(cause)
    ? new SavedCardError({ code: "card_failed", cause })
    : unavailable(cause);

const isNotFound = Match.type<ExternalAPIError | NetworkError>().pipe(
  Match.tagsExhaustive({
    ExternalAPIError: ({ statusCode }) => statusCode === 404,
    NetworkError: () => false,
  })
);

const sha256Hex = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const matchesDigest = (presentedToken: string, storedDigest: string) => {
  const presented = Buffer.from(sha256Hex(presentedToken));
  const stored = Buffer.from(storedDigest);
  return (
    presented.length === stored.length && timingSafeEqual(presented, stored)
  );
};

const randomHex = () => randomUUID().replaceAll("-", "");

/** A Nexi order id for 48 bits of `hex`: 18 characters, Nexi's limit. */
const enrollmentOrderId = (replacement: boolean, hex: string) =>
  NexiOrderIdSchema.make(
    `${replacement ? "dhswap" : "dhcard"}${hex.slice(0, 12)}`
  );

/**
 * The same request of the same account always names the same order, so a
 * repeated start can look for it, stored or at Nexi.
 */
const requestHex = (
  accountId: CustomerAccountId,
  requestId: string,
  renewalOrderId: OrderId | undefined
) => sha256Hex(JSON.stringify([accountId, requestId, renewalOrderId ?? null]));

/** A fresh Nexi contract id, well inside Nexi's 18-character limit. */
const newContractId = () =>
  NexiContractIdSchema.make(
    `dh${BigInt(`0x${randomHex()}`).toString(36).padStart(25, "0").slice(0, 12)}`
  );

const newCorrelationId = () => NexiCorrelationIdSchema.make(randomUUID());

/** The hosted page's return, cancel, and notification URLs. */
const enrollmentCallbackUrls = Effect.fn(
  "SavedCardService.enrollmentCallbackUrls"
)(function* (
  locale: SupportedLocale,
  orderId: NexiOrderId,
  returnTarget?: SavedCardReturnTarget
) {
  const origin = yield* workspaceCallbackOriginConfig;
  const bypassSecret = yield* vercelPreviewProtectionBypassSecretConfig;
  const callbackUrl = (path: string, target?: SavedCardReturnTarget) => {
    const url = new URL(path, origin);
    if (target) url.searchParams.set("returnTarget", target);
    appendVercelPreviewProtectionBypass(url, bypassSecret);
    return url.toString();
  };
  return {
    resultUrl: callbackUrl(savedCardReturnPath(locale, orderId), returnTarget),
    cancelUrl: callbackUrl(savedCardCancelPath(locale, orderId), returnTarget),
    notificationUrl: callbackUrl(savedCardNotificationPath),
  };
});

/** What Nexi's order says about an enrollment's card verification. */
export type EnrollmentVerdict =
  | { readonly kind: "authorized" }
  | {
      readonly kind: "settled";
      readonly state: "cancelled" | "failed";
      readonly failureCode: string;
    }
  | { readonly kind: "unresolved" };

const verificationsOf = (order: NexiOrder) =>
  order.operations.filter(
    (operation) =>
      operation.operationType === "CARD_VERIFICATION" &&
      (operation.orderId ?? order.orderId) === order.orderId
  );

const verificationResult = (operation: NexiOperation) =>
  operation.operationResult?.trim().toUpperCase() ?? "";

const isAuthorizedVerification = (operation: NexiOperation) =>
  authorizedVerificationResults.has(verificationResult(operation)) &&
  operation.amount === verificationAmount;

const terminalVerificationState = (
  operation: NexiOperation
): "cancelled" | "failed" | undefined => {
  const result = verificationResult(operation);
  if (cancelledVerificationResults.has(result)) return "cancelled";
  if (failedVerificationResults.has(result)) return "failed";
  return undefined;
};

/** Whether the enrollment has run past its resolution window. */
export const isPastEnrollmentResolutionWindow = (
  startedAt: Temporal.Instant,
  checkedAt: Temporal.Instant
) =>
  Temporal.Instant.compare(
    checkedAt,
    startedAt.add(enrollmentResolutionWindow)
  ) >= 0;

type SettledVerdict = Extract<EnrollmentVerdict, { kind: "settled" }>;
type InconclusiveVerdict = Exclude<EnrollmentVerdict, { kind: "authorized" }>;

const unresolvedVerdict: InconclusiveVerdict = { kind: "unresolved" };

const abandonedVerdict: SettledVerdict = {
  kind: "settled",
  state: "failed",
  failureCode: "enrollment.abandoned",
};

const expiredVerdict: SettledVerdict = {
  kind: "settled",
  state: "failed",
  failureCode: "enrollment.unresolved",
};

const unresolvedUnlessExpired = (
  startedAt: Temporal.Instant,
  checkedAt: Temporal.Instant
): InconclusiveVerdict =>
  isPastEnrollmentResolutionWindow(startedAt, checkedAt)
    ? expiredVerdict
    : unresolvedVerdict;

/** The verdict on an order without an authorized or terminal verification. */
const inactivityVerdict = (
  order: NexiOrder | null,
  startedAt: Temporal.Instant,
  checkedAt: Temporal.Instant
): EnrollmentVerdict => {
  const abandonment = getProviderOrderAbandonment({
    checkedAt,
    providerOrderCreatedAt: startedAt,
    order: {
      operationCount: order?.operations.length ?? 0,
      authorizedAmount: order?.authorizedAmount,
      capturedAmount: order?.capturedAmount,
    },
  });
  return Match.value(abandonment).pipe(
    Match.discriminatorsExhaustive("state")({
      abandoned: () => abandonedVerdict,
      deferred: () => unresolvedVerdict,
      not_empty: () => unresolvedUnlessExpired(startedAt, checkedAt),
    })
  );
};

/**
 * Settles an enrollment from its Nexi order, null when Nexi doesn't know the
 * order:
 *
 * - An authorized zero-amount verification is `authorized`; the caller
 *   confirms it once Nexi lists the contract.
 * - A terminal verification result settles it.
 * - An order with no payment activity is abandoned once the checkout's
 *   hosted-page abandonment window has passed, because Nexi's hosted page
 *   documents no expiry.
 * - Activity without an outcome settles as failed once the resolution window
 *   has passed. Until then it is unresolved: the hosted page may complete.
 */
export const evaluateEnrollmentOrder = (
  order: NexiOrder | null,
  startedAt: Temporal.Instant,
  checkedAt: Temporal.Instant
): EnrollmentVerdict => {
  const verifications = order ? verificationsOf(order) : [];
  if (verifications.some(isAuthorizedVerification)) {
    return { kind: "authorized" };
  }
  const terminal = verifications
    .map(terminalVerificationState)
    .find((state) => state !== undefined);
  if (terminal) {
    return {
      kind: "settled",
      state: terminal,
      failureCode: `enrollment.provider_${terminal}`,
    };
  }
  return inactivityVerdict(order, startedAt, checkedAt);
};

const enrollmentKey = (
  enrollment: CustomerCardEnrollmentRow
): SavedCardEnrollmentKey => ({
  orderId: enrollment.orderId,
  customerAccountId: enrollment.customerAccountId,
});

const toView = (contract: NexiCardContract): SavedCardView => ({
  contractId: contract.contractId,
  ...(contract.circuit && { circuit: contract.circuit }),
  ...(contract.maskedInstrumentSuffix && {
    suffix: contract.maskedInstrumentSuffix,
  }),
});

type SavedCardFailure = SavedCardError | CustomerAccountAccessError;

type StartedEnrollment = {
  readonly hostedPage: string;
  readonly orderId: NexiOrderId;
};

interface ISavedCardService {
  /**
   * Starts a card enrollment: a zero-amount Nexi card verification that
   * creates a contract bound to the account's customer reference, and
   * returns the hosted page to send the customer to. Fails
   * `enrollment_limit` while the account has too many recent enrollments
   * pending.
   */
  readonly startEnrollment: (
    accountId: CustomerAccountId,
    locale: SupportedLocale,
    renewalOrderId?: OrderId,
    returnTarget?: SavedCardReturnTarget
  ) => Effect.Effect<StartedEnrollment, SavedCardFailure>;
  /**
   * `startEnrollment` for a caller that names its request: a retried or
   * doubled call never opens a second enrollment. It asks Nexi about the
   * request's order first and creates one only when Nexi has none. It fails
   * as repeated when the order exists, and as `unavailable`, creating
   * nothing, when Nexi doesn't say.
   */
  readonly startEnrollmentOnce: (
    accountId: CustomerAccountId,
    locale: SupportedLocale,
    requestId: string,
    renewalOrderId?: OrderId
  ) => Effect.Effect<
    StartedEnrollment,
    SavedCardFailure | SavedCardEnrollmentRepeatedError
  >;
  /**
   * Checks an enrollment the customer returned from. Another account's order
   * reads `not_found`, like an unknown one. An enrollment that isn't
   * confirmed is checked with Nexi again, so a late success still saves the
   * card.
   */
  readonly verifyEnrollment: (
    accountId: CustomerAccountId,
    orderId: NexiOrderId
  ) => Effect.Effect<SavedCardEnrollmentOutcome, SavedCardFailure>;
  /**
   * Like `verifyEnrollment` for a customer who cancelled on the hosted page:
   * an enrollment Nexi hasn't settled stays pending, since the hosted page
   * may still complete, and reads `cancelled`.
   */
  readonly cancelEnrollment: (
    accountId: CustomerAccountId,
    orderId: NexiOrderId
  ) => Effect.Effect<SavedCardEnrollmentOutcome, SavedCardFailure>;
  /**
   * Checks an enrollment Nexi notified about. The notification's security
   * token must match the one stored for the order; a missing or different
   * token reads `not_found` before anything is changed or sent to Nexi.
   */
  readonly reconcileEnrollmentByOrderId: (
    orderId: NexiOrderId,
    presentedSecurityToken: string | undefined
  ) => Effect.Effect<SavedCardEnrollmentOutcome, SavedCardFailure>;
  /**
   * The account's saved cards as Nexi lists them. An account with no pending
   * enrollment and no saved card reads empty without locking or calling Nexi.
   * Otherwise it first reconciles the oldest pending enrollments, a bounded
   * number, and drops local cards Nexi no longer lists. Any failure fails the
   * listing, so an outage never reads as an empty list.
   */
  readonly listCards: (
    accountId: CustomerAccountId
  ) => Effect.Effect<readonly SavedCardView[], SavedCardFailure>;
  /** Deactivates the account's card at Nexi and removes it. */
  readonly removeCard: (
    accountId: CustomerAccountId,
    contractId: NexiContractId
  ) => Effect.Effect<void, SavedCardFailure>;
  /**
   * Account deletion's check before it marks the held account: every pending
   * enrollment is settled with Nexi, and one Nexi hasn't settled fails
   * `enrollment_unresolved`, so the customer isn't left half deleted. An
   * account that never started an enrollment reaches no provider.
   */
  readonly prepareDeletion: Effect.Effect<
    void,
    SavedCardError,
    HeldCustomerAccount
  >;
  /**
   * Account deletion's step after the point-of-sale expiry: deactivates
   * every card contract of the held account at Nexi. A contract Nexi still
   * lists afterwards fails it retryably.
   */
  readonly deactivateAllForDeletion: Effect.Effect<
    void,
    SavedCardError,
    HeldCustomerAccount
  >;
}

const makeSavedCardService = Effect.gen(function* () {
  const nexi = yield* NexiService;
  const repository = yield* SavedCardContractRepository;
  const sections = yield* CustomerAccountSections;
  const requestTimeout = Duration.millis(
    getNexiRequestTimeoutMilliseconds(
      yield* deploymentStageConfig.pipe(Effect.orDie)
    )
  );
  // Two Nexi requests' worth of time bounds the provider work a customer
  // request does while it holds the account lock.
  const providerDeadline = Duration.times(requestTimeout, 2);

  const stored = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.mapError(unavailable));

  /** Runs customer work in the account's section, within the deadline. */
  const inSection = <A, E>(
    accountId: CustomerAccountId,
    work: Effect.Effect<A, E>
  ) =>
    sections.withActiveAccount(
      accountId,
      work.pipe(
        Effect.timeoutOrElse({
          duration: providerDeadline,
          orElse: () => Effect.fail(unavailable("provider_deadline")),
        })
      ),
      { recheck: "active" }
    );

  /** Nexi's card contracts under a customer reference; none when it has none. */
  const listProviderContracts = (customerId: NexiCustomerReference) =>
    nexi
      .listCustomerContracts({ customerId, correlationId: newCorrelationId() })
      .pipe(
        Effect.catchIf(isNotFound, () =>
          Effect.succeed<readonly NexiCardContract[]>([])
        ),
        Effect.mapError(unavailable)
      );

  const readEnrollmentOrder = (orderId: NexiOrderId) =>
    nexi.getOrder({ orderId, correlationId: newCorrelationId() }).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
      Effect.mapError(unavailable),
      Effect.filterOrFail(
        (order) => order === null || order.orderId === orderId,
        () => unavailable("order_mismatch")
      )
    );

  /**
   * Fails unless Nexi says now that it has no such order. Its retries get one
   * request's time, which leaves a creation after it a whole request.
   */
  const requireUnknownOrder = (orderId: NexiOrderId) =>
    readEnrollmentOrder(orderId).pipe(
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () => Effect.fail(unavailable("order_lookup_deadline")),
      }),
      Effect.filterOrFail(
        (order) => order === null,
        () => new SavedCardEnrollmentRepeatedError()
      )
    );

  const saveConfirmedContract = (
    enrollment: CustomerCardEnrollmentRow,
    contract: NexiCardContract
  ) =>
    Effect.andThen(
      stored(
        repository.saveActiveContract({
          customerAccountId: enrollment.customerAccountId,
          providerCustomerId: enrollment.providerCustomerId,
          providerContractId: enrollment.providerContractId,
          displayCircuit: contract.circuit,
          displaySuffix: contract.maskedInstrumentSuffix,
        })
      ),
      stored(repository.confirmEnrollment(enrollmentKey(enrollment)))
    ).pipe(Effect.as("confirmed" as const));

  /** Closes a pending enrollment with a settled verdict, once. */
  const closePending = (
    enrollment: CustomerCardEnrollmentRow,
    settled: SettledVerdict
  ): Effect.Effect<SavedCardEnrollmentOutcome, SavedCardError> =>
    enrollment.state === "pending"
      ? stored(
          repository.closeEnrollment({
            ...enrollmentKey(enrollment),
            state: settled.state,
            failureCode: settled.failureCode,
          })
        ).pipe(Effect.as(settled.state))
      : Effect.succeed(enrollment.state);

  /**
   * Applies Nexi's answer to an enrollment: an authorized verification whose
   * CIT contract Nexi lists confirms it from any state, and a settled
   * verdict closes a pending one. Anything else keeps the local state.
   */
  const applyVerdict = (
    enrollment: CustomerCardEnrollmentRow,
    order: NexiOrder | null,
    contracts: readonly NexiCardContract[],
    checkedAt: Temporal.Instant
  ): Effect.Effect<SavedCardEnrollmentOutcome, SavedCardError> => {
    const verdict = evaluateEnrollmentOrder(
      order,
      enrollment.createdAt,
      checkedAt
    );
    const replacement = isUnlimitedRenewalCardReplacementOrderId(
      enrollment.orderId
    );
    const contract = contracts.find(
      (entry) =>
        entry.contractId === enrollment.providerContractId &&
        entry.contractType === (replacement ? "MIT_SCHEDULED" : "CIT")
    );
    const applyInconclusive = (inconclusive: InconclusiveVerdict) =>
      Match.value(inconclusive).pipe(
        Match.discriminatorsExhaustive("kind")({
          settled: (settled) => closePending(enrollment, settled),
          unresolved: () => Effect.succeed(enrollment.state),
        })
      );
    return Match.value(verdict).pipe(
      Match.discriminatorsExhaustive("kind")({
        authorized: () => {
          if (!contract)
            return applyInconclusive(
              unresolvedUnlessExpired(enrollment.createdAt, checkedAt)
            );
          if (!replacement) return saveConfirmedContract(enrollment, contract);
          return Effect.gen(function* () {
            const prior = yield* stored(
              repository.activateReplacement(enrollment)
            );
            // An obsolete verification must never displace a later card.
            const unused = prior ?? contract.contractId;
            yield* nexi
              .deactivateContract({
                contractId: unused,
                correlationId: newCorrelationId(),
              })
              .pipe(
                Effect.catch(() =>
                  Effect.logWarning(
                    "Unused renewal contract deactivation unconfirmed",
                    { code: "renewal.card-deactivation-unconfirmed" }
                  )
                )
              );
            if (!prior)
              return yield* closePending(enrollment, {
                kind: "settled",
                state: "failed",
                failureCode: "renewal.superseded",
              });
            return "confirmed" as const;
          });
        },
        settled: applyInconclusive,
        unresolved: applyInconclusive,
      })
    );
  };

  /**
   * Reads the enrollments' orders and the customer's contracts from Nexi
   * concurrently, then applies each answer. Run it in the account's section.
   * Every read is attempted; a failed one fails the whole reconciliation
   * after `onAttempted` has run for every enrollment.
   */
  const reconcile = Effect.fn("SavedCardService.reconcile")(function* (
    customerId: NexiCustomerReference,
    enrollments: readonly CustomerCardEnrollmentRow[],
    onAttempted: (
      enrollment: CustomerCardEnrollmentRow
    ) => Effect.Effect<void, SavedCardError> = () => Effect.void
  ) {
    const [orders, contracts] = yield* Effect.all(
      [
        Effect.forEach(
          enrollments,
          (enrollment) =>
            Effect.result(readEnrollmentOrder(enrollment.orderId)),
          { concurrency: "unbounded" }
        ),
        listProviderContracts(customerId),
      ],
      { concurrency: 2 }
    );
    yield* Effect.forEach(enrollments, onAttempted, { discard: true });
    const checkedAt = Temporal.Now.instant();
    const outcomes: SavedCardEnrollmentOutcome[] = [];
    for (const [index, enrollment] of enrollments.entries()) {
      const order = orders[index];
      if (!order || Result.isFailure(order)) {
        return yield* order ? order.failure : unavailable("order_missing");
      }
      outcomes.push(
        yield* applyVerdict(enrollment, order.success, contracts, checkedAt)
      );
    }
    return { outcomes, contracts };
  });

  /**
   * The account's enrollment with the order id, checked with Nexi unless it
   * is confirmed. Run it in the account's section.
   */
  const settleOwnEnrollment = Effect.fn("SavedCardService.settleOwnEnrollment")(
    function* (accountId: CustomerAccountId, orderId: NexiOrderId) {
      const enrollment = yield* stored(
        repository.findEnrollmentByOrderId(orderId)
      );
      if (enrollment?.customerAccountId !== accountId) {
        return "not_found" as const;
      }
      if (enrollment.state === "confirmed") return "confirmed" as const;
      const { outcomes } = yield* reconcile(enrollment.providerCustomerId, [
        enrollment,
      ]);
      return outcomes[0] ?? enrollment.state;
    }
  );

  /**
   * Opens the card verification `orderHex` names and stores its enrollment,
   * once `requireUnopened` allows its order. Run it in the account's section.
   */
  const openEnrollment = Effect.fn("SavedCardService.openEnrollment")(
    function* <E>(
      accountId: CustomerAccountId,
      locale: SupportedLocale,
      orderHex: string,
      requireUnopened: (orderId: NexiOrderId) => Effect.Effect<unknown, E>,
      renewalOrderId?: OrderId,
      returnTarget?: SavedCardReturnTarget
    ) {
      const pending = yield* stored(
        repository.countRecentPendingEnrollments(accountId)
      );
      if (pending >= pendingEnrollmentLimit) {
        return yield* new SavedCardError({ code: "enrollment_limit" });
      }
      const customerReference = getSavedCardCustomerReference(accountId);
      const existing = renewalOrderId
        ? yield* stored(repository.renewalContract(accountId, renewalOrderId))
        : undefined;
      if (renewalOrderId && !existing)
        return yield* unavailable("renewal_unavailable");
      const orderId = enrollmentOrderId(Boolean(existing), orderHex);
      const requireRenewalContract = existing
        ? listProviderContracts(customerReference).pipe(
            Effect.filterOrFail(
              (contracts) =>
                contracts.some(
                  (c) =>
                    c.contractId === existing &&
                    c.contractType === "MIT_SCHEDULED"
                ),
              () => unavailable("renewal_contract_unavailable")
            )
          )
        : Effect.void;
      yield* Effect.all([requireUnopened(orderId), requireRenewalContract], {
        concurrency: 2,
        discard: true,
      });
      const scheduled = existing
        ? newUnlimitedRenewalContract(accountId, "replacement")
        : undefined;
      const contractId = scheduled?.contractId ?? newContractId();
      const enrollment = scheduled
        ? { scheduledContractEnrollment: scheduled }
        : {
            contract: {
              action: "CONTRACT_CREATION" as const,
              customerReference,
              contractId,
              contractType: "CIT" as const,
            },
          };
      const urls = yield* stored(
        enrollmentCallbackUrls(locale, orderId, returnTarget)
      );
      const currency = (yield* nexiCurrencyOverride) ?? "CZK";
      // Hosted page creation has no idempotency key, so it is sent once
      // for an order Nexi doesn't have: a fresh one, or one it was just
      // asked about. The enrollment is stored only once Nexi returned the
      // page. Without that answer Nexi may hold an order that isn't stored,
      // but nobody received its page to complete.
      const page = yield* nexi
        .createHostedPaymentPage({
          orderId,
          correlationId: newCorrelationId(),
          amount: verificationAmount,
          currency,
          locale,
          ...urls,
          ...enrollment,
        })
        .pipe(Effect.mapError(fromHostedPageFailure));
      yield* stored(
        repository.createEnrollment({
          customerAccountId: accountId,
          orderId,
          providerCustomerId: customerReference,
          providerContractId: contractId,
          ...(existing &&
            renewalOrderId && {
              replacement: {
                contractId: existing,
                orderId: renewalOrderId,
              },
            }),
          securityTokenDigest: sha256Hex(page.securityToken),
        })
      );
      return { hostedPage: page.hostedPage, orderId };
    }
  );

  const startEnrollment = Effect.fn("SavedCardService.startEnrollment")(
    (
      accountId: CustomerAccountId,
      locale: SupportedLocale,
      renewalOrderId?: OrderId,
      returnTarget?: SavedCardReturnTarget
    ) =>
      inSection(
        accountId,
        openEnrollment(
          accountId,
          locale,
          randomHex(),
          () => Effect.void,
          renewalOrderId,
          returnTarget
        )
      )
  );

  const startEnrollmentOnce = Effect.fn("SavedCardService.startEnrollmentOnce")(
    (
      accountId: CustomerAccountId,
      locale: SupportedLocale,
      requestId: string,
      renewalOrderId?: OrderId
    ) =>
      inSection(
        accountId,
        Effect.gen(function* () {
          const orderHex = requestHex(accountId, requestId, renewalOrderId);
          // The account's lock is held, so a doubled call reads what the
          // first one stored.
          const started = yield* stored(
            repository.findEnrollmentByOrderId(
              enrollmentOrderId(renewalOrderId !== undefined, orderHex)
            )
          );
          if (started) return yield* new SavedCardEnrollmentRepeatedError();
          return yield* openEnrollment(
            accountId,
            locale,
            orderHex,
            requireUnknownOrder,
            renewalOrderId
          );
        })
      )
  );

  const verifyEnrollment = Effect.fn("SavedCardService.verifyEnrollment")(
    (accountId: CustomerAccountId, orderId: NexiOrderId) =>
      inSection(accountId, settleOwnEnrollment(accountId, orderId))
  );

  const cancelEnrollment = Effect.fn("SavedCardService.cancelEnrollment")(
    (accountId: CustomerAccountId, orderId: NexiOrderId) =>
      inSection(
        accountId,
        Effect.gen(function* () {
          const outcome = yield* settleOwnEnrollment(accountId, orderId);
          if (outcome !== "pending") return outcome;
          if (isUnlimitedRenewalCardReplacementOrderId(orderId)) {
            yield* stored(
              repository.closeEnrollment({
                customerAccountId: accountId,
                orderId,
                state: "cancelled",
                failureCode: "renewal.change_cancelled",
              })
            );
          }
          return "cancelled" as const;
        })
      )
  );

  const reconcileEnrollmentByOrderId = Effect.fn(
    "SavedCardService.reconcileEnrollmentByOrderId"
  )(function* (
    orderId: NexiOrderId,
    presentedSecurityToken: string | undefined
  ) {
    if (!presentedSecurityToken) return "not_found" as const;
    const enrollment = yield* stored(
      repository.findEnrollmentByOrderId(orderId)
    );
    if (
      !enrollment ||
      !matchesDigest(presentedSecurityToken, enrollment.securityTokenDigest)
    ) {
      return "not_found" as const;
    }
    return yield* verifyEnrollment(enrollment.customerAccountId, orderId);
  });

  /** The account's pending enrollments, oldest attempt first. */
  const listPendingEnrollments = (accountId: CustomerAccountId) =>
    stored(repository.listEnrollments(accountId)).pipe(
      Effect.map((enrollments) =>
        enrollments.filter((enrollment) => enrollment.state === "pending")
      )
    );

  /** Whether the account has neither a pending enrollment nor a saved card. */
  const hasNoCardState = (accountId: CustomerAccountId) =>
    Effect.all([
      listPendingEnrollments(accountId),
      stored(repository.listActiveContracts(accountId)),
    ]).pipe(
      Effect.map(
        ([pending, active]) => pending.length === 0 && active.length === 0
      )
    );

  /** Drops the local cards Nexi no longer lists and shows the others. */
  const toListedViews = Effect.fn("SavedCardService.toListedViews")(function* (
    accountId: CustomerAccountId,
    contracts: readonly NexiCardContract[]
  ) {
    const listed = new Map(
      contracts
        .filter((contract) => contract.contractType === "CIT")
        .map((contract) => [contract.contractId, contract])
    );
    const views: SavedCardView[] = [];
    for (const row of yield* stored(
      repository.listActiveContracts(accountId)
    )) {
      const contract = listed.get(row.providerContractId);
      if (contract) {
        views.push(toView(contract));
        continue;
      }
      yield* stored(
        repository.markContractRemoved({
          customerAccountId: accountId,
          providerContractId: row.providerContractId,
        })
      );
    }
    return views;
  });

  /**
   * Reconciles the oldest pending enrollments, a bounded number per listing,
   * then shows the cards. Every attempt records itself, even a failed one,
   * so the next listing starts past it and no enrollment starves the others.
   */
  const listHeldCards = Effect.fn("SavedCardService.listHeldCards")(function* (
    accountId: CustomerAccountId
  ) {
    const pending = (yield* listPendingEnrollments(accountId)).slice(
      0,
      pendingEnrollmentLimit
    );
    const { contracts } = yield* reconcile(
      getSavedCardCustomerReference(accountId),
      pending,
      (enrollment) =>
        stored(repository.touchEnrollment(enrollmentKey(enrollment)))
    );
    return yield* toListedViews(accountId, contracts);
  });

  const listCards = Effect.fn("SavedCardService.listCards")(function* (
    accountId: CustomerAccountId
  ) {
    if (yield* hasNoCardState(accountId)) return [];
    return yield* inSection(accountId, listHeldCards(accountId));
  });

  /**
   * Asks Nexi to deactivate each contract and returns what it still lists
   * afterwards. A deactivation's own answer is uncertain (a lost success
   * reads 404 on retry, a repeat may be refused), so the listing settles it.
   */
  const deactivateAndRelist = Effect.fn("SavedCardService.deactivateAndRelist")(
    function* (
      customerId: NexiCustomerReference,
      contractIds: Iterable<NexiContractId>
    ) {
      for (const contractId of contractIds) {
        yield* nexi
          .deactivateContract({ contractId, correlationId: newCorrelationId() })
          .pipe(
            Effect.catchIf(isNotFound, () => Effect.void),
            Effect.tapError(() =>
              Effect.logWarning(
                "Nexi card contract deactivation failed; the contract list settles it.",
                { code: "saved-card.deactivation-uncertain" }
              )
            ),
            Effect.ignore
          );
      }
      return yield* listProviderContracts(customerId);
    }
  );

  const removeCard = Effect.fn("SavedCardService.removeCard")(
    (accountId: CustomerAccountId, contractId: NexiContractId) =>
      inSection(
        accountId,
        Effect.gen(function* () {
          const key = {
            customerAccountId: accountId,
            providerContractId: contractId,
          };
          const row = yield* stored(repository.findContract(key));
          if (row?.state !== "active") return;
          const remaining = yield* deactivateAndRelist(row.providerCustomerId, [
            contractId,
          ]);
          if (
            remaining.some((contract) => contract.contractId === contractId)
          ) {
            return yield* unavailable("contract_deactivation_unconfirmed");
          }
          yield* stored(repository.markContractRemoved(key));
        })
      )
  );

  const prepareDeletion = Effect.gen(function* () {
    const { accountId } = yield* HeldCustomerAccount;
    if (yield* hasNoCardState(accountId)) return;
    const { outcomes } = yield* reconcile(
      getSavedCardCustomerReference(accountId),
      yield* listPendingEnrollments(accountId)
    );
    if (outcomes.includes("pending")) {
      return yield* new SavedCardError({ code: "enrollment_unresolved" });
    }
  }).pipe(Effect.withSpan("SavedCardService.prepareDeletion"));

  const deactivateAllForDeletion = Effect.gen(function* () {
    const { accountId } = yield* HeldCustomerAccount;
    const [enrollments, active] = yield* Effect.all([
      stored(repository.listEnrollments(accountId)),
      stored(repository.listActiveContracts(accountId)),
    ]);
    // Contracts exist only through enrollments bound to the account's
    // reference, so an account that never enrolled has none at Nexi.
    if (
      enrollments.length === 0 &&
      active.length === 0 &&
      !(yield* stored(repository.hasRenewalContracts(accountId)))
    )
      return;
    const customerId = getSavedCardCustomerReference(accountId);
    const listed = yield* listProviderContracts(customerId);
    const known = new Set<NexiContractId>([
      ...listed.map((contract) => contract.contractId),
      ...active.map((row) => row.providerContractId),
      ...enrollments
        .filter((enrollment) => enrollment.state === "confirmed")
        .map((enrollment) => enrollment.providerContractId),
    ]);
    if (known.size === 0) return;
    // The tombstone marks the local cards removed once nothing remains.
    if ((yield* deactivateAndRelist(customerId, known)).length > 0) {
      return yield* unavailable("contract_deactivation_unconfirmed");
    }
  }).pipe(Effect.withSpan("SavedCardService.deactivateAllForDeletion"));

  return {
    startEnrollment,
    startEnrollmentOnce,
    verifyEnrollment,
    cancelEnrollment,
    reconcileEnrollmentByOrderId,
    listCards,
    removeCard,
    prepareDeletion,
    deactivateAllForDeletion,
  } satisfies ISavedCardService;
});

/**
 * Saved payment cards: Nexi card contracts created by a zero-amount hosted
 * card verification and bound to the account's opaque customer reference.
 * Workspace stores only contract and order references, masked display facts,
 * and a digest of each hosted page's security token.
 *
 * Every customer operation runs in the account's section with the `active`
 * recheck, so a deletion that marked the account blocks new enrollments,
 * listings, reconciliations, and removals. Their provider work under the
 * lock is bounded by a deadline. Deletion's own steps run in deletion's
 * section without one.
 */
export class SavedCardService extends Context.Service<
  SavedCardService,
  ISavedCardService
>()("@deskohub-workspace/account/SavedCardService") {
  static Default = Layer.effect(this, makeSavedCardService);
}
