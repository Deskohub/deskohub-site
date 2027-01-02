import { dotyposApiTimeoutDefaultMilliseconds } from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  type CreateCustomerCheckout,
  type CreateCustomerTeamTableCheckout,
  CurrentCustomerSession,
  CustomerAccountLinkRequired,
  CustomerBookingSelectionInvalid,
  type CustomerCheckout,
  CustomerCheckoutDetailsInvalid,
  type CustomerCheckoutDiscountCodeResult,
  CustomerCheckoutNotFound,
  type CustomerCheckoutReturnTarget,
  type CustomerCheckoutStart,
  type CustomerCheckoutSubmission,
  CustomerCheckoutUnavailable,
  CustomerConsentRequired,
  CustomerDiscountCodeRejected,
  CustomerLegalDocumentsChanged,
  CustomerOfferingUnavailable,
  CustomerQuoteExpired,
  CustomerSelectionUnavailable,
  CustomerTeamTableUnavailable,
  customerReferralCodeHeader,
  type SubmitCustomerCheckout,
} from "@deskohub/workspace-customer-api";
import { carryEarlierBookingRelease } from "@deskohub/workspace-domain/features/reservation/earlier-booking-release";
import type { DeploymentStage } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { getFirstInvalidFieldPath } from "@deskohub/workspace-domain/shared/utils/schema-issue";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  Cause,
  Config,
  type Duration,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Schema,
  type SchemaIssue,
} from "effect";
import { deploymentStageConfig } from "../../shared/deployment/deployment-stage.config";
import { workspaceCallbackOriginConfig } from "../../shared/deployment/workspace-url.config";
import { SavedPaymentMethodsReleaseGate } from "../account/backend/account-release-gates";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { CheckoutService } from "../checkout/backend/checkout/checkout.service";
import { getCheckoutSubmitDeadline } from "../checkout/backend/checkout/checkout-submit-deadline";
import type { PayStateTokenError } from "../checkout/backend/checkout/pay-state";
import { getPayStateCheckoutView } from "../checkout/backend/checkout/pay-state-checkout-view";
import type { DiscountCodeChangeUnavailable } from "../checkout/backend/checkout/pay-state-discount-code";
import { getPaymentReturnDestination } from "../checkout/backend/checkout/payment-return-url";
import {
  isCurrentPaymentSubmitAcceptance,
  PaymentSubmitDocuments,
} from "../checkout/backend/checkout/payment-submit-documents";
import { getDiscountCodeChangeDeadline } from "../checkout/backend/checkout/remembered-discount-code-change";
import {
  type QuoteSelection,
  resolveBookingQuoteSelection,
  withEarlySetup,
} from "../reservation/backend/booking-selection";
import { requireCoworkPassesRelease } from "../reservation/backend/entry-pack-booking-quote";
import type { ReservationPeopleRejection } from "../reservation/backend/reservation-people-submission";
import { preparePayStateInputSchema } from "../reservation/prepare-pay-state.schema";
import { getPreparePayStateDeadline } from "../reservation/prepare-pay-state-deadline";
import { TeamTableReleaseGate } from "../team-table/backend/team-table-release-gate";
import { CustomerAccountLayers } from "./customer-account-layers";
import {
  answerCustomerApiFailure,
  answerUnavailable,
} from "./customer-api-failure";
import type { CustomerBookingHandlers } from "./customer-booking-endpoint";
import {
  CustomerBookingCatalogLayers,
  CustomerBookingCheckoutLayers,
} from "./customer-booking-request-layers";
import {
  answerBookingSelectionFailure,
  answerTeamTableSelectionFailure,
  entryPackUnavailableAnswer,
  requireCustomerTeamTableRelease,
  toBookingSelectionInput,
} from "./customer-booking-selection";
import {
  CheckoutServicesUnavailable,
  CustomerCheckoutOperations,
} from "./customer-checkout-operations.service";
import { toCustomerCheckout } from "./customer-checkout-view";
import { CustomerReferralUpdates } from "./customer-referral-updates";

type Operations = CustomerCheckoutOperations["Service"];
type PreparationResult = Effect.Success<
  ReturnType<Operations["preparePayState"]>
>;
type PreparationFailure = Effect.Error<
  ReturnType<Operations["preparePayState"]>
>;
type DiscountCodeResult = Effect.Success<
  ReturnType<Operations["applyDiscountCode"]>
>;
type DiscountCodeFailure =
  | Effect.Error<ReturnType<Operations["applyDiscountCode"]>>
  | Effect.Error<ReturnType<Operations["clearDiscountCode"]>>;
type AuthorFailure = Effect.Error<ReturnType<Operations["requireAuthor"]>>;
type CheckoutSubmission = Effect.Success<
  ReturnType<CheckoutService["Service"]["createHostedPaymentCheckout"]>
>;
type CheckoutSubmissionFailure = Effect.Error<
  ReturnType<CheckoutService["Service"]["createHostedPaymentCheckout"]>
>;

/**
 * Attaches the booking checkout's handlers to the booking group's, leaving
 * the catalog's endpoints for `handleCustomerBookingCatalog`. They run the
 * same holds, discount codes, price reviews and payment submissions as the
 * site's Pay page, under the signed-in customer's session and only on the
 * customer's own orders. Each request builds its operations from
 * `CustomerBookingCheckoutLayers`, with its release gates decided once and
 * its referral code recorded for the response, and answers every failure
 * with a fixed public error.
 */
export const handleCustomerBookingCheckout = <R>(
  handlers: CustomerBookingHandlers<R>
) =>
  Effect.gen(function* () {
    const { forRequest, checkout, passes, paymentDocuments } =
      yield* checkoutRequestLayers;
    const { savedPaymentMethodsRelease } = yield* CustomerAccountLayers;

    return handlers
      .handle("createCheckout", ({ payload, headers }) => {
        const passRelease = payload.selection.funding
          ? requireCoworkPassesRelease.pipe(
              Effect.provide(passes),
              Effect.mapError(entryPackUnavailableAnswer)
            )
          : Effect.void;
        return passRelease.pipe(
          Effect.andThen(
            resolveCheckoutSelection(payload).pipe(
              answerBookingSelectionFailure("customerApi.createCheckout"),
              Effect.flatMap((selection) =>
                createCheckout(
                  payload,
                  selection,
                  () => new CustomerOfferingUnavailable({ family: "office" })
                )
              ),
              Effect.provide(
                forRequest(headers[customerReferralCodeHeader], Layer.empty)
              )
            )
          ),
          withDeadline("customerApi.createCheckout", preparePayStateDeadline)
        );
      })
      .handle("applyCheckoutDiscountCode", ({ payload, headers }) =>
        applyDiscountCode(payload).pipe(
          Effect.provide(
            forRequest(headers[customerReferralCodeHeader], Layer.empty)
          ),
          withDeadline(
            "customerApi.applyCheckoutDiscountCode",
            discountCodeChangeDeadline
          )
        )
      )
      .handle("clearCheckoutDiscountCode", ({ payload }) =>
        clearDiscountCode(payload).pipe(
          Effect.provide(forRequest(undefined, Layer.empty)),
          withDeadline(
            "customerApi.clearCheckoutDiscountCode",
            discountCodeChangeDeadline
          )
        )
      )
      .handle("acceptCheckoutPriceChange", ({ payload }) =>
        acceptPriceChange(payload).pipe(
          Effect.provide(forRequest(undefined, Layer.empty))
        )
      )
      .handle("submitCheckout", ({ payload, headers }) =>
        submitCheckout(payload, savedPaymentMethodsRelease).pipe(
          Effect.provide(
            Layer.merge(
              forRequest(
                headers[customerReferralCodeHeader],
                CheckoutServicesUnavailable.whenUnbuilt(checkout)
              ),
              paymentDocuments
            )
          ),
          Effect.catchTag(
            "CheckoutServicesUnavailable",
            retryable("customerApi.submitCheckout")
          ),
          withDeadline("customerApi.submitCheckout", checkoutSubmitDeadline)
        )
      );
  });

// createCheckout

/** The release decisions and account services shared by a checkout request. */
const checkoutRequestLayers = Effect.gen(function* () {
  const { operations, checkout, inventory, passes, releases } =
    yield* CustomerBookingCheckoutLayers;
  const { teamTableRelease, paymentDocuments } =
    yield* CustomerBookingCatalogLayers;
  const authentication = Layer.succeed(
    CustomerAuthentication,
    yield* CustomerAuthentication
  );
  const forRequest = <A, E, R>(
    referralCode: string | undefined,
    services: Layer.Layer<A, E, R>,
    tableRelease = teamTableRelease
  ) =>
    Layer.mergeAll(
      operations.pipe(Layer.provide(authentication)),
      inventory,
      services.pipe(Layer.provide(authentication))
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          CustomerReferralUpdates.fromClient(referralCode),
          releases.referral,
          releases.office,
          releases.overnightStay,
          tableRelease
        )
      )
    );
  return {
    forRequest,
    checkout,
    passes,
    teamTableRelease,
    paymentDocuments,
  };
});

export const customerTeamTableCheckout = Effect.gen(function* () {
  const { forRequest, teamTableRelease } = yield* checkoutRequestLayers;
  const operation = "customerApi.createTeamTableCheckout";
  return (
    payload: CreateCustomerTeamTableCheckout,
    referralCode: string | undefined
  ) =>
    requireCustomerTeamTableRelease.pipe(
      Effect.andThen(
        Effect.flatMap(TeamTableReleaseGate, (release) =>
          resolveCheckoutSelection(payload).pipe(
            answerTeamTableSelectionFailure(operation),
            Effect.flatMap((selection) =>
              createCheckout(
                payload,
                selection,
                () => new CustomerTeamTableUnavailable()
              )
            ),
            Effect.provide(
              forRequest(
                referralCode,
                Layer.empty,
                Layer.succeed(TeamTableReleaseGate, release)
              )
            )
          )
        )
      ),
      Effect.provide(teamTableRelease),
      withDeadline(operation, preparePayStateDeadline)
    );
});

const resolveCheckoutSelection = Effect.fn(
  "customerApi.resolveCheckoutSelection"
)(function* (
  payload: CreateCustomerCheckout | CreateCustomerTeamTableCheckout
) {
  const now = yield* currentInstant;
  const selection = yield* toBookingSelectionInput(payload.selection);
  return yield* resolveBookingQuoteSelection({
    selection,
    locale: payload.locale,
    now,
  }).pipe(
    Effect.flatMap((quoted) =>
      withEarlySetup(
        quoted,
        "earlySetup" in payload ? payload.earlySetup : undefined
      )
    )
  );
});

/**
 * Holds a quoted selection the way the agent tools' `start_reservation`
 * does: resolved as the booking pages accept it, decoded into the booking
 * form's input, and prepared with the site's services.
 */
const createCheckout = Effect.fn("customerApi.createCheckout")(function* <
  Unavailable extends object,
>(
  payload: CreateCustomerCheckout | CreateCustomerTeamTableCheckout,
  selection: QuoteSelection,
  offeringUnavailable: () => Unavailable
) {
  const operation = "customerApi.createCheckout";
  const input = yield* toPreparationInput(payload, selection.reservation);
  const operations = yield* CustomerCheckoutOperations;
  const prepared = yield* operations
    .preparePayState(input)
    .pipe(
      Effect.catch(answerPreparationFailure(operation, offeringUnavailable))
    );

  return yield* toCheckoutStart(operation, prepared);
});

/**
 * The booking form's input for the checkout: the account's own booking
 * books as its linked customer, a booking for someone else as the submitted
 * contact. A grant of marketing consent is labeled with the app's channel;
 * the client can't name one.
 */
const toPreparationInput = (
  payload: CreateCustomerCheckout | CreateCustomerTeamTableCheckout,
  reservation: QuoteSelection["reservation"]
) =>
  Schema.decodeEffect(preparePayStateInputSchema)({
    locale: payload.locale,
    checkoutSessionId: payload.checkoutSessionId,
    checkoutAttemptId: payload.checkoutAttemptId,
    advertisedPriceToken: payload.advertisedPriceToken,
    ...(payload.marketingConsent === true && { marketingConsent: true }),
    ...(payload.bookingFor === "self" && { customer: "account" }),
    ...("funding" in payload.selection &&
      payload.selection.funding && {
        entryPackId: payload.selection.funding.passId,
      }),
    reservation: {
      ...reservation,
      name: payload.contact.name,
      email: payload.contact.email,
      phone: payload.contact.phone,
      billing: payload.billing,
    },
    ...(payload.people && { people: payload.people }),
  }).pipe(
    Effect.map((decoded): Parameters<Operations["preparePayState"]>[0] => ({
      ...decoded,
      ...(decoded.marketingConsent === true && {
        marketingConsentSource: "customer_app",
      }),
      ...(decoded.entryPackId && { requireEntryPackQuote: true }),
    })),
    Effect.mapError(
      (error) =>
        new CustomerCheckoutDetailsInvalid(toCheckoutDetailsField(error.issue))
    )
  );

/**
 * The contract field a decode issue names: the booking form keeps the
 * contact on the reservation and the billing below it. The server resolved
 * the selection itself, so an issue elsewhere names no field.
 */
const toCheckoutDetailsField = (issue: SchemaIssue.Issue) => {
  const path = getFirstInvalidFieldPath(issue);
  const [root, field, ...rest] = path?.split(".") ?? [];
  if (root !== "reservation" || field === undefined) return {};
  if (field === "name" || field === "email" || field === "phone") {
    return { field: `contact.${field}` };
  }
  if (field === "billing") {
    return { field: ["billing", ...rest].join(".") };
  }
  return {};
};

/**
 * The contract error for a people list booking can't take: an invitee or an
 * empty list is a checkout detail, a head count that isn't the selected seats
 * or the office's capacity is the selection's `seats`, and a list beside
 * anything but an office is the selection's `people`.
 */
const toReservationPeopleAnswer = (rejection: ReservationPeopleRejection) =>
  Match.value(rejection).pipe(
    Match.tagsExhaustive({
      InviteeRejected: ({ index }) =>
        new CustomerCheckoutDetailsInvalid({
          field: `people.invitees.${index}`,
        }),
      NoPeople: () => new CustomerCheckoutDetailsInvalid({ field: "people" }),
      OverCapacity: () =>
        new CustomerBookingSelectionInvalid({ field: "seats" }),
      SeatsMismatch: () =>
        new CustomerBookingSelectionInvalid({ field: "seats" }),
      PeopleNotSupported: () =>
        new CustomerBookingSelectionInvalid({ field: "people" }),
    })
  );

/** The space is taken. */
const answerSelectionTaken = () =>
  Effect.fail(
    new CustomerSelectionUnavailable({ reason: "availability_changed" })
  );

/** Answers a failed preparation, saying whether it lost the earlier booking. */
const answerPreparationFailure =
  <Unavailable extends object>(
    operation: string,
    offeringUnavailable: () => Unavailable
  ) =>
  (failure: PreparationFailure) =>
    Match.value(failure).pipe(
      Match.tags({
        CustomerAccountAccessError: (accessFailure) =>
          Effect.fail(accessFailure).pipe(answerCustomerApiFailure(operation)),
        AdvertisedPriceMismatchError: () =>
          Effect.fail(new CustomerQuoteExpired()),
        ReservationPeopleRejectedError: ({ rejection }) =>
          Effect.fail(toReservationPeopleAnswer(rejection)),
        // Preparation seals the checkout it starts; the client sent no
        // checkout token, so this is the server's failure.
        PayStateTokenError: (tokenFailure) =>
          unavailable(operation, tokenFailure),
        // One still in progress says nothing about the selection: the same
        // request can go through soon.
        CheckoutAttemptUnavailableError: ({ _tag, stillInProgress }) =>
          stillInProgress
            ? answerUnavailable(operation, { failure: _tag })
            : Effect.fail(
                new CustomerSelectionUnavailable({
                  reason: "checkout_conflict",
                })
              ),
        CheckoutAttemptBookedError: () =>
          Effect.fail(
            new CustomerSelectionUnavailable({ reason: "checkout_conflict" })
          ),
        AgentBookingPaymentInProgressError: () =>
          Effect.fail(
            new CustomerSelectionUnavailable({ reason: "checkout_conflict" })
          ),
        AgentBookingProfileRequiredError: () =>
          Effect.fail(
            new CustomerAccountLinkRequired({ reason: "profile-missing" })
          ),
        WorkspaceTableUnavailableError: answerSelectionTaken,
        TableAssignmentUnavailableError: answerSelectionTaken,
        OfficeReservationsDisabledError: () =>
          Effect.fail(offeringUnavailable()),
        TeamTableReservationsDisabledError: () =>
          Effect.fail(offeringUnavailable()),
        TeamTableAvailabilityClosed: () => Effect.fail(offeringUnavailable()),
        OvernightStayUnavailableError: () =>
          Effect.fail(new CustomerBookingSelectionInvalid({ field: "stay" })),
        ReservationIntervalValidationError: () =>
          Effect.fail(new CustomerBookingSelectionInvalid({})),
        UndeliverableContactEmailError: () =>
          Effect.fail(
            new CustomerCheckoutDetailsInvalid({ field: "contact.email" })
          ),
        EntryPackUnavailableError: () =>
          Effect.fail(entryPackUnavailableAnswer()),
      }),
      // An unreadable discount or other service failure can be retried.
      Match.orElse((failure) =>
        answerUnavailable(operation, {
          failure: "_tag" in failure ? failure._tag : "checkout-preparation",
        })
      ),
      Effect.mapError((answer) => carryEarlierBookingRelease(failure)(answer))
    );

/**
 * The checkout a preparation started: a review account's hold has no
 * checkout to continue, one another request got ahead of can go through when
 * sent again, and any other hold answers its signed state.
 */
const toCheckoutStart = (
  operation: string,
  prepared: PreparationResult
): Effect.Effect<
  CustomerCheckoutStart,
  CustomerSelectionUnavailable | CustomerServiceUnavailableAnswer,
  CustomerCheckoutOperations | CustomerReferralUpdates
> =>
  Match.value(prepared).pipe(
    Match.discriminatorsExhaustive("status")({
      error: (conflict) =>
        answerUnavailable(operation, { failure: "contended" }).pipe(
          Effect.mapError(carryEarlierBookingRelease(conflict))
        ),
      ready: (ready) =>
        "reviewSandbox" in ready
          ? Effect.succeed({
              status: "payment_disabled" as const,
              orderId: ready.orderId,
            })
          : checkoutAt(ready.payStateToken, {
              referralApplied: ready.referralApplied,
            }),
      pricing_changed: (changed) =>
        checkoutAt(changed.payStateToken, {
          referralApplied: changed.referralApplied,
        }),
    })
  );

// applyCheckoutDiscountCode

const applyDiscountCode = Effect.fn("customerApi.applyCheckoutDiscountCode")(
  function* (payload: {
    readonly locale: Locale;
    readonly payStateToken: string;
    readonly code: string;
  }) {
    const operation = "customerApi.applyCheckoutDiscountCode";
    yield* requireAuthor(operation, payload);
    const operations = yield* CustomerCheckoutOperations;
    const result = yield* operations
      .applyDiscountCode({
        locale: payload.locale,
        payStateToken: payload.payStateToken,
        submittedCode: payload.code,
      })
      .pipe(Effect.catch(answerDiscountCodeFailure(operation)));

    return yield* toDiscountCodeAnswer(operation, result);
  }
);

/** The checkout after a code, or why the code wasn't applied. */
const toDiscountCodeAnswer = (
  operation: string,
  result: DiscountCodeResult
): Effect.Effect<
  CustomerCheckoutDiscountCodeResult,
  | CustomerDiscountCodeRejected
  | CustomerCheckoutUnavailable
  | CustomerServiceUnavailableAnswer,
  CustomerCheckoutOperations | CustomerReferralUpdates
> =>
  Match.value(result).pipe(
    Match.discriminatorsExhaustive("status")({
      applied: (applied) =>
        checkoutAt(applied.freshPayStateToken).pipe(
          Effect.map((view) => ({ ...view, discountCode: "applied" as const }))
        ),
      accepted: (accepted) =>
        checkoutAt(accepted.freshPayStateToken).pipe(
          Effect.map((view) => ({
            ...view,
            discountCode: "referral_accepted" as const,
          }))
        ),
      already_accepted: (accepted) =>
        checkoutAt(accepted.freshPayStateToken).pipe(
          Effect.map((view) => ({
            ...view,
            discountCode: "referral_accepted" as const,
          }))
        ),
      pricing_changed: (changed) => checkoutAt(changed.freshPayStateToken),
      already_attributed: (rejected) =>
        Effect.fail(codeRejected("already_attributed", rejected)),
      ineligible: (rejected) =>
        Effect.fail(codeRejected("ineligible", rejected)),
      unavailable: (unavailable) =>
        Match.value(unavailable).pipe(
          Match.discriminators("reason")({
            code: (rejected) =>
              Effect.fail(codeRejected("unavailable", rejected)),
            code_already_applied: (rejected) =>
              Effect.fail(codeRejected("code_already_applied", rejected)),
          }),
          Match.orElse((unchanged) =>
            answerCodeChangeUnavailable(operation, unchanged)
          )
        ),
    })
  );

/** Why entering or removing a code left the checkout as it was. */
const answerCodeChangeUnavailable = (
  operation: string,
  unavailable: DiscountCodeChangeUnavailable
) =>
  Match.value(unavailable).pipe(
    Match.discriminatorsExhaustive("reason")({
      provider: () =>
        answerUnavailable(operation, { failure: "discount-provider" }),
      price_review_pending: () =>
        Effect.fail(
          new CustomerCheckoutUnavailable({ reason: "price_review_pending" })
        ),
      checkout: ({ checkoutReason }) =>
        Effect.fail(
          new CustomerCheckoutUnavailable({
            reason: toCheckoutUnavailableReason(checkoutReason),
          })
        ),
    })
  );

/** The replacement checkout a rejection signed, when it signed one. */
const codeRejected = (
  reason: CustomerDiscountCodeRejected["reason"],
  rejected: {
    readonly freshPayStateToken?: string;
    readonly expiresAt?: string;
  }
) =>
  new CustomerDiscountCodeRejected({
    reason,
    ...(rejected.freshPayStateToken !== undefined &&
      rejected.expiresAt !== undefined && {
        payStateToken: rejected.freshPayStateToken,
        expiresAt: rejected.expiresAt,
      }),
  });

const toCheckoutUnavailableReason = (
  checkoutReason: Extract<
    DiscountCodeResult,
    { readonly reason: "checkout" }
  >["checkoutReason"]
): CustomerCheckoutUnavailable["reason"] =>
  Match.value(checkoutReason).pipe(
    Match.when("payment_in_progress", () => "payment_in_progress" as const),
    Match.when("expired", () => "expired" as const),
    Match.orElse(() => "not_payable" as const)
  );

const answerDiscountCodeFailure =
  (operation: string) => (failure: DiscountCodeFailure) =>
    Match.value(failure).pipe(
      Match.tagsExhaustive({
        PayStateTokenError: answerTokenFailure(operation),
        SealedStateTokenError: retryable(operation),
        // Signing the replacement checkout failed, not the client's token.
        PayStateIssueError: retryable(operation),
        MoneyUnitMismatch: retryable(operation),
        DiscountCalculationError: retryable(operation),
        EffectDrizzleQueryError: retryable(operation),
        DotyposUnavailable: retryable(operation),
        DotyposRejected: retryable(operation),
        WorkspaceReservationDetailsMalformedError: retryable(operation),
        CheckoutServicesUnavailable: retryable(operation),
      })
    );

// clearCheckoutDiscountCode

/**
 * Removes the entered code: the checkout comes back without it, for review
 * when its price changed, or as it is when it carried none.
 */
const clearDiscountCode = Effect.fn("customerApi.clearCheckoutDiscountCode")(
  function* (payload: {
    readonly locale: Locale;
    readonly payStateToken: string;
  }) {
    const operation = "customerApi.clearCheckoutDiscountCode";
    yield* requireAuthor(operation, payload);
    const operations = yield* CustomerCheckoutOperations;
    const result = yield* operations
      .clearDiscountCode(payload)
      .pipe(Effect.catch(answerDiscountCodeFailure(operation)));

    return yield* Match.value(result).pipe(
      Match.discriminatorsExhaustive("status")({
        cleared: (cleared) => checkoutAt(cleared.freshPayStateToken),
        unchanged: (unchanged) => checkoutAt(unchanged.freshPayStateToken),
        unavailable: (unavailable) =>
          answerCodeChangeUnavailable(operation, unavailable),
      })
    );
  }
);

// acceptCheckoutPriceChange

const acceptPriceChange = Effect.fn("customerApi.acceptCheckoutPriceChange")(
  function* (payload: {
    readonly locale: Locale;
    readonly payStateToken: string;
  }) {
    const operation = "customerApi.acceptCheckoutPriceChange";
    yield* requireAuthor(operation, payload);
    const operations = yield* CustomerCheckoutOperations;
    const accepted = yield* operations.acceptPriceChange(payload).pipe(
      Effect.catchTags({
        PayStateTokenError: answerTokenFailure(operation),
        PayStateIssueError: retryable(operation),
        // Only a state signed without its hold deadline reads the reservation.
        CheckoutUnavailableError: ({ reason }) =>
          Effect.fail(
            new CustomerCheckoutUnavailable({
              reason: toCheckoutUnavailableReason(reason),
            })
          ),
        EffectDrizzleQueryError: retryable(operation),
        WorkspaceReservationDetailsMalformedError: retryable(operation),
        CheckoutServicesUnavailable: retryable(operation),
      })
    );

    return yield* checkoutAt(accepted.payStateToken);
  }
);

// submitCheckout

/**
 * Submits a checkout the way the site's Pay page does, after checking the
 * consents the client sent against the legal documents in force.
 */
const submitCheckout = Effect.fn("customerApi.submitCheckout")(function* (
  payload: typeof SubmitCustomerCheckout.Type,
  release: Layer.Layer<SavedPaymentMethodsReleaseGate>
) {
  const operation = "customerApi.submitCheckout";
  yield* requireAuthor(operation, payload);
  if (payload.legalConsent !== true) {
    return yield* new CustomerConsentRequired({ consent: "legal" });
  }
  const documents = yield* (yield* PaymentSubmitDocuments).forLocale(
    payload.locale
  );
  if (
    !isCurrentPaymentSubmitAcceptance(documents, payload.acceptedLegalDocuments)
  ) {
    return yield* new CustomerLegalDocumentsChanged();
  }

  if (
    payload.savedCardId !== undefined &&
    !(yield* SavedPaymentMethodsReleaseGate.isOpen.pipe(
      Effect.provide(release)
    ))
  ) {
    return yield* new CustomerCheckoutUnavailable({ reason: "not_payable" });
  }

  const submission = yield* CheckoutService.pipe(
    Effect.flatMap((checkout) =>
      checkout.createHostedPaymentCheckout(
        {
          payStateToken: payload.payStateToken,
          legalConsent: payload.legalConsent,
          documents,
          ...(payload.savedCardId !== undefined && {
            savedCardId: payload.savedCardId,
          }),
          ...(payload.earlyPerformanceConsent !== undefined && {
            earlyPerformanceConsent: payload.earlyPerformanceConsent,
          }),
          ...(payload.returnTarget !== undefined && {
            returnTarget: payload.returnTarget,
          }),
        },
        payload.locale
      )
    ),
    Effect.catchTag("CheckoutError", answerSubmissionFailure(operation))
  );

  return yield* toSubmissionAnswer(operation, submission, payload.returnTarget);
});

const toSubmissionAnswer = (
  operation: string,
  submission: CheckoutSubmission,
  returnTarget: CustomerCheckoutReturnTarget | undefined
): Effect.Effect<
  CustomerCheckoutSubmission,
  CustomerCheckoutUnavailable | CustomerServiceUnavailableAnswer,
  CustomerCheckoutOperations | CustomerReferralUpdates
> =>
  Match.value(submission).pipe(
    Match.discriminatorsExhaustive("status")({
      redirect: (redirect) =>
        toRedirectAnswer(operation, redirect, returnTarget),
      pricing_changed: (changed) => checkoutAt(changed.freshPayStateToken),
      // A payment underway, or a hold that's no longer payable: the status
      // screen tells which.
      in_progress: () =>
        Effect.fail(new CustomerCheckoutUnavailable({ reason: "not_payable" })),
    })
  );

/**
 * A submission that left nothing to pay, or the payment gateway to open,
 * with absolute links: the client isn't on the Workspace site. An app's
 * `returnTarget` makes `statusUrl` the app screen the payment's return
 * redirects to.
 */
const toRedirectAnswer = Effect.fn("customerApi.submitCheckout.redirect")(
  function* (
    operation: string,
    redirect: Extract<CheckoutSubmission, { readonly status: "redirect" }>,
    returnTarget: CustomerCheckoutReturnTarget | undefined
  ) {
    const origin = yield* workspaceCallbackOriginConfig.pipe(
      Effect.catch(retryable(operation))
    );
    const toStatusUrl = (sitePath: string) =>
      returnTarget === undefined
        ? Effect.succeed(new URL(sitePath, origin).toString())
        : getPaymentReturnDestination({
            target: returnTarget,
            orderId: redirect.orderId,
          }).pipe(Effect.catch(retryable(operation)));
    if (redirect.paid === true) {
      const operations = yield* CustomerCheckoutOperations;
      yield* operations
        .forgetReferralIfSettled({ kind: "order", paid: true })
        .pipe(Effect.catch(retryable(operation)));
      const { rememberedReferralCodeUsed } =
        yield* CustomerReferralUpdates.pipe(
          Effect.flatMap((updates) => updates.recorded)
        );
      return {
        status: "paid" as const,
        orderId: redirect.orderId,
        statusUrl: yield* toStatusUrl(redirect.redirectUrl),
        ...(rememberedReferralCodeUsed && { rememberedReferralCodeUsed }),
      };
    }
    if (redirect.statusUrl === undefined) {
      return yield* answerUnavailable(operation, {
        failure: "status-url-missing",
      });
    }
    return {
      status: "payment_required" as const,
      orderId: redirect.orderId,
      paymentUrl: redirect.redirectUrl,
      statusUrl: yield* toStatusUrl(redirect.statusUrl),
    };
  }
);

const answerSubmissionFailure =
  (operation: string) => (failure: CheckoutSubmissionFailure) =>
    Match.value(failure.code).pipe(
      Match.when("legal_consent_required", () =>
        Effect.fail(new CustomerConsentRequired({ consent: "legal" }))
      ),
      Match.when("early_performance_consent_required", () =>
        Effect.fail(
          new CustomerConsentRequired({ consent: "early_performance" })
        )
      ),
      Match.whenOr(
        "meeting_room_reservation_ended",
        "office_reservation_ended",
        "table_reservation_ended",
        "cowork_reservation_ended",
        () => reservationEnded
      ),
      Match.when("cowork_offer_replaced", () =>
        Effect.fail(
          new CustomerCheckoutUnavailable({ reason: "offer_replaced" })
        )
      ),
      Match.when("entry_pack_unavailable", () =>
        Effect.fail(new CustomerCheckoutUnavailable({ reason: "not_payable" }))
      ),
      Match.when("checkout_failed", () =>
        Predicate.isTagged(failure.cause, "WorkspaceTableUnavailableError")
          ? Effect.fail(
              new CustomerSelectionUnavailable({
                reason: "availability_changed",
              })
            )
          : answerUnavailable(operation, { failure: "checkout_failed" })
      ),
      Match.exhaustive
    );

const reservationEnded = Effect.fail(
  new CustomerCheckoutUnavailable({ reason: "reservation_ended" })
);

// Shared steps

/**
 * Lets the step continue only on the signed-in customer's own order; any
 * other order is not found, whether or not it exists.
 */
const requireAuthor = Effect.fn("customerApi.requireCheckoutAuthor")(function* (
  operation: string,
  payload: { readonly locale: Locale; readonly payStateToken: string }
) {
  const session = yield* CurrentCustomerSession;
  const operations = yield* CustomerCheckoutOperations;
  return yield* operations
    .requireAuthor({ ...payload, accountId: session.accountId })
    .pipe(Effect.catch(answerAuthorFailure(operation)));
});

const answerAuthorFailure = (operation: string) => (failure: AuthorFailure) =>
  Match.value(failure).pipe(
    Match.tagsExhaustive({
      PayStateAuthorNotFoundError: () =>
        Effect.fail(new CustomerCheckoutNotFound()),
      PayStateTokenError: answerTokenFailure(operation),
      EffectDrizzleQueryError: retryable(operation),
      WorkspaceReservationDetailsMalformedError: retryable(operation),
      CheckoutServicesUnavailable: retryable(operation),
    })
  );

/**
 * The checkout a token the server just issued describes, with what the
 * request changed about the client's referral code.
 */
const checkoutAt = (
  payStateToken: string,
  facts: { readonly referralApplied?: true } = {}
): Effect.Effect<
  CustomerCheckout,
  CustomerServiceUnavailableAnswer,
  CustomerCheckoutOperations | CustomerReferralUpdates
> =>
  Effect.gen(function* () {
    const operations = yield* CustomerCheckoutOperations;
    const state = yield* operations
      .readPayState(payStateToken)
      .pipe(Effect.catch(retryable("customerApi.readPayState")));
    const referral = yield* CustomerReferralUpdates.pipe(
      Effect.flatMap((updates) => updates.recorded)
    );

    const people = yield* operations
      .findReservationPeople(state.orderId)
      .pipe(Effect.catch(retryable("customerApi.findCheckoutOfficePeople")));

    return toCustomerCheckout(
      {
        ...getPayStateCheckoutView(state, yield* currentInstant),
        ...Option.match(people, {
          onNone: () => ({}),
          onSome: (found) => ({ people: found }),
        }),
      },
      payStateToken,
      { ...facts, ...referral }
    );
  });

/**
 * A token the client can't use any more starts a new checkout; keys that
 * can't seal or open any token are unavailable.
 */
const answerTokenFailure =
  (operation: string) => (failure: PayStateTokenError) =>
    isSealingConfigurationFailure(failure)
      ? unavailable(operation, failure)
      : Effect.fail(new CustomerCheckoutUnavailable({ reason: "expired" }));

const isSealingConfigurationFailure = (failure: PayStateTokenError) =>
  failure.code === "missing-secret" || failure.code === "invalid-secret";

type CustomerServiceUnavailableAnswer = Effect.Error<
  ReturnType<typeof answerUnavailable>
>;

const unavailable = (
  operation: string,
  failure: { readonly _tag: string; readonly code?: string }
) =>
  answerUnavailable(operation, {
    failure: failure._tag,
    ...(failure.code !== undefined && { code: failure.code }),
  });

/** A failure the client can only retry, logged by its tag. */
const retryable = (operation: string) => (failure: { readonly _tag: string }) =>
  answerUnavailable(operation, { failure: failure._tag });

/**
 * A deadline for this deployment's stage, read from configuration. An
 * unreadable stage is a misconfigured host and dies.
 */
const stageDeadline = (
  deadline: (stage: DeploymentStage) => Duration.Duration
) => deploymentStageConfig.pipe(Effect.map(deadline), Effect.orDie);

const preparePayStateDeadline = stageDeadline(getPreparePayStateDeadline);
const discountCodeChangeDeadline = stageDeadline(getDiscountCodeChangeDeadline);

/** Submission's deadline, which also covers the configured Dotypos timeout. */
const checkoutSubmitDeadline = Effect.all([
  deploymentStageConfig,
  Config.Number("DOTYPOS_API_TIMEOUT").pipe(
    Config.withDefault(dotyposApiTimeoutDefaultMilliseconds)
  ),
]).pipe(
  Effect.map(([stage, dotyposApiTimeout]) =>
    getCheckoutSubmitDeadline(stage, dotyposApiTimeout)
  ),
  Effect.orDie
);

/**
 * Bounds a mutation by the deadline its site action has; one that runs out
 * is unavailable.
 */
const withDeadline =
  (operation: string, deadline: Effect.Effect<Duration.Duration>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    deadline.pipe(
      Effect.flatMap((duration) =>
        effect.pipe(
          Effect.timeout(duration),
          Effect.catchIf(Cause.isTimeoutError, () =>
            answerUnavailable(operation, { failure: "timeout" })
          )
        )
      )
    );
