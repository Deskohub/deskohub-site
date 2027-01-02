import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type {
  CustomerCheckout,
  CustomerLegalDocument,
  ReferralCode,
} from "@deskohub/workspace-customer-api";
import { Option } from "effect";
import { RememberedReferralUpdate } from "../remembered-referral";
import { BookingProblem } from "./booking-problem";
import {
  canPay,
  resumeReview,
  startCheckout,
  startPaymentRetry,
  step,
} from "./checkout-machine";
import {
  type CheckoutCommand,
  CheckoutEvent,
  CheckoutState,
  type CheckoutStep,
  CodeStatus,
  LegalDocuments,
  type PayingState,
  ReviewKind,
  ReviewNotice,
  type ReviewState,
} from "./checkout-state";

const referralCode = "FRIEND-42" as ReferralCode;

const startInput = {
  checkoutSessionId: "session-1",
  locale: "cs-CZ",
  selection: { family: "cowork", date: "2026-11-20", tier: "open-space" },
  advertisedPriceToken: "advertised-1",
  rememberedReferralCode: Option.some(referralCode),
} as const;

const details = {
  bookingFor: "self",
  contact: {
    name: "Synthetic Booker",
    email: testEmailAddress("booker"),
    phone: "+420700000000",
  },
  billing: { purpose: "personal", invoice: "none" },
} as const;

const money = (value: number) => ({ value, exponent: 2, currency: "CZK" });

const summary = (total: number) => ({
  sections: [
    {
      key: "order" as const,
      items: [{ key: "product:open-space", amount: money(total) }],
      total: money(total),
    },
  ],
  total: money(total),
  vatStatus: "not-vat-payer" as const,
});

const checkout = (
  overrides: Partial<CustomerCheckout> = {}
): CustomerCheckout => ({
  status: "ready",
  orderId: "order-1",
  payStateToken: "token-1",
  // The token outlives the hold, so a test that ends at the hold proves the
  // machine counts the hold and not the token.
  expiresAt: "2026-11-20T09:20:00.000Z",
  holdExpiresAt: "2026-11-20T09:10:00.000Z",
  summary: summary(35000),
  earlyPerformanceConsent: {
    required: false,
    requiredFrom: "2026-12-04T09:00:00.000Z",
  },
  ...overrides,
});

const priceReview = {
  priceReview: {
    changedKeys: { sectionKeys: ["order"], itemKeys: ["product:open-space"] },
  },
};

const holdExpiresAtMillis = Date.parse("2026-11-20T09:10:00.000Z");

/** Whether the hold clock's tick at `now` has the server asked about the hold. */
const asksHoldAt = (state: CheckoutState, now: number) =>
  tags(step(state, CheckoutEvent.HoldTimerElapsed({ now }))).includes(
    "CheckHold"
  );

type HoldAnswer = Extract<
  CheckoutEvent,
  { readonly _tag: "HoldChecked" }
>["order"];

/** An order whose hold the server released before a payment started. */
const released: HoldAnswer = {
  status: "cancelled",
  paymentStatus: "not_started",
};

/** Counts `state`'s hold down to zero and answers the server's read of it. */
const holdAnswered = (state: CheckoutState, order: HoldAnswer) => {
  const asking = run(
    state,
    CheckoutEvent.HoldTimerElapsed({ now: holdExpiresAtMillis })
  );
  return run(
    asking.state,
    CheckoutEvent.HoldChecked({
      operationId: lastOperation(asking, "CheckHold"),
      order,
    })
  );
};

const documents: ReadonlyArray<CustomerLegalDocument> = [
  {
    key: "terms-and-conditions",
    path: "/cs/terms",
    hash: "terms-hash-1",
    hashAlgorithm: "sha256",
  },
  {
    key: "operating-rules",
    path: "/cs/rules",
    hash: "rules-hash-1",
    hashAlgorithm: "sha256",
  },
];

const changedDocuments: ReadonlyArray<CustomerLegalDocument> = [
  {
    key: "terms-and-conditions",
    path: "/cs/terms",
    hash: "terms-hash-2",
    hashAlgorithm: "sha256",
  },
  {
    key: "operating-rules",
    path: "/cs/rules",
    hash: "rules-hash-1",
    hashAlgorithm: "sha256",
  },
];

/** Steps through events, collecting every command the transitions sent. */
const run = (
  state: CheckoutState,
  ...events: ReadonlyArray<CheckoutEvent>
): CheckoutStep =>
  events.reduce<CheckoutStep>(
    (previous, event) => {
      const next = step(previous.state, event);
      return {
        state: next.state,
        commands: [...previous.commands, ...next.commands],
      };
    },
    { state, commands: [] }
  );

/** The operation id the latest command of `tag` carries. */
const lastOperation = (
  result: CheckoutStep,
  tag: CheckoutCommand["_tag"]
): number => {
  const command = result.commands.findLast((sent) => sent._tag === tag);
  if (command === undefined || !("operationId" in command)) {
    throw new Error(`no ${tag} command was sent`);
  }
  return command.operationId;
};

const commandOf = <Tag extends CheckoutCommand["_tag"]>(
  result: CheckoutStep,
  tag: Tag
): Extract<CheckoutCommand, { readonly _tag: Tag }> => {
  const command = result.commands.findLast((sent) => sent._tag === tag);
  if (command === undefined) throw new Error(`no ${tag} command was sent`);
  return command as Extract<CheckoutCommand, { readonly _tag: Tag }>;
};

const tags = (result: CheckoutStep) => result.commands.map(({ _tag }) => _tag);

const review = (result: CheckoutStep): ReviewState => {
  if (result.state._tag !== "Review") {
    throw new Error(`expected Review, got ${result.state._tag}`);
  }
  return result.state;
};

const failed = (operationId: number, problem: BookingProblem) =>
  CheckoutEvent.CommandFailed({ operationId, problem });

const continueEvent = CheckoutEvent.Continue({
  checkoutAttemptId: "attempt-1",
  details,
});

/** Creates the hold and answers it with `created`. */
const held = (created: CustomerCheckout = checkout()) => {
  const creating = run(startCheckout(startInput), continueEvent);
  return run(
    creating.state,
    CheckoutEvent.CheckoutCreated({
      operationId: lastOperation(creating, "CreateCheckout"),
      start: created,
    })
  );
};

/** A held checkout with its documents loaded and the checkbox ticked. */
const consented = (created: CustomerCheckout = checkout()) => {
  const entered = held(created);
  return run(
    entered.state,
    CheckoutEvent.LegalDocumentsLoaded({
      operationId: lastOperation(entered, "LoadLegalDocuments"),
      documents,
    }),
    CheckoutEvent.ToggleConsent({ accepted: true })
  );
};

const paid = (state: CheckoutState) => run(state, CheckoutEvent.Pay());

describe("payment retry", () => {
  test.each(["ready", "price_review"] as const)(
    "an order paid again (%s) opens at its review, the terms loading and unticked",
    (status) => {
      const started = startPaymentRetry(
        startInput,
        checkout({ status }),
        details
      );
      expect(started.state).toMatchObject({
        _tag: "Review",
        kind: ReviewKind.PaymentRetry({ details }),
        consent: Option.none(),
      });
      expect(tags(started)).toEqual(["LoadLegalDocuments"]);
    }
  );

  test("a retry pays through the same submit, to the order's status", () => {
    const started = startPaymentRetry(startInput, checkout(), details);
    const agreed = run(
      started.state,
      CheckoutEvent.LegalDocumentsLoaded({
        operationId: lastOperation(started, "LoadLegalDocuments"),
        documents,
      }),
      CheckoutEvent.ToggleConsent({ accepted: true })
    );
    const paying = paid(agreed.state);
    expect(tags(paying)).toEqual(["SubmitCheckout"]);
    const opened = run(
      paying.state,
      CheckoutEvent.Submitted({
        operationId: lastOperation(paying, "SubmitCheckout"),
        submission: {
          status: "payment_required",
          orderId: "order-1",
          paymentUrl: "https://gateway.example.test/pay/2",
          statusUrl: "deskohub://reservations/order-1?after=payment",
        },
      })
    );
    const done = step(
      opened.state,
      CheckoutEvent.PaymentEnded({
        operationId: lastOperation(opened, "OpenPayment"),
        result: "returned",
      })
    );
    expect(done.state).toEqual({
      _tag: "Done",
      orderId: "order-1",
    } as CheckoutState);
  });
});

describe("details", () => {
  test("continue creates the hold with the quote, details, ids and referral code", () => {
    const result = run(startCheckout(startInput), continueEvent);
    expect(result.state._tag).toBe("Creating");
    const command = commandOf(result, "CreateCheckout");
    expect(command.request).toEqual({
      locale: "cs-CZ",
      checkoutSessionId: "session-1",
      checkoutAttemptId: "attempt-1",
      advertisedPriceToken: "advertised-1",
      selection: startInput.selection,
      ...details,
    });
    expect(command.referralCode).toEqual(Option.some(referralCode));
  });

  test("a meeting room's early setup goes with the hold", () => {
    const result = run(
      startCheckout({ ...startInput, earlySetup: true }),
      continueEvent
    );
    expect(commandOf(result, "CreateCheckout").request.earlySetup).toBe(true);
  });

  test("the hold's selection leaves out options spelled out as undefined", () => {
    const result = run(
      startCheckout({
        ...startInput,
        selection: { ...startInput.selection, monitorOption: undefined },
      }),
      continueEvent
    );
    expect(commandOf(result, "CreateCheckout").request.selection).toEqual(
      startInput.selection
    );
    expect(
      "monitorOption" in commandOf(result, "CreateCheckout").request.selection
    ).toBe(false);
  });

  test("creating ignores another continue, so one hold is created at a time", () => {
    const creating = run(startCheckout(startInput), continueEvent);
    const again = step(creating.state, continueEvent);
    expect(again.state).toEqual(creating.state);
    expect(again.commands).toEqual([]);
  });

  test("an invalid field returns to the form with the details kept", () => {
    const creating = run(startCheckout(startInput), continueEvent);
    const result = run(
      creating.state,
      failed(
        lastOperation(creating, "CreateCheckout"),
        BookingProblem.DetailsInvalid({ field: Option.some("contact.email") })
      )
    );
    expect(result.state).toMatchObject({
      _tag: "Details",
      details: Option.some(details),
      notice: Option.some({
        _tag: "DetailsInvalid",
        field: Option.some("contact.email"),
      }),
    });
  });

  test.each([
    "availability_changed",
    "checkout_conflict",
    "quote_expired",
    "selection_invalid",
    "date_out_of_range",
    "offering_unavailable",
  ] as const)("create answered %s restarts the booking", (reason) => {
    const creating = run(startCheckout(startInput), continueEvent);
    const result = step(
      creating.state,
      failed(
        lastOperation(creating, "CreateCheckout"),
        BookingProblem.Restart({ reason })
      )
    );
    expect(result.state).toEqual({ _tag: "Restart", reason } as CheckoutState);
  });

  test("an account that needs its customer link is blocked", () => {
    const creating = run(startCheckout(startInput), continueEvent);
    const result = step(
      creating.state,
      failed(
        lastOperation(creating, "CreateCheckout"),
        BookingProblem.Blocked({ reason: "profile-missing" })
      )
    );
    expect(result.state).toMatchObject({
      _tag: "Blocked",
      reason: "profile-missing",
    });
  });

  test("a review account's hold with payment switched off is blocked", () => {
    const creating = run(startCheckout(startInput), continueEvent);
    const result = step(
      creating.state,
      CheckoutEvent.CheckoutCreated({
        operationId: lastOperation(creating, "CreateCheckout"),
        start: { status: "payment_disabled", orderId: "order-1" },
      })
    );
    expect(result.state).toMatchObject({
      _tag: "Blocked",
      reason: "payment-disabled",
    });
    expect(result.commands).toEqual([]);
  });

  test("a retryable failure keeps the form and retry resends the same attempt", () => {
    const creating = run(startCheckout(startInput), continueEvent);
    const first = commandOf(creating, "CreateCheckout");
    const notice = run(
      creating.state,
      failed(
        first.operationId,
        BookingProblem.Retryable({ kind: "rate_limited" })
      )
    );
    expect(notice.state).toMatchObject({
      _tag: "Details",
      details: Option.some(details),
      notice: Option.some({ _tag: "Retryable", kind: "rate_limited" }),
    });
    const retried = run(notice.state, CheckoutEvent.Retry());
    expect(retried.state._tag).toBe("Creating");
    const resent = commandOf(retried, "CreateCheckout");
    expect(resent.request).toEqual(first.request);
    expect(resent.operationId).not.toBe(first.operationId);
  });

  test("retry without a retryable notice sends nothing", () => {
    const result = step(startCheckout(startInput), CheckoutEvent.Retry());
    expect(result.commands).toEqual([]);
  });

  test("an answer to another operation is dropped", () => {
    const creating = run(startCheckout(startInput), continueEvent);
    const stale = step(
      creating.state,
      CheckoutEvent.CheckoutCreated({ operationId: 999, start: checkout() })
    );
    expect(stale.state).toEqual(creating.state);
    expect(stale.commands).toEqual([]);
  });

  test("the hold clock does nothing before a hold exists", () => {
    const details = startCheckout(startInput);
    expect(
      step(
        details,
        CheckoutEvent.HoldTimerElapsed({ now: holdExpiresAtMillis + 1 })
      ).state
    ).toEqual(details);
    const creating = run(details, continueEvent).state;
    expect(
      step(
        creating,
        CheckoutEvent.HoldTimerElapsed({ now: holdExpiresAtMillis + 1 })
      ).state
    ).toEqual(creating);
  });
});

describe("unconfirmed create", () => {
  test("committed, response lost: retry resends the identical request and resumes", () => {
    const creating = run(startCheckout(startInput), continueEvent);
    const first = commandOf(creating, "CreateCheckout");
    const lost = run(
      creating.state,
      failed(first.operationId, BookingProblem.Unconfirmed())
    );
    expect(lost.state).toMatchObject({ _tag: "Uncertain", retrying: false });
    expect(lost.commands).toEqual([]);

    const retried = run(lost.state, CheckoutEvent.Retry());
    const resent = commandOf(retried, "CreateCheckout");
    expect(resent.request).toEqual(first.request);
    expect(resent.referralCode).toEqual(first.referralCode);
    expect(retried.state).toMatchObject({ _tag: "Uncertain", retrying: true });
    expect(step(retried.state, CheckoutEvent.Retry()).commands).toEqual([]);

    const resumed = run(
      retried.state,
      CheckoutEvent.CheckoutCreated({
        operationId: resent.operationId,
        start: checkout(),
      })
    );
    expect(review(resumed).checkout.orderId).toBe("order-1");
    expect(tags(resumed)).toContain("LoadLegalDocuments");
  });

  test("the lost answer to the first send is dropped once a retry runs", () => {
    const creating = run(startCheckout(startInput), continueEvent);
    const first = commandOf(creating, "CreateCheckout");
    const retried = run(
      creating.state,
      failed(first.operationId, BookingProblem.Unconfirmed()),
      CheckoutEvent.Retry()
    );
    const late = step(
      retried.state,
      CheckoutEvent.CheckoutCreated({
        operationId: first.operationId,
        start: checkout(),
      })
    );
    expect(late.state).toEqual(retried.state);
  });

  test("a resend that fails without settling anything stays uncertain", () => {
    const creating = run(startCheckout(startInput), continueEvent);
    const retried = run(
      creating.state,
      failed(
        lastOperation(creating, "CreateCheckout"),
        BookingProblem.Unconfirmed()
      ),
      CheckoutEvent.Retry()
    );
    const result = run(
      retried.state,
      failed(
        lastOperation(retried, "CreateCheckout"),
        BookingProblem.Retryable({ kind: "connection" })
      )
    );
    expect(result.state).toMatchObject({
      _tag: "Uncertain",
      retrying: false,
      notice: Option.some("connection"),
    });
  });

  test("a resend answered with a conflict restarts, since no payment can have started", () => {
    const creating = run(startCheckout(startInput), continueEvent);
    const retried = run(
      creating.state,
      failed(
        lastOperation(creating, "CreateCheckout"),
        BookingProblem.Unconfirmed()
      ),
      CheckoutEvent.Retry()
    );
    const result = step(
      retried.state,
      failed(
        lastOperation(retried, "CreateCheckout"),
        BookingProblem.Restart({ reason: "checkout_conflict" })
      )
    );
    expect(result.state).toMatchObject({
      _tag: "Restart",
      reason: "checkout_conflict",
    });
  });

  test("the hold clock does nothing while a create is unsettled", () => {
    const creating = run(startCheckout(startInput), continueEvent);
    const lost = run(
      creating.state,
      failed(
        lastOperation(creating, "CreateCheckout"),
        BookingProblem.Unconfirmed()
      )
    );
    expect(
      step(
        lost.state,
        CheckoutEvent.HoldTimerElapsed({ now: holdExpiresAtMillis + 1 })
      ).state
    ).toEqual(lost.state);
  });
});

describe("review", () => {
  test("a created hold loads the legal documents and can't be paid before consent", () => {
    const result = held();
    const state = review(result);
    expect(state.checkout).toMatchObject({
      orderId: "order-1",
      payStateToken: "token-1",
      holdExpiresAt: "2026-11-20T09:10:00.000Z",
      appliedDiscountCode: Option.none(),
      priceReview: Option.none(),
    });
    expect(commandOf(result, "LoadLegalDocuments").locale).toBe("cs-CZ");
    expect(state.legal._tag).toBe("Loading");
    expect(canPay(state)).toBe(false);
    expect(step(state, CheckoutEvent.Pay()).commands).toEqual([]);
  });

  test("consent binds to the loaded documents' hashes and enables pay", () => {
    const state = review(consented());
    expect(state.consent).toEqual(
      Option.some([
        { key: "terms-and-conditions", hash: "terms-hash-1" },
        { key: "operating-rules", hash: "rules-hash-1" },
      ])
    );
    expect(canPay(state)).toBe(true);
    const unticked = review(
      run(state, CheckoutEvent.ToggleConsent({ accepted: false }))
    );
    expect(unticked.consent).toEqual(Option.none());
    expect(canPay(unticked)).toBe(false);
  });

  test("the checkbox can't be ticked before the documents load", () => {
    const state = review(held());
    expect(
      review(run(state, CheckoutEvent.ToggleConsent({ accepted: true })))
        .consent
    ).toEqual(Option.none());
  });

  test("a failed document load can be reloaded", () => {
    const entered = held();
    const failedLoad = run(
      entered.state,
      failed(
        lastOperation(entered, "LoadLegalDocuments"),
        BookingProblem.Retryable({ kind: "connection" })
      )
    );
    expect(review(failedLoad).legal).toEqual(LegalDocuments.Failed());
    const reloaded = run(
      failedLoad.state,
      CheckoutEvent.ReloadLegalDocuments()
    );
    expect(review(reloaded).legal._tag).toBe("Loading");
    expect(tags(reloaded)).toEqual(["LoadLegalDocuments"]);
    expect(
      step(review(held()), CheckoutEvent.ReloadLegalDocuments()).commands
    ).toEqual([]);
  });

  test("pay submits legal consent with the accepted document versions and the referral code", () => {
    const result = paid(consented().state);
    const command = commandOf(result, "SubmitCheckout");
    expect(command.request).toEqual({
      locale: "cs-CZ",
      payStateToken: "token-1",
      legalConsent: true,
      acceptedLegalDocuments: [
        { key: "terms-and-conditions", hash: "terms-hash-1" },
        { key: "operating-rules", hash: "rules-hash-1" },
      ],
    });
    expect(command.referralCode).toEqual(Option.some(referralCode));
    expect(canPay(review(result))).toBe(false);
    expect(step(result.state, CheckoutEvent.Pay()).commands).toEqual([]);
  });

  test("pay sends early-performance consent explicitly when the booking needs it", () => {
    const result = paid(
      consented(
        checkout({
          earlyPerformanceConsent: {
            required: true,
            requiredFrom: "2026-12-04T09:00:00.000Z",
          },
        })
      ).state
    );
    expect(
      commandOf(result, "SubmitCheckout").request.earlyPerformanceConsent
    ).toBe(true);
  });

  test("pay submits the saved-card choice on a payable reservation", () => {
    const selected = run(
      consented().state,
      CheckoutEvent.SavedCardSelected({ savedCardId: "contract-saved-1" })
    );
    const result = paid(selected.state);
    expect(commandOf(result, "SubmitCheckout").request.savedCardId).toBe(
      "contract-saved-1"
    );
  });

  test("an unsettled saved-card payment retries with the same selected card", () => {
    const selected = run(
      consented().state,
      CheckoutEvent.SavedCardSelected({ savedCardId: "contract-saved-1" })
    );
    const sent = paid(selected.state);
    const first = commandOf(sent, "SubmitCheckout");
    const lost = run(
      sent.state,
      failed(first.operationId, BookingProblem.Unconfirmed())
    );
    const retried = run(lost.state, CheckoutEvent.Retry());
    expect(commandOf(retried, "SubmitCheckout").request).toEqual(first.request);
  });

  test("clearing the saved-card choice uses ordinary card payment", () => {
    const selected = run(
      consented().state,
      CheckoutEvent.SavedCardSelected({ savedCardId: "contract-saved-1" }),
      CheckoutEvent.SavedCardSelected({ savedCardId: undefined })
    );
    const result = paid(selected.state);
    expect(commandOf(result, "SubmitCheckout").request).not.toHaveProperty(
      "savedCardId"
    );
  });

  test("a free reservation never submits a saved-card ID", () => {
    const selected = run(
      consented(checkout({ summary: summary(0) })).state,
      CheckoutEvent.SavedCardSelected({ savedCardId: "contract-saved-1" })
    );
    const result = paid(selected.state);
    expect(commandOf(result, "SubmitCheckout").request).not.toHaveProperty(
      "savedCardId"
    );
  });

  test("opens payment with an app return URL when the status URL is on the site", () => {
    const paying = paid(consented().state);
    const result = run(
      paying.state,
      CheckoutEvent.Submitted({
        operationId: lastOperation(paying, "SubmitCheckout"),
        submission: {
          status: "payment_required",
          orderId: "order-1",
          paymentUrl: "https://gateway.example.test/pay/1",
          statusUrl:
            "https://workspace.example.test/cs/reservation/status?order=order-1",
        },
      })
    );
    expect(commandOf(result, "OpenPayment")).toMatchObject({
      orderId: "order-1",
      paymentUrl: "https://gateway.example.test/pay/1",
      returnUrl: "deskohub://reservations/order-1?after=payment",
    });
  });

  test("a status URL in the app's scheme is the payment page's return URL", () => {
    const paying = paid(consented().state);
    const result = run(
      paying.state,
      CheckoutEvent.Submitted({
        operationId: lastOperation(paying, "SubmitCheckout"),
        submission: {
          status: "payment_required",
          orderId: "order-1",
          paymentUrl: "https://gateway.example.test/pay/1",
          statusUrl: "deskohub://reservations/order-1",
        },
      })
    );
    expect(commandOf(result, "OpenPayment").returnUrl).toBe(
      "deskohub://reservations/order-1"
    );
  });

  test.each(["returned", "dismissed"] as const)(
    "a payment page that %s shows the order's status",
    (outcome) => {
      const paying = paid(consented().state);
      const opened = run(
        paying.state,
        CheckoutEvent.Submitted({
          operationId: lastOperation(paying, "SubmitCheckout"),
          submission: {
            status: "payment_required",
            orderId: "order-1",
            paymentUrl: "https://gateway.example.test/pay/1",
            statusUrl: "deskohub://reservations/order-1",
          },
        })
      );
      const result = step(
        opened.state,
        CheckoutEvent.PaymentEnded({
          operationId: lastOperation(opened, "OpenPayment"),
          result: outcome,
        })
      );
      expect(result.state).toEqual({
        _tag: "Done",
        orderId: "order-1",
      } as CheckoutState);
    }
  );

  test("while the payment page opens, the review it left stays, its submit still pending", () => {
    const paying = paid(consented().state);
    const opened = run(
      paying.state,
      CheckoutEvent.Submitted({
        operationId: lastOperation(paying, "SubmitCheckout"),
        submission: {
          status: "payment_required",
          orderId: "order-1",
          paymentUrl: "https://gateway.example.test/pay/1",
          statusUrl: "deskohub://reservations/order-1",
        },
      })
    );
    expect(opened.state._tag).toBe("Paying");
    const review = (opened.state as PayingState).review;
    expect(review).toBe(paying.state as ReviewState);
    expect(Option.map(review.pending, ({ _tag }) => _tag)).toEqual(
      Option.some("SubmitCheckout")
    );
  });

  test("a payment page that can't open can be opened again", () => {
    const paying = paid(consented().state);
    const opened = run(
      paying.state,
      CheckoutEvent.Submitted({
        operationId: lastOperation(paying, "SubmitCheckout"),
        submission: {
          status: "payment_required",
          orderId: "order-1",
          paymentUrl: "https://gateway.example.test/pay/1",
          statusUrl: "deskohub://reservations/order-1",
        },
      })
    );
    const unavailable = run(
      opened.state,
      failed(
        lastOperation(opened, "OpenPayment"),
        BookingProblem.Retryable({ kind: "payment_browser" })
      )
    );
    expect(unavailable.state).toMatchObject({
      _tag: "Paying",
      notice: Option.some("payment_browser"),
    });
    const reopened = run(unavailable.state, CheckoutEvent.Retry());
    expect(tags(reopened)).toEqual(["OpenPayment"]);
    expect(lastOperation(reopened, "OpenPayment")).not.toBe(
      lastOperation(opened, "OpenPayment")
    );
    expect(step(reopened.state, CheckoutEvent.Retry()).commands).toEqual([]);
    expect(
      step(
        reopened.state,
        CheckoutEvent.HoldTimerElapsed({ now: holdExpiresAtMillis + 1 })
      ).state
    ).toEqual(reopened.state);
  });

  test("a zero total paid skips the payment page and forgets a used referral code", () => {
    const paying = paid(consented().state);
    const result = run(
      paying.state,
      CheckoutEvent.Submitted({
        operationId: lastOperation(paying, "SubmitCheckout"),
        submission: {
          status: "paid",
          orderId: "order-1",
          statusUrl: "deskohub://reservations/order-1",
          rememberedReferralCodeUsed: true,
        },
      })
    );
    expect(result.state).toEqual({
      _tag: "Done",
      orderId: "order-1",
    } as CheckoutState);
    expect(result.commands.slice(-2)).toEqual([
      expect.objectContaining({
        _tag: "UpdateRememberedReferral",
        update: RememberedReferralUpdate.Forget(),
      }),
      expect.objectContaining({
        _tag: "TrackBookingSubmitted",
        family: "cowork",
      }),
    ]);
  });

  test("a price changed at submission needs acceptance before paying again", () => {
    const paying = paid(consented().state);
    const result = run(
      paying.state,
      CheckoutEvent.Submitted({
        operationId: lastOperation(paying, "SubmitCheckout"),
        submission: checkout({
          status: "price_review",
          payStateToken: "token-2",
          summary: summary(40000),
          ...priceReview,
        }),
      })
    );
    const state = review(result);
    expect(state.checkout.payStateToken).toBe("token-2");
    expect(state.checkout.priceReview).toEqual(
      Option.some(priceReview.priceReview.changedKeys)
    );
    expect(state.pending).toEqual(Option.none());
    expect(Option.isSome(state.consent)).toBe(true);
    expect(canPay(state)).toBe(false);

    const accepting = run(state, CheckoutEvent.AcceptPrice());
    expect(commandOf(accepting, "AcceptPriceChange").request).toEqual({
      locale: "cs-CZ",
      payStateToken: "token-2",
    });
    expect(canPay(review(accepting))).toBe(false);
    const accepted = run(
      accepting.state,
      CheckoutEvent.PriceAccepted({
        operationId: lastOperation(accepting, "AcceptPriceChange"),
        checkout: checkout({
          payStateToken: "token-3",
          summary: summary(40000),
        }),
      })
    );
    expect(canPay(review(accepted))).toBe(true);
    expect(
      commandOf(paid(accepted.state), "SubmitCheckout").request.payStateToken
    ).toBe("token-3");
  });

  test("a price changed before the hold was created needs acceptance first", () => {
    const entered = held(checkout({ status: "price_review", ...priceReview }));
    const loaded = run(
      entered.state,
      CheckoutEvent.LegalDocumentsLoaded({
        operationId: lastOperation(entered, "LoadLegalDocuments"),
        documents,
      }),
      CheckoutEvent.ToggleConsent({ accepted: true })
    );
    expect(review(loaded).checkout.priceReview).toEqual(
      Option.some(priceReview.priceReview.changedKeys)
    );
    expect(canPay(review(loaded))).toBe(false);
    expect(step(loaded.state, CheckoutEvent.Pay()).commands).toEqual([]);
  });

  test("accept price does nothing without a price to review", () => {
    expect(
      step(consented().state, CheckoutEvent.AcceptPrice()).commands
    ).toEqual([]);
  });
});

describe("codes", () => {
  const applying = (input = " SAVE10 ") =>
    run(
      consented().state,
      CheckoutEvent.CodeChanged({ input }),
      CheckoutEvent.ApplyCode()
    );

  test("apply sends the trimmed code with the current token and blocks pay", () => {
    const result = applying();
    const command = commandOf(result, "ApplyDiscountCode");
    expect(command.request).toEqual({
      locale: "cs-CZ",
      payStateToken: "token-1",
      code: "SAVE10",
    });
    expect(command.referralCode).toEqual(Option.some(referralCode));
    const state = review(result);
    expect(state.code.status).toEqual(CodeStatus.Applying());
    expect(canPay(state)).toBe(false);
    expect(step(state, CheckoutEvent.Pay()).commands).toEqual([]);
    expect(step(state, CheckoutEvent.ApplyCode()).commands).toEqual([]);
  });

  test("an empty code isn't sent", () => {
    expect(
      applying("   ").commands.filter(
        ({ _tag }) => _tag === "ApplyDiscountCode"
      )
    ).toEqual([]);
  });

  test("an applied code replaces the token and summary; the hold's end stays", () => {
    const sent = applying();
    const result = run(
      sent.state,
      CheckoutEvent.CodeApplied({
        operationId: lastOperation(sent, "ApplyDiscountCode"),
        result: {
          ...checkout({
            payStateToken: "token-2",
            // A new token brings its own expiry; the hold's end doesn't move.
            expiresAt: "2026-11-20T09:22:00.000Z",
            appliedDiscountCode: { code: "SAVE10", discountId: "discount-1" },
            summary: summary(30000),
            earlyPerformanceConsent: {
              required: true,
              requiredFrom: "2026-12-04T09:00:00.000Z",
            },
          }),
          discountCode: "applied",
        },
      })
    );
    const state = review(result);
    expect(state.code).toEqual({
      input: " SAVE10 ",
      status: CodeStatus.Applied({ outcome: "applied" }),
    });
    expect(state.checkout).toMatchObject({
      payStateToken: "token-2",
      holdExpiresAt: "2026-11-20T09:10:00.000Z",
      summary: summary(30000),
      appliedDiscountCode: Option.some({
        code: "SAVE10",
        discountId: "discount-1",
      }),
      earlyPerformanceConsent: { required: true },
    });
    expect(asksHoldAt(state, holdExpiresAtMillis - 1)).toBe(false);
    expect(asksHoldAt(state, holdExpiresAtMillis)).toBe(true);
    // The tick didn't ask to start early, which this booking now needs.
    expect(state.consent).toEqual(Option.none());
    expect(canPay(state)).toBe(false);
    const submit = commandOf(
      run(
        state,
        CheckoutEvent.ToggleConsent({ accepted: true }),
        CheckoutEvent.Pay()
      ),
      "SubmitCheckout"
    );
    expect(submit.request.payStateToken).toBe("token-2");
    expect(submit.request.earlyPerformanceConsent).toBe(true);
  });

  test("a code answered with a price review isn't applied until the customer re-applies", () => {
    const sent = applying();
    const result = run(
      sent.state,
      CheckoutEvent.CodeApplied({
        operationId: lastOperation(sent, "ApplyDiscountCode"),
        result: checkout({
          status: "price_review",
          payStateToken: "token-2",
          ...priceReview,
        }),
      })
    );
    const state = review(result);
    expect(state.code).toEqual({
      input: " SAVE10 ",
      status: CodeStatus.AwaitingPriceAcceptance(),
    });
    expect(canPay(state)).toBe(false);
    const accepting = run(state, CheckoutEvent.AcceptPrice());
    const accepted = run(
      accepting.state,
      CheckoutEvent.PriceAccepted({
        operationId: lastOperation(accepting, "AcceptPriceChange"),
        checkout: checkout({ payStateToken: "token-3" }),
      })
    );
    expect(review(accepted).code.status).toEqual(
      CodeStatus.AwaitingPriceAcceptance()
    );
    const reapplied = run(accepted.state, CheckoutEvent.ApplyCode());
    expect(commandOf(reapplied, "ApplyDiscountCode").request).toEqual({
      locale: "cs-CZ",
      payStateToken: "token-3",
      code: "SAVE10",
    });
  });

  test("an accepted referral code is remembered and sent with later steps", () => {
    const sent = applying("FRIEND-77");
    const result = run(
      sent.state,
      CheckoutEvent.CodeApplied({
        operationId: lastOperation(sent, "ApplyDiscountCode"),
        result: {
          ...checkout({
            payStateToken: "token-2",
            rememberReferralCode: "FRIEND-77" as ReferralCode,
          }),
          discountCode: "referral_accepted",
        },
      })
    );
    expect(commandOf(result, "UpdateRememberedReferral").update).toEqual(
      RememberedReferralUpdate.Remember({ code: "FRIEND-77" as ReferralCode })
    );
    expect(review(result).code.status).toEqual(
      CodeStatus.Applied({ outcome: "referral_accepted" })
    );
    expect(
      commandOf(paid(result.state), "SubmitCheckout").referralCode
    ).toEqual(Option.some("FRIEND-77" as ReferralCode));
  });

  test("a rejected code with a replacement token adopts only the token: summary and hold stay", () => {
    const sent = applying();
    const result = run(
      sent.state,
      failed(
        lastOperation(sent, "ApplyDiscountCode"),
        BookingProblem.CodeRejected({
          reason: "ineligible",
          replacement: Option.some({ payStateToken: "token-2" }),
        })
      )
    );
    const state = review(result);
    expect(state.code).toEqual({
      input: " SAVE10 ",
      status: CodeStatus.Rejected({ reason: "ineligible" }),
    });
    expect(state.checkout).toMatchObject({
      payStateToken: "token-2",
      holdExpiresAt: "2026-11-20T09:10:00.000Z",
      summary: summary(35000),
    });
    expect(canPay(state)).toBe(true);
    expect(asksHoldAt(state, holdExpiresAtMillis - 1)).toBe(false);
    expect(asksHoldAt(state, holdExpiresAtMillis)).toBe(true);
  });

  test("a rejected code without a replacement keeps the current token", () => {
    const sent = applying();
    const result = run(
      sent.state,
      failed(
        lastOperation(sent, "ApplyDiscountCode"),
        BookingProblem.CodeRejected({
          reason: "already_attributed",
          replacement: Option.none(),
        })
      )
    );
    expect(review(result).checkout.payStateToken).toBe("token-1");
    expect(canPay(review(result))).toBe(true);
  });

  test("an unknown code stays retryable: the same input can be applied again", () => {
    const sent = applying();
    const rejected = run(
      sent.state,
      failed(
        lastOperation(sent, "ApplyDiscountCode"),
        BookingProblem.CodeRejected({
          reason: "unavailable",
          replacement: Option.none(),
        })
      )
    );
    const again = run(rejected.state, CheckoutEvent.ApplyCode());
    expect(commandOf(again, "ApplyDiscountCode").request.code).toBe("SAVE10");
  });

  test("editing a rejected code clears its status", () => {
    const sent = applying();
    const rejected = run(
      sent.state,
      failed(
        lastOperation(sent, "ApplyDiscountCode"),
        BookingProblem.CodeRejected({
          reason: "ineligible",
          replacement: Option.none(),
        })
      ),
      CheckoutEvent.CodeChanged({ input: "OTHER" })
    );
    expect(review(rejected).code).toEqual({
      input: "OTHER",
      status: CodeStatus.Idle(),
    });
  });

  test("a code that fails without an answer can be retried as sent", () => {
    const sent = applying();
    const first = commandOf(sent, "ApplyDiscountCode");
    const notice = run(
      sent.state,
      failed(
        first.operationId,
        BookingProblem.Retryable({ kind: "rate_limited" })
      )
    );
    const state = review(notice);
    expect(state.code.status).toEqual(CodeStatus.Idle());
    expect(state.notice).toMatchObject(
      Option.some({ _tag: "Retryable", kind: "rate_limited" })
    );
    expect(canPay(state)).toBe(true);
    const retried = run(notice.state, CheckoutEvent.Retry());
    expect(commandOf(retried, "ApplyDiscountCode").request).toEqual(
      first.request
    );
    expect(review(retried).code.status).toEqual(CodeStatus.Applying());
  });

  test("a code whose answer was lost resumes when the resend answers", () => {
    const sent = applying();
    const first = commandOf(sent, "ApplyDiscountCode");
    const retried = run(
      sent.state,
      failed(first.operationId, BookingProblem.Unconfirmed()),
      CheckoutEvent.Retry()
    );
    expect(commandOf(retried, "ApplyDiscountCode").request).toEqual(
      first.request
    );
    const result = run(
      retried.state,
      CheckoutEvent.CodeApplied({
        operationId: lastOperation(retried, "ApplyDiscountCode"),
        result: {
          ...checkout({ payStateToken: "token-2" }),
          discountCode: "applied",
        },
      })
    );
    expect(review(result).code.status).toEqual(
      CodeStatus.Applied({ outcome: "applied" })
    );
    expect(review(result).checkout.payStateToken).toBe("token-2");
  });

  test("a code whose answer was lost restarts when the hold runs out", () => {
    const sent = applying();
    const lost = run(
      sent.state,
      failed(
        lastOperation(sent, "ApplyDiscountCode"),
        BookingProblem.Unconfirmed()
      )
    );
    expect(
      step(
        lost.state,
        CheckoutEvent.HoldTimerElapsed({ now: holdExpiresAtMillis - 1 })
      ).state
    ).toEqual(lost.state);
    const asking = run(
      lost.state,
      CheckoutEvent.HoldTimerElapsed({ now: holdExpiresAtMillis })
    );
    // The lost answer can't have moved the hold, so the review asks for it.
    expect(tags(asking)).toEqual(["CheckHold"]);
    expect(review(asking).pending).toEqual(Option.none());
    expect(canPay(review(asking))).toBe(false);
    expect(holdAnswered(lost.state, released).state._tag).toBe("Restart");
  });
});

describe("clearing a code", () => {
  const appliedDiscountCode = { code: "SAVE10", discountId: "discount-1" };
  const withCode = (overrides: Partial<CustomerCheckout> = {}) =>
    consented(
      checkout({ appliedDiscountCode, summary: summary(31500), ...overrides })
    );
  const clearing = (overrides: Partial<CustomerCheckout> = {}) =>
    run(withCode(overrides).state, CheckoutEvent.ClearCode());
  /** The server's answer to a clear of a code that was in the price. */
  const cleared = checkout({
    status: "price_review",
    payStateToken: "token-2",
    expiresAt: "2026-11-20T09:24:00.000Z",
    ...priceReview,
  });

  test("clear sends the current token and blocks Pay and other writes", () => {
    const result = clearing();
    expect(commandOf(result, "ClearDiscountCode").request).toEqual({
      locale: "cs-CZ",
      payStateToken: "token-1",
    });
    const state = review(result);
    expect(canPay(state)).toBe(false);
    expect(step(state, CheckoutEvent.Pay()).commands).toEqual([]);
    expect(step(state, CheckoutEvent.ClearCode()).commands).toEqual([]);
    expect(
      run(
        state,
        CheckoutEvent.CodeChanged({ input: "OTHER" }),
        CheckoutEvent.ApplyCode()
      ).commands
    ).toEqual([]);
  });

  test("nothing is sent without an applied code, or while a changed price waits", () => {
    expect(
      tags(run(consented().state, CheckoutEvent.ClearCode()))
    ).not.toContain("ClearDiscountCode");
    expect(
      tags(clearing({ status: "price_review", ...priceReview }))
    ).not.toContain("ClearDiscountCode");
  });

  test("a cleared code empties the field and replaces the checkout; Pay waits for the price", () => {
    const sent = clearing();
    const result = run(
      sent.state,
      CheckoutEvent.CodeCleared({
        operationId: lastOperation(sent, "ClearDiscountCode"),
        checkout: cleared,
      })
    );
    const state = review(result);
    expect(state.code).toEqual({ input: "", status: CodeStatus.Idle() });
    expect(state.checkout).toMatchObject({
      payStateToken: "token-2",
      holdExpiresAt: "2026-11-20T09:10:00.000Z",
      appliedDiscountCode: Option.none(),
      summary: summary(35000),
      priceReview: Option.some(priceReview.priceReview.changedKeys),
    });
    expect(Option.isSome(state.consent)).toBe(true);
    expect(canPay(state)).toBe(false);
    expect(step(state, CheckoutEvent.Pay()).commands).toEqual([]);
    expect(asksHoldAt(state, holdExpiresAtMillis)).toBe(true);

    const accepting = run(state, CheckoutEvent.AcceptPrice());
    expect(
      commandOf(accepting, "AcceptPriceChange").request.payStateToken
    ).toBe("token-2");
    const accepted = run(
      accepting.state,
      CheckoutEvent.PriceAccepted({
        operationId: lastOperation(accepting, "AcceptPriceChange"),
        checkout: checkout({ payStateToken: "token-3" }),
      })
    );
    expect(canPay(review(accepted))).toBe(true);
    expect(
      commandOf(run(accepted.state, CheckoutEvent.Pay()), "SubmitCheckout")
        .request.payStateToken
    ).toBe("token-3");
  });

  test("a clear answered with the checkout unchanged leaves it payable", () => {
    const sent = clearing();
    const result = run(
      sent.state,
      CheckoutEvent.CodeCleared({
        operationId: lastOperation(sent, "ClearDiscountCode"),
        checkout: checkout(),
      })
    );
    expect(review(result).code).toEqual({
      input: "",
      status: CodeStatus.Idle(),
    });
    expect(canPay(review(result))).toBe(true);
  });

  test.each(["service_unavailable", "connection"] as const)(
    "a clear that fails as %s keeps the checkout and retries as sent",
    (kind) => {
      const sent = clearing();
      const command = commandOf(sent, "ClearDiscountCode");
      const result = run(
        sent.state,
        failed(command.operationId, BookingProblem.Retryable({ kind }))
      );
      const state = review(result);
      expect(state.checkout).toMatchObject({
        payStateToken: "token-1",
        appliedDiscountCode: Option.some(appliedDiscountCode),
        summary: summary(31500),
      });
      expect(state.notice).toEqual(
        Option.some(ReviewNotice.Retryable({ kind, command }))
      );
      expect(canPay(state)).toBe(true);
      const retried = run(state, CheckoutEvent.Retry());
      expect(commandOf(retried, "ClearDiscountCode").request).toEqual(
        command.request
      );
    }
  );

  test("a clear refused for a pending price keeps the code and waits for the price", () => {
    const sent = clearing();
    const state = review(
      run(
        sent.state,
        failed(
          lastOperation(sent, "ClearDiscountCode"),
          BookingProblem.PriceReviewPending()
        )
      )
    );
    expect(state.checkout.appliedDiscountCode).toEqual(
      Option.some(appliedDiscountCode)
    );
    expect(state.checkout.payStateToken).toBe("token-1");
    expect(Option.isSome(state.checkout.priceReview)).toBe(true);
    expect(canPay(state)).toBe(false);
  });

  test.each([
    [
      "an expired hold restarts",
      BookingProblem.Restart({ reason: "hold_expired" }),
      "Restart",
    ],
    [
      "a payment in progress shows the status",
      BookingProblem.ShowStatus(),
      "Done",
    ],
  ] as const)("%s", (_name, problem, tag) => {
    const sent = clearing();
    expect(
      step(
        sent.state,
        failed(lastOperation(sent, "ClearDiscountCode"), problem)
      ).state._tag
    ).toBe(tag);
  });

  test("a clear whose answer was lost resumes when the resend answers", () => {
    const sent = clearing();
    const command = commandOf(sent, "ClearDiscountCode");
    const lost = run(
      sent.state,
      failed(command.operationId, BookingProblem.Unconfirmed())
    );
    expect(lost.state._tag).toBe("Uncertain");
    expect(step(lost.state, CheckoutEvent.ClearCode()).commands).toEqual([]);
    const resent = run(lost.state, CheckoutEvent.Retry());
    const resend = commandOf(resent, "ClearDiscountCode");
    expect(resend.request).toEqual(command.request);
    const settled = run(
      resent.state,
      CheckoutEvent.CodeCleared({
        operationId: resend.operationId,
        checkout: cleared,
      })
    );
    expect(review(settled).checkout.payStateToken).toBe("token-2");
    expect(review(settled).code).toEqual({
      input: "",
      status: CodeStatus.Idle(),
    });
  });

  test("the hold runs out while a clear runs", () => {
    expect(asksHoldAt(clearing().state, holdExpiresAtMillis)).toBe(true);
  });

  test("an answer to another operation is dropped", () => {
    const sent = clearing();
    expect(
      step(
        sent.state,
        CheckoutEvent.CodeCleared({ operationId: 999, checkout: cleared })
      ).state
    ).toEqual(sent.state);
  });
});

describe("legal documents and consent", () => {
  test("changed documents reload, clear the checkbox and need consent again", () => {
    const paying = paid(consented().state);
    const changed = run(
      paying.state,
      failed(
        lastOperation(paying, "SubmitCheckout"),
        BookingProblem.LegalDocumentsChanged()
      )
    );
    const state = review(changed);
    expect(state.consent).toEqual(Option.none());
    expect(state.legal._tag).toBe("Loading");
    expect(state.notice).toEqual(
      Option.some({ _tag: "LegalDocumentsChanged" } as never)
    );
    expect(canPay(state)).toBe(false);

    const reloaded = run(
      changed.state,
      CheckoutEvent.LegalDocumentsLoaded({
        operationId: lastOperation(changed, "LoadLegalDocuments"),
        documents: changedDocuments,
      }),
      CheckoutEvent.ToggleConsent({ accepted: true }),
      CheckoutEvent.Pay()
    );
    expect(
      commandOf(reloaded, "SubmitCheckout").request.acceptedLegalDocuments
    ).toEqual([
      { key: "terms-and-conditions", hash: "terms-hash-2" },
      { key: "operating-rules", hash: "rules-hash-1" },
    ]);
  });

  test("an older document load's answer is dropped once a reload runs", () => {
    const entered = held();
    const firstLoad = lastOperation(entered, "LoadLegalDocuments");
    const failedLoad = run(
      entered.state,
      failed(firstLoad, BookingProblem.Retryable({ kind: "connection" }))
    );
    const reloading = run(
      failedLoad.state,
      CheckoutEvent.ReloadLegalDocuments()
    );
    const late = step(
      reloading.state,
      CheckoutEvent.LegalDocumentsLoaded({ operationId: firstLoad, documents })
    );
    expect(late.state).toEqual(reloading.state);
  });

  test("missing legal consent unticks the checkbox and says why", () => {
    const paying = paid(consented().state);
    const result = run(
      paying.state,
      failed(
        lastOperation(paying, "SubmitCheckout"),
        BookingProblem.ConsentRequired({ consent: "legal" })
      )
    );
    const state = review(result);
    expect(state.consent).toEqual(Option.none());
    expect(state.notice).toMatchObject(
      Option.some({ _tag: "ConsentRequired", consent: "legal" })
    );
  });

  test("missing early-performance consent makes the next submit send it", () => {
    const paying = paid(consented().state);
    const result = run(
      paying.state,
      failed(
        lastOperation(paying, "SubmitCheckout"),
        BookingProblem.ConsentRequired({ consent: "early_performance" })
      ),
      CheckoutEvent.ToggleConsent({ accepted: true }),
      CheckoutEvent.Pay()
    );
    expect(
      commandOf(result, "SubmitCheckout").request.earlyPerformanceConsent
    ).toBe(true);
  });
});

describe("status and pending price review from every command", () => {
  const codeSent = () =>
    run(
      consented().state,
      CheckoutEvent.CodeChanged({ input: "SAVE10" }),
      CheckoutEvent.ApplyCode()
    );
  const acceptSent = () => {
    const entered = consented(
      checkout({ status: "price_review", ...priceReview })
    );
    return run(entered.state, CheckoutEvent.AcceptPrice());
  };
  const submitSent = () => paid(consented().state);

  test.each([
    ["code", codeSent, "ApplyDiscountCode"],
    ["price acceptance", acceptSent, "AcceptPriceChange"],
    ["submit", submitSent, "SubmitCheckout"],
  ] as const)(
    "a %s answered payment in progress or not payable shows the status",
    (_name, sent, tag) => {
      const result = sent();
      const next = step(
        result.state,
        failed(lastOperation(result, tag), BookingProblem.ShowStatus())
      );
      expect(next.state).toEqual({
        _tag: "Done",
        orderId: "order-1",
      } as CheckoutState);
    }
  );

  test.each([
    [
      "code",
      codeSent,
      "ApplyDiscountCode",
      CodeStatus.AwaitingPriceAcceptance(),
    ],
    ["submit", submitSent, "SubmitCheckout", CodeStatus.Idle()],
  ] as const)(
    "a %s answered price review pending asks to accept the price",
    (_name, sent, tag, codeStatus) => {
      const result = sent();
      const next = run(
        result.state,
        failed(lastOperation(result, tag), BookingProblem.PriceReviewPending())
      );
      const state = review(next);
      expect(state.code.status).toEqual(codeStatus);
      expect(Option.isSome(state.checkout.priceReview)).toBe(true);
      expect(canPay(state)).toBe(false);
      expect(tags(run(next.state, CheckoutEvent.AcceptPrice()))).toContain(
        "AcceptPriceChange"
      );
    }
  );

  test.each([
    ["code", codeSent, "ApplyDiscountCode"],
    ["price acceptance", acceptSent, "AcceptPriceChange"],
    ["submit", submitSent, "SubmitCheckout"],
  ] as const)("a %s answered hold expired restarts", (_name, sent, tag) => {
    const result = sent();
    const next = step(
      result.state,
      failed(
        lastOperation(result, tag),
        BookingProblem.Restart({ reason: "hold_expired" })
      )
    );
    expect(next.state).toMatchObject({
      _tag: "Restart",
      reason: "hold_expired",
    });
  });
});

describe("retry after a change", () => {
  test("unticking the checkbox drops a retry that would resend the consent", () => {
    const sent = paid(consented().state);
    const notice = run(
      sent.state,
      failed(
        lastOperation(sent, "SubmitCheckout"),
        BookingProblem.Retryable({ kind: "session_required" })
      ),
      CheckoutEvent.ToggleConsent({ accepted: false })
    );
    expect(review(notice).notice).toEqual(Option.none());
    expect(step(notice.state, CheckoutEvent.Retry()).commands).toEqual([]);
  });

  test("editing the code drops a retry of the code sent before", () => {
    const sent = run(
      consented().state,
      CheckoutEvent.CodeChanged({ input: "SAVE10" }),
      CheckoutEvent.ApplyCode()
    );
    const edited = run(
      sent.state,
      failed(
        lastOperation(sent, "ApplyDiscountCode"),
        BookingProblem.Retryable({ kind: "connection" })
      ),
      CheckoutEvent.CodeChanged({ input: "SAVE20" })
    );
    expect(step(edited.state, CheckoutEvent.Retry()).commands).toEqual([]);
  });
});

describe("advisor regressions", () => {
  test.each(["service_unavailable", "service_unavailable_released"] as const)(
    "a create that failed as %s may have held the selection, so only an identical resend follows",
    (kind) => {
      const creating = run(startCheckout(startInput), continueEvent);
      const first = commandOf(creating, "CreateCheckout");
      const failedCreate = run(
        creating.state,
        failed(first.operationId, BookingProblem.Retryable({ kind }))
      );
      expect(failedCreate.state).toMatchObject({
        _tag: "Uncertain",
        notice: Option.some(kind),
      });
      expect(step(failedCreate.state, continueEvent).commands).toEqual([]);
      expect(
        commandOf(
          run(failedCreate.state, CheckoutEvent.Retry()),
          "CreateCheckout"
        ).request
      ).toEqual(first.request);
    }
  );

  test("a submit the service failed may have started the payment, so the hold clock shows the status", () => {
    const sent = paid(consented().state);
    const failedSubmit = run(
      sent.state,
      failed(
        lastOperation(sent, "SubmitCheckout"),
        BookingProblem.Retryable({ kind: "service_unavailable" })
      )
    );
    expect(failedSubmit.state._tag).toBe("Uncertain");
    expect(
      step(
        failedSubmit.state,
        CheckoutEvent.HoldTimerElapsed({ now: holdExpiresAtMillis })
      ).state
    ).toEqual({
      _tag: "Done",
      orderId: "order-1",
    } as CheckoutState);
  });

  test("a code or price acceptance the service failed stays retryable", () => {
    const sent = run(
      consented().state,
      CheckoutEvent.CodeChanged({ input: "SAVE10" }),
      CheckoutEvent.ApplyCode()
    );
    const failedCode = run(
      sent.state,
      failed(
        lastOperation(sent, "ApplyDiscountCode"),
        BookingProblem.Retryable({ kind: "service_unavailable" })
      )
    );
    expect(review(failedCode).notice).toMatchObject(
      Option.some({ _tag: "Retryable", kind: "service_unavailable" })
    );
  });

  test.each([
    ["documents changed", BookingProblem.LegalDocumentsChanged()],
    ["consent required", BookingProblem.ConsentRequired({ consent: "legal" })],
    ["price review pending", BookingProblem.PriceReviewPending()],
  ] as const)(
    "a resent submit refused because %s shows the status: the first may have executed",
    (_name, problem) => {
      const sent = paid(consented().state);
      const retried = run(
        sent.state,
        failed(
          lastOperation(sent, "SubmitCheckout"),
          BookingProblem.Unconfirmed()
        ),
        CheckoutEvent.Retry()
      );
      expect(
        step(
          retried.state,
          failed(lastOperation(retried, "SubmitCheckout"), problem)
        ).state
      ).toEqual({
        _tag: "Done",
        orderId: "order-1",
      } as CheckoutState);
    }
  );

  test("an unsettled submit keeps its retry until the hold runs out", () => {
    const sent = paid(consented().state);
    const lost = run(
      sent.state,
      failed(
        lastOperation(sent, "SubmitCheckout"),
        BookingProblem.Unconfirmed()
      )
    );
    expect(
      step(
        lost.state,
        CheckoutEvent.HoldTimerElapsed({ now: holdExpiresAtMillis - 1 })
      ).state
    ).toEqual(lost.state);
  });

  test("the checkbox holds still while a submit runs, so a retry resends what the customer sees", () => {
    const sent = paid(consented().state);
    const toggled = run(
      sent.state,
      CheckoutEvent.ToggleConsent({ accepted: false })
    );
    expect(Option.isSome(review(toggled).consent)).toBe(true);
    const retried = run(
      toggled.state,
      failed(
        lastOperation(sent, "SubmitCheckout"),
        BookingProblem.Retryable({ kind: "rate_limited" })
      ),
      CheckoutEvent.Retry()
    );
    expect(commandOf(retried, "SubmitCheckout").request.legalConsent).toBe(
      true
    );
    expect(Option.isSome(review(retried).consent)).toBe(true);
  });

  test("the code field holds still while a code applies, so its answer belongs to the shown code", () => {
    const sent = run(
      consented().state,
      CheckoutEvent.CodeChanged({ input: "SAVE10" }),
      CheckoutEvent.ApplyCode()
    );
    const result = run(
      sent.state,
      CheckoutEvent.CodeChanged({ input: "OTHER" }),
      CheckoutEvent.CodeApplied({
        operationId: lastOperation(sent, "ApplyDiscountCode"),
        result: {
          ...checkout({ payStateToken: "token-2" }),
          discountCode: "applied",
        },
      })
    );
    expect(review(result).code).toEqual({
      input: "SAVE10",
      status: CodeStatus.Applied({ outcome: "applied" }),
    });
  });

  test("a tick given after early performance was already required stays", () => {
    const required = {
      earlyPerformanceConsent: {
        required: true,
        requiredFrom: "2026-12-04T09:00:00.000Z",
      },
    };
    const sent = run(
      consented(checkout(required)).state,
      CheckoutEvent.CodeChanged({ input: "SAVE10" }),
      CheckoutEvent.ApplyCode()
    );
    const result = run(
      sent.state,
      CheckoutEvent.CodeApplied({
        operationId: lastOperation(sent, "ApplyDiscountCode"),
        result: {
          ...checkout({ payStateToken: "token-2", ...required }),
          discountCode: "applied",
        },
      })
    );
    expect(canPay(review(result))).toBe(true);
  });
});

describe("review regressions", () => {
  test.each([
    ["the lost send", () => BookingProblem.Unconfirmed()],
    [
      "a rate-limited resend",
      () => BookingProblem.Retryable({ kind: "rate_limited" }),
    ],
  ] as const)(
    "a repeated failure of %s keeps the submit unsettled",
    (_name, problem) => {
      const sent = paid(consented().state);
      const first = commandOf(sent, "SubmitCheckout");
      const lost = run(
        sent.state,
        failed(first.operationId, BookingProblem.Unconfirmed())
      );
      const settledOperation = (() => {
        if (problem()._tag === "Unconfirmed")
          return { state: lost.state, operationId: first.operationId };
        const retried = run(lost.state, CheckoutEvent.Retry());
        const operationId = lastOperation(retried, "SubmitCheckout");
        return {
          state: run(retried.state, failed(operationId, problem())).state,
          operationId,
        };
      })();
      const late = run(
        settledOperation.state,
        failed(
          settledOperation.operationId,
          BookingProblem.Retryable({ kind: "connection" })
        )
      );
      expect(late.state).toEqual(settledOperation.state);
      expect(
        commandOf(run(late.state, CheckoutEvent.Retry()), "SubmitCheckout")
          .request
      ).toEqual(first.request);
      expect(
        step(
          late.state,
          CheckoutEvent.HoldTimerElapsed({ now: holdExpiresAtMillis })
        ).state
      ).toEqual({
        _tag: "Done",
        orderId: "order-1",
      } as CheckoutState);
    }
  );

  test("a document load finishing while a write is unsettled still lands", () => {
    const entered = held();
    const sent = run(
      entered.state,
      CheckoutEvent.CodeChanged({ input: "SAVE10" }),
      CheckoutEvent.ApplyCode()
    );
    const lost = run(
      sent.state,
      failed(
        lastOperation(sent, "ApplyDiscountCode"),
        BookingProblem.Unconfirmed()
      )
    );
    const loaded = run(
      lost.state,
      CheckoutEvent.LegalDocumentsLoaded({
        operationId: lastOperation(entered, "LoadLegalDocuments"),
        documents,
      })
    );
    expect(loaded.state).toMatchObject({
      _tag: "Uncertain",
      resume: { legal: LegalDocuments.Loaded({ documents }) },
    });
  });
});

describe("unconfirmed submit", () => {
  const lostSubmit = () => {
    const sent = paid(consented().state);
    const first = commandOf(sent, "SubmitCheckout");
    return {
      first,
      lost: run(
        sent.state,
        failed(first.operationId, BookingProblem.Unconfirmed())
      ),
    };
  };

  test("never restarts when the hold runs out: the status screen reconciles", () => {
    const { lost } = lostSubmit();
    expect(lost.state._tag).toBe("Uncertain");
    expect(
      step(
        lost.state,
        CheckoutEvent.HoldTimerElapsed({ now: holdExpiresAtMillis + 60_000 })
      ).state
    ).toEqual({
      _tag: "Done",
      orderId: "order-1",
    } as CheckoutState);
  });

  test("committed, response lost: the identical resend opens the payment page", () => {
    const { first, lost } = lostSubmit();
    const retried = run(lost.state, CheckoutEvent.Retry());
    const resent = commandOf(retried, "SubmitCheckout");
    expect(resent.request).toEqual(first.request);
    expect(resent.referralCode).toEqual(first.referralCode);
    const result = run(
      retried.state,
      CheckoutEvent.Submitted({
        operationId: resent.operationId,
        submission: {
          status: "payment_required",
          orderId: "order-1",
          paymentUrl: "https://gateway.example.test/pay/1",
          statusUrl: "deskohub://reservations/order-1",
        },
      })
    );
    expect(result.state._tag).toBe("Paying");
  });

  test.each([
    ["payment in progress", BookingProblem.ShowStatus()],
    ["hold expired", BookingProblem.Restart({ reason: "hold_expired" })],
    ["conflict", BookingProblem.Restart({ reason: "checkout_conflict" })],
    [
      "checkout not found",
      BookingProblem.Restart({ reason: "checkout_not_found" }),
    ],
  ] as const)(
    "a resend answered %s shows the status instead of restarting",
    (_name, problem) => {
      const { lost } = lostSubmit();
      const retried = run(lost.state, CheckoutEvent.Retry());
      const next = step(
        retried.state,
        failed(lastOperation(retried, "SubmitCheckout"), problem)
      );
      expect(next.state).toEqual({
        _tag: "Done",
        orderId: "order-1",
      } as CheckoutState);
    }
  );

  test("a resend that fails without settling anything stays uncertain", () => {
    const { lost } = lostSubmit();
    const retried = run(lost.state, CheckoutEvent.Retry());
    const next = run(
      retried.state,
      failed(
        lastOperation(retried, "SubmitCheckout"),
        BookingProblem.Retryable({ kind: "service_unavailable" })
      )
    );
    expect(next.state).toMatchObject({
      _tag: "Uncertain",
      retrying: false,
      notice: Option.some("service_unavailable"),
    });
    const lostAgain = run(next.state, CheckoutEvent.Retry());
    const unconfirmed = run(
      lostAgain.state,
      failed(
        lastOperation(lostAgain, "SubmitCheckout"),
        BookingProblem.Unconfirmed()
      )
    );
    expect(unconfirmed.state).toMatchObject({
      _tag: "Uncertain",
      retrying: false,
      notice: Option.none(),
    });
  });

  test("ignores the customer's other intents", () => {
    const { lost } = lostSubmit();
    for (const event of [
      CheckoutEvent.Pay(),
      CheckoutEvent.ApplyCode(),
      CheckoutEvent.AcceptPrice(),
      CheckoutEvent.ToggleConsent({ accepted: false }),
      continueEvent,
    ]) {
      expect(step(lost.state, event)).toEqual({
        state: lost.state,
        commands: [],
      });
    }
  });
});

describe("hold expiry", () => {
  const tickAt = (now: number) => CheckoutEvent.HoldTimerElapsed({ now });
  const stillHeld: HoldAnswer = {
    ...released,
    status: "created",
    holdExpiresAt: new Date(holdExpiresAtMillis).toISOString(),
  };

  test("asks the server at the count's end, even when the token is still valid", () => {
    const state = consented().state;
    expect(step(state, tickAt(holdExpiresAtMillis - 1)).state).toEqual(state);

    const asking = run(state, tickAt(holdExpiresAtMillis));
    expect(tags(asking)).toEqual(["CheckHold"]);
    expect(commandOf(asking, "CheckHold").orderId).toBe("order-1");
    // Nothing ended yet, but nothing may be paid while it is in question.
    expect(canPay(review(asking))).toBe(false);
    expect(step(asking.state, CheckoutEvent.Pay()).commands).toEqual([]);
  });

  test.each([
    ["released unpaid", released],
    [
      "expired unpaid",
      { ...released, status: "expired", paymentStatus: "expired" },
    ],
  ] as const)("offers the date again once the server says: %s", (_, order) => {
    expect(holdAnswered(consented().state, order).state).toMatchObject({
      _tag: "Restart",
      reason: "hold_expired",
    });
  });

  test.each([
    ["pending", "pending"],
    ["paid_waiting_fulfillment", "paid"],
    ["fulfilled", "paid"],
    ["payment_failed", "failed"],
    ["cancelled", "paid"],
    ["late_payment_review", "paid"],
  ] as const)(
    "an order the server has as %s (payment %s) shows its status, never a new booking",
    (status, paymentStatus) => {
      expect(
        holdAnswered(consented().state, {
          ...released,
          status,
          paymentStatus,
        }).state
      ).toEqual(CheckoutState.Done({ orderId: "order-1" }));
    }
  );

  test("goes on counting when the server still holds the order for longer", () => {
    const later = holdExpiresAtMillis + 120_000;
    const counting = holdAnswered(consented().state, {
      ...stillHeld,
      holdExpiresAt: new Date(later).toISOString(),
    });
    const settled = run(counting.state, tickAt(holdExpiresAtMillis + 1000));
    expect(settled.commands).toEqual([]);
    expect(canPay(review(settled))).toBe(true);
    expect(asksHoldAt(settled.state, later)).toBe(true);
  });

  test.each([
    ["still holds the order", () => holdAnswered(consented().state, stillHeld)],
    [
      "can't be reached",
      () => {
        const asking = run(consented().state, tickAt(holdExpiresAtMillis));
        return run(
          asking.state,
          failed(
            lastOperation(asking, "CheckHold"),
            BookingProblem.Retryable({ kind: "connection" })
          )
        );
      },
    ],
  ] as const)("a server that %s is asked again, ever more rarely", (_, ask) => {
    let { state } = ask();
    const askedAt: number[] = [];
    for (let second = 1; second <= 1800; second += 1) {
      const ticked = run(state, tickAt(holdExpiresAtMillis + second * 1000));
      state = ticked.state;
      expect(canPay(review(ticked))).toBe(false);
      if (!tags(ticked).includes("CheckHold")) continue;
      askedAt.push(second);
      state = run(
        state,
        CheckoutEvent.HoldChecked({
          operationId: lastOperation(ticked, "CheckHold"),
          order: stillHeld,
        })
      ).state;
    }
    expect(askedAt).toEqual([10, 30, 70, 370, 670, 970, 1270, 1570]);
  });

  test("asks once at a time, and drops an answer it no longer waits for", () => {
    const asking = run(consented().state, tickAt(holdExpiresAtMillis));
    const later = run(asking.state, tickAt(holdExpiresAtMillis + 600_000));
    expect(later).toEqual({ state: asking.state, commands: [] });
    const stale = CheckoutEvent.HoldChecked({
      operationId: lastOperation(asking, "CheckHold") + 1,
      order: released,
    });
    expect(step(asking.state, stale)).toEqual({
      state: asking.state,
      commands: [],
    });
  });

  test("a payment paid again goes back to its order, which reads the hold", () => {
    const retry = startPaymentRetry(startInput, checkout(), details);
    expect(step(retry.state, tickAt(holdExpiresAtMillis))).toMatchObject({
      state: { _tag: "Restart", reason: "hold_expired" },
      commands: [],
    });
  });

  test("a review left while the hold was in question asks anew", () => {
    const asking = run(consented().state, tickAt(holdExpiresAtMillis));
    const resumed = resumeReview(review(asking));
    expect(asksHoldAt(resumed.state, holdExpiresAtMillis + 1)).toBe(true);
  });

  test.each([
    [
      "applying a code",
      () =>
        run(
          consented().state,
          CheckoutEvent.CodeChanged({ input: "SAVE10" }),
          CheckoutEvent.ApplyCode()
        ),
    ],
    [
      "accepting a price",
      () =>
        run(
          consented(checkout({ status: "price_review", ...priceReview })).state,
          CheckoutEvent.AcceptPrice()
        ),
    ],
  ] as const)("asks the server while %s", (_name, act) => {
    const { state } = act();
    expect(asksHoldAt(state, holdExpiresAtMillis)).toBe(true);
    expect(holdAnswered(state, released).state._tag).toBe("Restart");
  });

  test("waits for a running submit, which may have executed", () => {
    const sent = paid(consented().state);
    const tick = CheckoutEvent.HoldTimerElapsed({
      now: holdExpiresAtMillis + 1,
    });
    expect(step(sent.state, tick).state).toEqual(sent.state);
    const notApplied = run(
      sent.state,
      failed(
        lastOperation(sent, "SubmitCheckout"),
        BookingProblem.Retryable({ kind: "connection" })
      )
    );
    expect(tags(step(notApplied.state, tick))).toEqual(["CheckHold"]);
  });
});

describe("terminal states and superseded answers", () => {
  test("late answers after a restart are dropped", () => {
    const sent = run(
      consented().state,
      CheckoutEvent.CodeChanged({ input: "SAVE10" }),
      CheckoutEvent.ApplyCode()
    );
    const restarted = holdAnswered(sent.state, released);
    const late = step(
      restarted.state,
      CheckoutEvent.CodeApplied({
        operationId: lastOperation(sent, "ApplyDiscountCode"),
        result: { ...checkout(), discountCode: "applied" },
      })
    );
    expect(late).toEqual({ state: restarted.state, commands: [] });
  });

  test("a held checkout drops answers to commands it isn't waiting for", () => {
    const state = consented().state;
    for (const event of [
      CheckoutEvent.CodeApplied({
        operationId: 999,
        result: { ...checkout(), discountCode: "applied" },
      }),
      CheckoutEvent.PriceAccepted({ operationId: 999, checkout: checkout() }),
      CheckoutEvent.Submitted({
        operationId: 999,
        submission: { status: "paid", orderId: "order-1", statusUrl: "x" },
      }),
      CheckoutEvent.LegalDocumentsLoaded({ operationId: 999, documents }),
      CheckoutEvent.CheckoutCreated({ operationId: 999, start: checkout() }),
      CheckoutEvent.PaymentEnded({ operationId: 999, result: "returned" }),
      failed(999, BookingProblem.Unconfirmed()),
      continueEvent,
    ]) {
      expect(step(state, event)).toEqual({ state, commands: [] });
    }
  });

  test.each([
    { _tag: "Done", orderId: "order-1" },
    { _tag: "Restart", reason: "hold_expired" },
    { _tag: "Blocked", reason: "payment-disabled" },
  ] as const)("$_tag ignores every event", (terminal) => {
    const state = terminal as CheckoutState;
    for (const event of [
      CheckoutEvent.Retry(),
      CheckoutEvent.Pay(),
      continueEvent,
      CheckoutEvent.HoldTimerElapsed({ now: 0 }),
    ]) {
      expect(step(state, event)).toEqual({ state, commands: [] });
    }
  });
});

describe("remembered referral code", () => {
  test("a used-up code is forgotten and no longer sent", () => {
    const used = checkout({ rememberedReferralCodeUsed: true });
    expect(commandOf(held(used), "UpdateRememberedReferral").update).toEqual(
      RememberedReferralUpdate.Forget()
    );
    expect(
      commandOf(paid(consented(used).state), "SubmitCheckout").referralCode
    ).toEqual(Option.none());
  });

  test("a checkout without referral news changes nothing", () => {
    expect(tags(held())).not.toContain("UpdateRememberedReferral");
  });
});
