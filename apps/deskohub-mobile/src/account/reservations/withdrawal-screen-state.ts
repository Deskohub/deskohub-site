import type {
  CustomerReservationOrderId,
  CustomerWithdrawalNameRequired,
  CustomerWithdrawalQuote,
  CustomerWithdrawalReceipt,
  CustomerWithdrawalRefundChanged,
  CustomerWithdrawalRefused,
  CustomerWithdrawalRefusedReason,
  WithdrawFromCustomerReservation,
} from "@deskohub/workspace-customer-api";
import { Cause, Data, Effect, Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { CustomerApi } from "../../customer-api/customer-api.service";
import { customerDataRuntime } from "../../customer-api/customer-data-runtime";
import {
  customerRead,
  customerWrite,
  refreshAfterWrite,
  whenUnclear,
  whenWriteMayHaveApplied,
} from "../../customer-api/customer-request";
import {
  type CustomerRequestFailure,
  CustomerViewError,
  toCustomerViewError,
  uncheckedReasonOf,
} from "../../customer-api/customer-view-error";
import type { AppLocale } from "../../i18n/app-locale";
import { orderChanged, orderStatusAtoms } from "./order-status-state";
import { reservationHistoryAtom } from "./reservations-list-state";

/**
 * GET /reservations/:orderId/withdrawal in the app's language. Keyed by
 * "<orderId> <locale>", so each order and language reads once.
 */
export const withdrawalQuoteAtom = Atom.family((key: string) => {
  const [orderId, locale] = key.split(" ") as [
    CustomerReservationOrderId,
    AppLocale,
  ];
  return customerDataRuntime.atom(readWithdrawalQuote(orderId, locale));
});

const readWithdrawalQuote = (
  orderId: CustomerReservationOrderId,
  locale: AppLocale
) =>
  Effect.service(CustomerApi).pipe(
    Effect.flatMap((api) =>
      api.reservations.getWithdrawalQuote({
        params: { orderId },
        query: { locale },
      })
    ),
    customerRead({ accountRead: false })
  );

export const withdrawalQuoteKey = (
  orderId: CustomerReservationOrderId,
  locale: AppLocale
) => `${orderId} ${locale}`;

/** What confirming a withdrawal came to, as far as anyone knows. */
export type WithdrawalOutcome = Data.TaggedEnum<{
  /** The server answered with the receipt. */
  Received: { readonly receipt: CustomerWithdrawalReceipt };
  /** The answer was unclear, but the order is withdrawn from: no receipt. */
  Recorded: Record<never, never>;
  /** The answer was unclear; the order can't be withdrawn from, for `reason`. */
  NotReceivedRefused: { readonly reason: CustomerWithdrawalRefusedReason };
  /**
   * The answer was unclear, and the check didn't find the withdrawal or
   * failed, maybe for a `reason`.
   */
  Unconfirmed: { readonly reason: Option.Option<CustomerViewError> };
}>;
export const WithdrawalOutcome = Data.taggedEnum<WithdrawalOutcome>();

/**
 * A withdrawal with an unclear answer, settled by the quote the order gives
 * now. A quote means only that nobody withdrew from the order yet: a request
 * still on its way can arrive after it. The withdrawal is never sent
 * again on its own, but the customer may: the server answers a repeat with
 * the withdrawal it holds.
 */
const settleWithdrawal = (
  orderId: CustomerReservationOrderId,
  locale: AppLocale
) =>
  readWithdrawalQuote(orderId, locale).pipe(
    Effect.as(WithdrawalOutcome.Unconfirmed({ reason: Option.none() })),
    Effect.catchTag("CustomerWithdrawalRefused", ({ reason }) =>
      Effect.succeed(
        reason === "already_withdrawn"
          ? WithdrawalOutcome.Recorded()
          : WithdrawalOutcome.NotReceivedRefused({ reason })
      )
    ),
    Effect.catch((failure) =>
      Effect.succeed(
        WithdrawalOutcome.Unconfirmed({ reason: uncheckedReasonOf(failure) })
      )
    )
  );

/**
 * POST /reservations/:orderId/withdrawal, the "Confirm withdrawal", one per
 * order. Once the server may hold the withdrawal, the list and the open
 * booking read again, so the screen the receipt closes to no longer offers it.
 */
export const withdrawAtom = Atom.family((orderId: CustomerReservationOrderId) =>
  customerDataRuntime.fn(
    (payload: typeof WithdrawFromCustomerReservation.Type, get) =>
      Effect.service(CustomerApi).pipe(
        Effect.flatMap((api) =>
          api.reservations.withdrawFromReservation({
            params: { orderId },
            payload,
          })
        ),
        customerWrite,
        Effect.map((receipt) => WithdrawalOutcome.Received({ receipt })),
        Effect.catchTags(
          whenUnclear(() => settleWithdrawal(orderId, payload.locale))
        ),
        refreshAfterWrite(get, [reservationHistoryAtom]),
        whenWriteMayHaveApplied(
          Effect.sync(() =>
            get.registry.update(orderStatusAtoms.focus(orderId), orderChanged)
          )
        )
      )
  )
);

/** Every failure the withdrawal's quote or submission can end in. */
export type WithdrawalFailure =
  | CustomerRequestFailure
  | CustomerWithdrawalRefused
  | CustomerWithdrawalNameRequired
  | CustomerWithdrawalRefundChanged;

/**
 * The statement's name line: the profile's name to confirm, or an input
 * when the Workspace doesn't know it, with whether to show its error.
 */
export type WithdrawalNameField =
  | { readonly kind: "known"; readonly name: string }
  | { readonly kind: "input"; readonly missing: boolean };

export type WithdrawalStatementQuote = {
  readonly quote: CustomerWithdrawalQuote;
  readonly refundChanged: boolean;
  /** The server asked for a name the quote doesn't lack; it keeps asking. */
  readonly nameRequired: boolean;
};

/** Why the statement is still open after a confirmation. */
export type WithdrawalConfirmationFailure = Data.TaggedEnum<{
  /** The request was refused or never left: nothing was recorded. */
  Failed: { readonly error: CustomerViewError };
  /** Nobody knows whether it was recorded, maybe for a `reason`. */
  Unconfirmed: { readonly reason: Option.Option<CustomerViewError> };
}>;
export const WithdrawalConfirmationFailure =
  Data.taggedEnum<WithdrawalConfirmationFailure>();

/** What the withdrawal screen shows. */
export type WithdrawalScreenState = Data.TaggedEnum<{
  /** The quote is on its way. */
  Loading: Record<never, never>;
  /** The quote didn't load; the screen offers to read it again. */
  QuoteFailed: { readonly error: CustomerViewError };
  /** The customer can't withdraw from the order online, for `reason`. */
  Refused: { readonly reason: CustomerWithdrawalRefusedReason };
  /** The answer was unclear; none was received and none can be, for `reason`. */
  NotReceived: { readonly reason: CustomerWithdrawalRefusedReason };
  /** The statement to confirm. */
  Statement: WithdrawalStatementQuote & {
    readonly name: WithdrawalNameField;
    /** The confirmation is on its way. */
    readonly pending: boolean;
    /** What came of the last confirmation, when it can be sent again. */
    readonly failure: Option.Option<WithdrawalConfirmationFailure>;
  };
  /** The withdrawal is recorded: its receipt replaces the statement. */
  Received: {
    readonly quote: CustomerWithdrawalQuote;
    readonly receipt: CustomerWithdrawalReceipt;
  };
  /** The withdrawal is recorded, but its receipt was lost on the way. */
  Recorded: { readonly quote: CustomerWithdrawalQuote };
}>;
export const WithdrawalScreenState = Data.taggedEnum<WithdrawalScreenState>();

type Failed =
  | {
      readonly kind: "refused";
      readonly reason: CustomerWithdrawalRefusedReason;
    }
  | { readonly kind: "name_required" }
  | {
      readonly kind: "refund_changed";
      readonly quote: CustomerWithdrawalRefundChanged["quote"];
    }
  | { readonly kind: "failed"; readonly error: CustomerViewError };

const failureOf = (cause: Cause.Cause<WithdrawalFailure>): Failed =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => ({ kind: "failed", error: CustomerViewError.Unexpected() }),
    onSome: (error): Failed => {
      switch (error._tag) {
        case "CustomerWithdrawalRefused":
          return { kind: "refused", reason: error.reason };
        case "CustomerWithdrawalNameRequired":
          return { kind: "name_required" };
        case "CustomerWithdrawalRefundChanged":
          return { kind: "refund_changed", quote: error.quote };
        default:
          return { kind: "failed", error: toCustomerViewError(error) };
      }
    },
  });

/**
 * The screen's state from the quote, the submission, and the name typed
 * into the fallback input. `nameAttempted` is whether the customer has
 * tried to confirm, so an empty input shows its error only after that.
 *
 * An order the account can't reach (not its own, or a function the
 * release withholds) reads as refused: it can't be withdrawn from online.
 */
export const withdrawalScreenState = ({
  quote,
  statementQuote,
  submission,
  typedName,
  nameAttempted,
}: {
  readonly quote: AsyncResult.AsyncResult<
    CustomerWithdrawalQuote,
    WithdrawalFailure
  >;
  readonly statementQuote: WithdrawalStatementQuote | undefined;
  readonly submission: AsyncResult.AsyncResult<
    WithdrawalOutcome,
    WithdrawalFailure
  >;
  readonly typedName: string;
  readonly nameAttempted: boolean;
}): WithdrawalScreenState => {
  const originalQuote =
    statementQuote ??
    (AsyncResult.isSuccess(quote)
      ? { quote: quote.value, refundChanged: false, nameRequired: false }
      : undefined);
  if (!originalQuote && AsyncResult.isFailure(quote)) {
    const failed = failureOf(quote.cause);
    if (failed.kind === "refused")
      return WithdrawalScreenState.Refused({ reason: failed.reason });
    if (failed.kind === "failed") {
      if (
        failed.error._tag === "NotFound" ||
        failed.error._tag === "FeatureUnavailable"
      )
        return WithdrawalScreenState.Refused({ reason: "not_withdrawable" });
      return WithdrawalScreenState.QuoteFailed({ error: failed.error });
    }
    return WithdrawalScreenState.QuoteFailed({
      error: CustomerViewError.Unexpected(),
    });
  }
  if (!originalQuote) return WithdrawalScreenState.Loading();
  const failure = AsyncResult.isFailure(submission)
    ? failureOf(submission.cause)
    : undefined;
  const current =
    failure?.kind === "refund_changed"
      ? {
          ...originalQuote,
          quote: { ...originalQuote.quote, ...failure.quote },
          refundChanged: true,
        }
      : originalQuote;

  const failed = submission.waiting ? undefined : failure;
  if (failed?.kind === "refused")
    return WithdrawalScreenState.Refused({ reason: failed.reason });
  const nameRequired = current.nameRequired || failed?.kind === "name_required";
  const name: WithdrawalNameField =
    current.quote.customerName !== null && !nameRequired
      ? { kind: "known", name: current.quote.customerName }
      : // A name the server asked for follows a confirmation, so the empty
        // input shows its error at once.
        { kind: "input", missing: nameAttempted && typedName.trim() === "" };
  const statement = (failure: Option.Option<WithdrawalConfirmationFailure>) =>
    WithdrawalScreenState.Statement({
      ...current,
      nameRequired,
      name,
      pending: submission.waiting,
      failure,
    });
  if (AsyncResult.isSuccess(submission) && !submission.waiting)
    return WithdrawalOutcome.$match(submission.value, {
      Received: ({ receipt }) =>
        WithdrawalScreenState.Received({ quote: current.quote, receipt }),
      Recorded: () => WithdrawalScreenState.Recorded({ quote: current.quote }),
      NotReceivedRefused: ({ reason }) =>
        WithdrawalScreenState.NotReceived({ reason }),
      Unconfirmed: ({ reason }) =>
        statement(
          Option.some(WithdrawalConfirmationFailure.Unconfirmed({ reason }))
        ),
    });
  return statement(
    failed?.kind === "failed"
      ? Option.some(
          WithdrawalConfirmationFailure.Failed({ error: failed.error })
        )
      : Option.none()
  );
};

/**
 * What "Confirm withdrawal" sends: the typed name when the statement asks
 * for one, or nothing while that input is empty (the input shows why).
 */
export const withdrawalSubmission = (
  name: WithdrawalNameField,
  typedName: string,
  locale: AppLocale,
  refundTermsKey: CustomerWithdrawalQuote["refundTermsKey"]
): Option.Option<typeof WithdrawFromCustomerReservation.Type> => {
  if (name.kind === "known") return Option.some({ locale, refundTermsKey });
  const customerName = typedName.trim();
  return customerName === ""
    ? Option.none()
    : Option.some({ locale, refundTermsKey, customerName });
};
