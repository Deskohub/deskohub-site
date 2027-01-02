import { testEmailAddress } from "@deskohub/test-email";
import { Effect } from "effect";
import { HttpClient } from "effect/http";
import { formatDiscountAdjustment } from "@/features/checkout/format-discount-adjustment";
import {
  type CanonicalPromotionCode,
  canonicalPromotionCodeSchema,
} from "@/features/discounts/persistence-contracts";
import { discountCodeQueryParam } from "@/features/discounts/promotion-code";
import { type Locale, m } from "@/features/i18n";
import { referralCodeQueryParam } from "@/features/referrals/client";
import { getMeetingRoomReservationDurationKey } from "@/features/reservation/meeting-room-reservation-duration";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { currencyCZK } from "@/shared/money/currencies";
import { formatMoney } from "@/shared/money/money";
import { makeUnusableReferralCode } from "../account/referral-fixture";
import {
  activateHydratedElement,
  openPage,
  readPageUrl,
  scrollIntoView,
  waitForPageCondition,
  waitForPageTextContent,
  waitForPageUrl,
  waitForReactHandler,
} from "../browser";
import type { OpenE2EBrowserSession } from "../browser-session";
import type { WorkspaceE2EStepRunner } from "../case-runner";
import {
  type MeetingRoomCheckoutSlot,
  makeMeetingRoomCheckoutData,
  reuseMeetingRoomCheckoutContact,
} from "../checkout/data";
import {
  assertRequestedOnlyDiscountCode,
  submitDiscountCode,
} from "../checkout/discount-code";
import { submitReservationForPayPage } from "../checkout/payment";
import {
  isPrefilledReservation,
  toPrefilledReservation,
} from "../checkout/prefilled-reservation";
import {
  preparedReservationForm,
  toReservationStep,
} from "../checkout/reservation-form-preparation";
import type { DatasourceConfig, WorkspaceE2EConfig } from "../config";
import {
  toWorkspaceE2EError,
  tryWorkspaceE2ESync,
  type WorkspaceE2EError,
} from "../errors";
import {
  assertNoDiscountPaymentState,
  readCheckoutRow,
  waitForCheckoutRow,
} from "../integrations/database";
import type { E2EDatabase } from "../integrations/database.service";
import { discountCodeFixtures } from "../integrations/discount-fixtures";
import { readDotyposReservationStatus } from "../integrations/dotypos";
import { addRedaction } from "../redaction";
import { assert, log, parseUrl } from "../runtime";
import type {
  CheckoutData,
  CheckoutFlowState,
  CheckoutRow,
  WorkspaceE2ECase,
} from "../types";
import {
  assertHeldMeetingRoomSlotAvailability,
  type MeetingRoomE2EPreparation,
  meetingRoomE2ECoreSlotCount,
  meetingRoomE2EReservationLinkSlotCount,
} from "./meeting-room";

// Syntactically canonical but never seeded, so the checkout can only treat it
// as customer intent and never as an applied discount.
const unknownLinkCode = canonicalPromotionCodeSchema.make("E2E_LINK_UNKNOWN");

// Code-owned screenshot artifact directory and fixed PNG names, relative to
// the apps/deskohub-workspace cwd; uploaded by the workspace E2E workflow.
const reservationLinkScreenshotDir = "e2e-artifacts/reservation-links";

const captureLinkScreenshot = ({
  config,
  name,
  openSession,
}: {
  readonly config: WorkspaceE2EConfig;
  readonly name: string;
  readonly openSession: OpenE2EBrowserSession;
}) =>
  Effect.flatMap(openSession, (browser) =>
    browser.use("capture browser screenshot", (page) =>
      page.screenshot({
        animations: "disabled",
        fullPage: true,
        path: `${reservationLinkScreenshotDir}/${name}.png`,
        timeout: config.timeouts.browserAction,
      })
    )
  ).pipe(Effect.asVoid);

type LinkLocale = CheckoutData["locale"];

export type SignedPayUrlOrderIdPolicy = "required" | "optional";

export const makeReservationLinkE2ECases = ({
  config,
  datasourceConfig,
  flowStates,
  preparation,
}: {
  readonly config: WorkspaceE2EConfig;
  readonly datasourceConfig: DatasourceConfig;
  readonly flowStates: CheckoutFlowState[];
  readonly preparation: MeetingRoomE2EPreparation;
}): Effect.Effect<
  readonly WorkspaceE2ECase[],
  WorkspaceE2EError,
  HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const linkSlots = preparation.slots.slice(
      meetingRoomE2ECoreSlotCount,
      meetingRoomE2ECoreSlotCount + meetingRoomE2EReservationLinkSlotCount
    );
    const requireLinkSlot = (
      slot: MeetingRoomCheckoutSlot | undefined,
      id: string
    ) =>
      tryWorkspaceE2ESync(`require ${id} reservation-link slot`, () => {
        assert(slot, `missing ${id} reservation-link slot`);
        return slot;
      });
    const enZeroTotalSlot = yield* requireLinkSlot(
      linkSlots[0],
      "en-US zero-total"
    );
    const csZeroTotalSlot = yield* requireLinkSlot(
      linkSlots[1],
      "cs-CZ zero-total"
    );
    const unknownCodeSlot = yield* requireLinkSlot(
      linkSlots[2],
      "unknown code"
    );
    const replacementSlot = yield* requireLinkSlot(linkSlots[3], "replacement");

    const zeroTotalCode = discountCodeFixtures.zeroTotal.code;
    addRedaction(zeroTotalCode, true);
    addRedaction(unknownLinkCode, true);
    const unusableReferralCode = makeUnusableReferralCode();
    addRedaction(unusableReferralCode, true);

    const enZeroTotalData = makeReservationLinkCheckoutData(
      config.baseUrl,
      enZeroTotalSlot,
      "meeting-room-link-zero-total-en-US",
      "en-US",
      zeroTotalCode
    );
    const csZeroTotalData = makeReservationLinkCheckoutData(
      config.baseUrl,
      csZeroTotalSlot,
      "meeting-room-link-zero-total-cs-CZ",
      "cs-CZ",
      zeroTotalCode
    );
    const unknownCodeData = makeReservationLinkCheckoutData(
      config.baseUrl,
      unknownCodeSlot,
      "meeting-room-link-unknown-code-en-US",
      "en-US",
      unknownLinkCode,
      unusableReferralCode
    );
    // The replacement resubmission must target a different free interval,
    // like the existing reservation-replacement flows, because the first
    // hold still occupies the original slot until supersession cancels it.
    const replacementData = reuseMeetingRoomCheckoutContact(
      config.baseUrl,
      replacementSlot,
      enZeroTotalData
    );

    // The original and replacement holds are separate cleanup resources: each
    // keeps its own flow state so cleanup can cancel both after a failure.
    const enZeroTotalState = trackCheckoutState(flowStates, enZeroTotalData);
    const enReplacementState = trackCheckoutState(flowStates, replacementData);
    const csZeroTotalState = trackCheckoutState(flowStates, csZeroTotalData);
    const unknownCodeState = trackCheckoutState(flowStates, unknownCodeData);

    return [
      {
        checkoutStates: [enZeroTotalState, enReplacementState],
        execute: ({ openSession, runStep }) =>
          runReservationLinkZeroTotalCase({
            config,
            data: enZeroTotalData,
            datasourceConfig,
            firstState: enZeroTotalState,
            httpClient,
            locale: "en-US",
            replacementData,
            replacementState: enReplacementState,
            runStep,
            openSession,
          }).pipe(
            Effect.mapError((cause) =>
              toWorkspaceE2EError(
                "run en-US meeting-room reservation-link e2e case",
                cause
              )
            )
          ),
        id: "reservation-link-meeting-room-zero-total-en-US",
        timeoutMs: config.timeouts.checkoutCase,
      },
      {
        checkoutStates: [csZeroTotalState],
        execute: ({ openSession, runStep }) =>
          runReservationLinkZeroTotalCase({
            config,
            data: csZeroTotalData,
            datasourceConfig,
            firstState: csZeroTotalState,
            httpClient,
            locale: "cs-CZ",
            runStep,
            openSession,
          }).pipe(
            Effect.mapError((cause) =>
              toWorkspaceE2EError(
                "run cs-CZ meeting-room reservation-link e2e case",
                cause
              )
            )
          ),
        id: "reservation-link-meeting-room-zero-total-cs-CZ",
        timeoutMs: config.timeouts.checkoutCase,
      },
      {
        checkoutStates: [unknownCodeState],
        execute: ({ openSession, runStep }) =>
          runReservationLinkUnknownCodeCase({
            config,
            data: unknownCodeData,
            datasourceConfig,
            httpClient,
            runStep,
            openSession,
            state: unknownCodeState,
          }).pipe(
            Effect.mapError((cause) =>
              toWorkspaceE2EError(
                "run unknown reservation-link code e2e case",
                cause
              )
            )
          ),
        id: "reservation-link-meeting-room-unknown-code-en-US",
        timeoutMs: config.timeouts.checkoutCase,
      },
    ];
  });

const makeReservationLinkCheckoutData = (
  checkoutBaseUrl: string,
  slot: MeetingRoomCheckoutSlot,
  flowId: string,
  locale: LinkLocale,
  discountCode: CanonicalPromotionCode,
  referralCode?: string
): CheckoutData => {
  const base = makeMeetingRoomCheckoutData(checkoutBaseUrl, slot, flowId);
  assert(base.meetingRoom, "reservation-link checkout interval missing");
  const params = new URLSearchParams({
    [discountCodeQueryParam]: discountCode,
    duration: getMeetingRoomReservationDurationKey(slot.duration),
    email: base.email,
    name: base.name,
    // URLSearchParams percent-encodes the leading "+" so the signed link
    // survives email clients and copy/paste instead of decoding into a space.
    phone: base.phone,
    startDateTime: slot.startDateTime,
  });
  if (referralCode !== undefined) {
    params.set(referralCodeQueryParam, referralCode);
  }
  return {
    ...base,
    checkoutUrl: `${checkoutBaseUrl}/${locale}/reservation/meeting-room?${params}`,
    locale,
  };
};

const runReservationLinkZeroTotalCase = ({
  config,
  data,
  datasourceConfig,
  firstState,
  httpClient,
  locale,
  replacementData,
  replacementState,
  runStep,
  openSession,
}: {
  readonly config: WorkspaceE2EConfig;
  readonly data: CheckoutData;
  readonly datasourceConfig: DatasourceConfig;
  readonly firstState: CheckoutFlowState;
  readonly httpClient: HttpClient.HttpClient;
  readonly locale: LinkLocale;
  readonly replacementData?: CheckoutData;
  readonly replacementState?: CheckoutFlowState;
  readonly runStep: WorkspaceE2EStepRunner;
  readonly openSession: OpenE2EBrowserSession;
}): Effect.Effect<void, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    firstState.startedAt = new Date();
    const firstOrderId = yield* openLinkAndHoldReservation({
      assertSelectedDurationZeroPrice: true,
      config,
      data,
      runStep,
      openSession,
      state: firstState,
    });
    const firstRow = yield* runStep({
      execute: assertHeldReservationRow(datasourceConfig, firstOrderId, data),
      id: "assert-held-link-reservation-row",
      timeoutMs: config.timeouts.datasource,
    });
    yield* runStep({
      execute: assertHeldMeetingRoomSlotAvailability(
        config,
        datasourceConfig,
        data,
        firstRow
      ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
      id: "assert-held-link-slot-availability",
      timeoutMs: config.timeouts.datasource,
    });
    // The link code applies during the advertisement/customer quote, so the
    // landing pay URL is already final and safe to reload as captured.
    const payUrl = yield* runStep({
      execute: readSignedPayUrl(openSession, locale, firstOrderId, "required"),
      id: "assert-signed-pay-url",
      timeoutMs: config.timeouts.browserAction,
    });
    yield* runStep({
      execute: Effect.gen(function* () {
        yield* assertAppliedZeroTotalPaySummary({
          config,
          data,
          openSession,
        });
        yield* captureLinkScreenshot({
          config,
          name: `${locale}-applied-summary`,
          openSession,
        });
      }),
      id: "assert-applied-zero-total-link-pay-summary",
      timeoutMs: config.timeouts.uiTransition,
    });
    yield* runStep({
      execute: Effect.gen(function* () {
        yield* openPage(yield* openSession, config, payUrl, {
          timeoutMs: config.timeouts.browserNavigation,
        });
        yield* assertAppliedZeroTotalPaySummary({
          config,
          data,
          openSession,
        });
      }),
      id: "reload-signed-pay-url-and-reassert-summary",
      timeoutMs: config.timeouts.uiTransition,
    });

    if (!replacementData || !replacementState) {
      yield* runStep({
        execute: assertNoDiscountPaymentState(firstOrderId),
        id: "assert-link-created-no-payment-state",
        timeoutMs: config.timeouts.datasource,
      });
      log(`reservation-link zero-total e2e passed for order ${firstOrderId}`);
      return;
    }

    replacementState.startedAt = new Date();
    const secondOrderId = yield* runStep({
      execute: Effect.gen(function* () {
        yield* returnToReservationWithConflictingQuery({
          config,
          data,
          locale,
          replacementData,
          openSession,
        });
        const browser = yield* openSession;
        return yield* submitReservationForPayPage({
          data: replacementData,
          onOrderId: (orderId) => {
            replacementState.orderId = orderId;
          },
          session: browser,
          preparation: toReservationStep(replacementData),
          timeouts: config.timeouts,
        });
      }),
      id: "resubmit-after-conflicting-query-restoration",
      timeoutMs: config.timeouts.checkoutStart,
    });
    const secondRow = yield* runStep({
      execute: assertHeldReservationRow(
        datasourceConfig,
        secondOrderId,
        replacementData
      ),
      id: "assert-replacement-link-reservation-row",
      timeoutMs: config.timeouts.datasource,
    });
    yield* runStep({
      execute: assertHeldMeetingRoomSlotAvailability(
        config,
        datasourceConfig,
        replacementData,
        secondRow
      ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
      id: "assert-replacement-held-slot-availability",
      timeoutMs: config.timeouts.datasource,
    });
    yield* runStep({
      execute: assertSupersededLinkHold({
        datasourceConfig,
        firstOrderId,
        secondOrderId,
        secondRow,
      }),
      id: "assert-link-hold-superseded",
      timeoutMs: config.timeouts.datasource,
    });
    // The original link code rides through the restored reservation, so the
    // replacement pay page is already zero-total without another apply.
    yield* runStep({
      execute: assertAppliedZeroTotalPaySummary({
        config,
        data: replacementData,
        openSession,
      }),
      id: "assert-replacement-zero-total-pay-summary",
      timeoutMs: config.timeouts.uiTransition,
    });
    yield* runStep({
      execute: assertNoDiscountPaymentState(firstOrderId),
      id: "assert-superseded-created-no-payment-state",
      timeoutMs: config.timeouts.datasource,
    });
    yield* runStep({
      execute: assertNoDiscountPaymentState(secondOrderId),
      id: "assert-replacement-created-no-payment-state",
      timeoutMs: config.timeouts.datasource,
    });
    log(`reservation-link replacement e2e passed for order ${secondOrderId}`);
  });

const runReservationLinkUnknownCodeCase = ({
  config,
  data,
  datasourceConfig,
  httpClient,
  runStep,
  openSession,
  state,
}: {
  readonly config: WorkspaceE2EConfig;
  readonly data: CheckoutData;
  readonly datasourceConfig: DatasourceConfig;
  readonly httpClient: HttpClient.HttpClient;
  readonly runStep: WorkspaceE2EStepRunner;
  readonly openSession: OpenE2EBrowserSession;
  readonly state: CheckoutFlowState;
}): Effect.Effect<void, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    state.startedAt = new Date();
    const zeroTotalCode = discountCodeFixtures.zeroTotal.code;
    const orderId = yield* openLinkAndHoldReservation({
      config,
      data,
      runStep,
      openSession,
      state,
    });
    const heldRow = yield* runStep({
      execute: assertHeldReservationRow(datasourceConfig, orderId, data),
      id: "assert-held-unknown-code-reservation-row",
      timeoutMs: config.timeouts.datasource,
    });
    yield* runStep({
      execute: assertHeldMeetingRoomSlotAvailability(
        config,
        datasourceConfig,
        data,
        heldRow
      ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
      id: "assert-held-unknown-code-slot-availability",
      timeoutMs: config.timeouts.datasource,
    });
    yield* runStep({
      execute: readSignedPayUrl(
        openSession,
        data.locale,
        orderId,
        "required"
      ).pipe(Effect.asVoid),
      id: "assert-signed-unknown-code-pay-url",
      timeoutMs: config.timeouts.browserAction,
    });
    // The link's unusable referral code neither blocks the booking nor
    // replaces the requested discount code in the code box.
    yield* runStep({
      execute: Effect.gen(function* () {
        const browser = yield* openSession;
        yield* assertRequestedOnlyDiscountCode({
          code: unknownLinkCode,
          config,
          session: browser,
        });
      }),
      id: "assert-unknown-code-requested-only",
      timeoutMs: config.timeouts.uiTransition,
    });
    yield* runStep({
      execute: Effect.gen(function* () {
        const browser = yield* openSession;
        yield* submitDiscountCode({
          code: unknownLinkCode,
          config,
          session: browser,
        });
        yield* waitForPageTextContent(
          browser,
          m.checkoutDiscountCodeUnavailable({}, { locale: data.locale }),
          { timeoutMs: config.timeouts.uiTransition }
        );
      }),
      id: "apply-unknown-code-gives-unavailable-feedback",
      timeoutMs: config.timeouts.uiTransition,
    });
    yield* runStep({
      execute: Effect.gen(function* () {
        const browser = yield* openSession;
        yield* assertRequestedOnlyDiscountCode({
          code: unknownLinkCode,
          config,
          session: browser,
        });
        yield* captureLinkScreenshot({
          config,
          name: `${data.locale}-unavailable-code`,
          openSession,
        });
      }),
      id: "assert-unknown-code-intent-retained",
      timeoutMs: config.timeouts.uiTransition,
    });
    yield* runStep({
      execute: Effect.gen(function* () {
        const browser = yield* openSession;
        yield* submitDiscountCode({
          code: zeroTotalCode,
          config,
          session: browser,
        });
        yield* waitForPageTextContent(
          browser,
          appliedDiscountMessage(data.locale),
          { timeoutMs: config.timeouts.uiTransition }
        );
      }),
      id: "correct-to-zero-total-code",
      timeoutMs: config.timeouts.uiTransition,
    });
    // The correction server action re-signs the pay state, so capture the
    // fresh pay URL now and reload exactly that URL.
    const freshPayUrl = yield* runStep({
      execute: readSignedPayUrl(openSession, data.locale, orderId, "optional"),
      id: "read-fresh-signed-pay-url-after-correction",
      timeoutMs: config.timeouts.browserAction,
    });
    yield* runStep({
      execute: Effect.gen(function* () {
        yield* openPage(yield* openSession, config, freshPayUrl, {
          timeoutMs: config.timeouts.browserNavigation,
        });
        yield* assertAppliedZeroTotalPaySummary({ config, data, openSession });
        yield* captureLinkScreenshot({
          config,
          name: `${data.locale}-corrected-summary`,
          openSession,
        });
      }),
      id: "reload-fresh-signed-pay-url-and-reassert-summary",
      timeoutMs: config.timeouts.uiTransition,
    });
    yield* runStep({
      execute: assertNoDiscountPaymentState(orderId),
      id: "assert-corrected-link-created-no-payment-state",
      timeoutMs: config.timeouts.datasource,
    });
    log(`reservation-link unknown-code e2e passed for order ${orderId}`);
  });

const openLinkAndHoldReservation = ({
  assertSelectedDurationZeroPrice = false,
  config,
  data,
  runStep,
  openSession,
  state,
}: {
  readonly assertSelectedDurationZeroPrice?: boolean;
  readonly config: WorkspaceE2EConfig;
  readonly data: CheckoutData;
  readonly runStep: WorkspaceE2EStepRunner;
  readonly openSession: OpenE2EBrowserSession;
  readonly state: CheckoutFlowState;
}) =>
  runStep({
    execute: Effect.gen(function* () {
      const browser = yield* openSession;
      yield* openPage(browser, config, data.checkoutUrl, {
        timeoutMs: config.timeouts.browserNavigation,
      });
      // Prove the signed link prefills the native form values before any
      // submission helper can mask a prefill regression.
      yield* waitForPageCondition(
        browser,
        "reservation-link prefilled form values",
        isPrefilledReservation,
        // A link carries no people: an office starts with the contact alone.
        toPrefilledReservation(data, { reservationPeople: "contact-only" }),
        { timeoutMs: config.timeouts.uiTransition }
      );
      if (assertSelectedDurationZeroPrice) {
        // The valid link code applies during the advertisement quote, so the
        // selected hour:1 option must already advertise the zero amount.
        yield* waitForPageCondition(
          browser,
          "selected duration advertises the discounted zero amount",
          isSelectedDurationZeroPrice,
          toSelectedDurationZeroPrice(data),
          { timeoutMs: config.timeouts.uiTransition }
        );
        // Valid zero-total cases only: capture the prefilled form after the
        // readiness assertions and before the native submission.
        yield* captureLinkScreenshot({
          config,
          name: `${data.locale}-prefilled`,
          openSession,
        });
      }
      return yield* submitReservationForPayPage({
        data,
        onOrderId: (orderId) => {
          state.orderId = orderId;
        },
        session: browser,
        // Submit-only helper: the prefilled query already prepared the form,
        // so the script only waits for the hydrated submit control.
        preparation: preparedReservationForm,
        timeouts: config.timeouts,
      });
    }),
    id: "open-reservation-link-and-hold",
    timeoutMs: config.timeouts.checkoutStart,
  });

const readSignedPayUrl = (
  openSession: OpenE2EBrowserSession,
  locale: LinkLocale,
  orderId: WorkspaceReservationId,
  publicOrderIdPolicy: SignedPayUrlOrderIdPolicy
): Effect.Effect<string, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const url = yield* readPageUrl(yield* openSession);
    return yield* tryWorkspaceE2ESync("assert signed pay URL", () => {
      return validateSignedPayUrl({
        locale,
        orderId,
        publicOrderIdPolicy,
        url: url ?? "",
      });
    });
  });

export const validateSignedPayUrl = ({
  locale,
  orderId,
  publicOrderIdPolicy,
  url,
}: {
  readonly locale: LinkLocale;
  readonly orderId: WorkspaceReservationId;
  readonly publicOrderIdPolicy: SignedPayUrlOrderIdPolicy;
  readonly url: string;
}) => {
  const parsed = parseUrl(url);
  assert(
    parsed?.pathname === `/${locale}/checkout/pay`,
    "signed pay URL path mismatch"
  );
  assert(parsed?.searchParams.get("payState"), "pay state token missing");
  const publicOrderId = parsed?.searchParams.get("orderId");
  if (publicOrderIdPolicy === "required") {
    assert(publicOrderId === orderId, "signed pay URL order id mismatch");
  } else {
    assert(
      publicOrderId === null || publicOrderId === orderId,
      "signed pay URL order id mismatch"
    );
  }
  for (const key of [
    discountCodeQueryParam,
    "duration",
    "email",
    "message",
    "name",
    "phone",
    referralCodeQueryParam,
    "startDateTime",
  ]) {
    assert(
      !parsed?.searchParams.has(key),
      `signed pay URL leaked public query parameter ${key}`
    );
  }
  return parsed.toString();
};

const assertHeldReservationRow = (
  datasourceConfig: DatasourceConfig,
  orderId: WorkspaceReservationId,
  data: CheckoutData
): Effect.Effect<CheckoutRow, WorkspaceE2EError, E2EDatabase> =>
  waitForCheckoutRow(datasourceConfig, orderId).pipe(
    Effect.flatMap((row) =>
      tryWorkspaceE2ESync("assert held reservation-link row", () => {
        assert(row.reservation_state === "held", "reservation was not held");
        assertHeldRowHasNoPaymentOrFulfillment(row);
        assert(
          row.dotypos_reservation_id,
          "held reservation Dotypos id missing"
        );
        assert(
          row.dotypos_customer_id,
          "held reservation Dotypos customer missing"
        );
        assert(row.locale === data.locale, "held reservation locale mismatch");
        return row;
      })
    )
  );

// Initial hold enum values per the reservation repository: the hold starts
// payment and fulfillment at "not_started" with no active attempt timestamps.
const assertHeldRowHasNoPaymentOrFulfillment = (row: CheckoutRow) => {
  assert(
    row.payment_state === "not_started",
    "held reservation unexpectedly started payment"
  );
  assert(
    row.fulfillment_state === "not_started",
    "held reservation unexpectedly started fulfillment"
  );
  assert(
    row.active_payment_attempt_id === null,
    "held reservation has an active payment attempt"
  );
  assert(row.paid_at === null, "held reservation has a paid timestamp");
  assert(
    row.fulfilled_at === null,
    "held reservation has a fulfilled timestamp"
  );
};

const appliedDiscountMessage = (locale: Locale) =>
  m.checkoutDiscountCodeApplied(
    {
      discount: formatDiscountAdjustment(
        { kind: "percentage", basisPoints: 10_000 },
        locale
      ),
    },
    { locale }
  );

// The label each locale shows: locales whose fallback chain starts with
// English read the English label, Slovak the Czech one.
const zeroTotalDiscountLabels: Record<LinkLocale, string> = {
  "cs-CZ": "E2E sleva 100 %",
  "en-US": "E2E 100% discount",
  "de-DE": "E2E 100% discount",
  "uk-UA": "E2E 100% discount",
  "sk-SK": "E2E sleva 100 %",
  "vi-VN": "E2E 100% discount",
  "hi-IN": "E2E 100% discount",
};

const formatZeroTotalAdjustment = (locale: Locale) =>
  formatDiscountAdjustment({ kind: "percentage", basisPoints: 10_000 }, locale);

const zeroTotalMoneyText = (locale: Locale) =>
  formatMoney(currencyCZK(0), locale);

export const toAppliedZeroTotalPaySummary = (
  data: Pick<CheckoutData, "locale">
) => ({
  appliedMessage: appliedDiscountMessage(data.locale),
  totalLabel: m.checkoutSummaryItemTotal({}, { locale: data.locale }),
  zeroTotal: zeroTotalMoneyText(data.locale),
});

// The in-page functions below run in the browser, so they must not close over
// anything.

/**
 * Whether the pay summary shows exactly one zero total line and the applied
 * discount message.
 */
export const isAppliedZeroTotalPaySummary = ({
  appliedMessage,
  totalLabel,
  zeroTotal,
}: ReturnType<typeof toAppliedZeroTotalPaySummary>) => {
  const normalize = (value: string | null | undefined) =>
    (value ?? "").replace(/\s+/g, " ").trim();
  // Match the label with the amount in the same summary line.
  const totalRows = [...document.querySelectorAll("div")].filter((div) => {
    const [label, amount] = div.children;
    return (
      div.children.length === 2 &&
      label?.tagName === "SPAN" &&
      normalize(label.textContent) === normalize(totalLabel) &&
      normalize(amount?.textContent) === normalize(zeroTotal)
    );
  });
  if (totalRows.length !== 1) return false;
  return normalize(document.body?.innerText).includes(
    normalize(appliedMessage)
  );
};

/** Lower-cases the expected literals as the tooltip text is compared. */
export const toDiscountListedOnce = ({
  adjustmentText,
  label,
}: {
  readonly adjustmentText: string;
  readonly label: string;
}) => ({
  adjustmentText: adjustmentText.toLocaleLowerCase(),
  label: label.toLocaleLowerCase(),
});

/**
 * Whether the discount details tooltip lists the discount with its
 * adjustment exactly once.
 */
export const isDiscountListedOnce = (
  expected: ReturnType<typeof toDiscountListedOnce>
) => {
  const normalize = (value: string | null | undefined) =>
    (value ?? "").replace(/\s+/g, " ").trim();
  const trigger = document.querySelector("[data-checkout-discount-details]");
  if (!trigger) return false;
  const descriptionId = trigger.getAttribute("aria-describedby");
  if (!descriptionId) return false;
  const content = document.getElementById(descriptionId);
  if (!content) return false;
  const items = [...content.querySelectorAll("li")];
  // Normalize the expected literals with the same function as the DOM text:
  // localized formatting such as the Czech percent keeps NBSP, so comparing
  // raw literals against normalized text silently never matches.
  const label = normalize(expected.label);
  const adjustment = normalize(expected.adjustmentText);
  const matches = items.filter((item) => {
    const text = normalize(item.textContent).toLocaleLowerCase();
    return text.includes(label) && text.includes(adjustment);
  });
  return matches.length === 1;
};

export const toSelectedDurationZeroPrice = (data: {
  readonly locale: CheckoutData["locale"];
  readonly meetingRoom?: Pick<
    NonNullable<CheckoutData["meetingRoom"]>,
    "duration"
  >;
}) => {
  assert(data.meetingRoom, "reservation-link checkout interval missing");
  return {
    discountedPriceText: m.checkoutSummaryDiscountedPrice(
      { price: zeroTotalMoneyText(data.locale) },
      { locale: data.locale }
    ),
    durationKey: getMeetingRoomReservationDurationKey(
      data.meetingRoom.duration
    ),
    zeroTotal: zeroTotalMoneyText(data.locale),
  };
};

/**
 * Whether the selected duration option advertises the discounted zero price
 * both as its semantic discounted-price text and as its visible amount.
 */
export const isSelectedDurationZeroPrice = ({
  discountedPriceText,
  durationKey,
  zeroTotal,
}: ReturnType<typeof toSelectedDurationZeroPrice>) => {
  const normalize = (value: string | null | undefined) =>
    (value ?? "").replace(/\s+/g, " ").trim();
  const option = document.querySelector(
    `[data-reservation-type-option="${durationKey}"]`
  );
  if (!(option instanceof HTMLElement)) return false;
  // Semantic discounted-price text plus the visible current amount must both
  // carry the exact zero; the struck-through original amount is a <del>, so a
  // positive original amount never matches.
  const discounted = [...option.querySelectorAll("span")].filter(
    (span) => normalize(span.textContent) === normalize(discountedPriceText)
  );
  if (discounted.length !== 1) return false;
  return [...option.querySelectorAll('span[aria-hidden="true"]')].some(
    (span) => normalize(span.textContent) === normalize(zeroTotal)
  );
};

const assertAppliedZeroTotalPaySummary = ({
  config,
  data,
  openSession,
}: {
  readonly config: WorkspaceE2EConfig;
  readonly data: CheckoutData;
  readonly openSession: OpenE2EBrowserSession;
}): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const browser = yield* openSession;
    yield* waitForPageCondition(
      browser,
      "applied zero-total reservation-link pay summary",
      isAppliedZeroTotalPaySummary,
      toAppliedZeroTotalPaySummary(data),
      { timeoutMs: config.timeouts.uiTransition }
    );
    // Open the existing discount details tooltip and require the fixture
    // discount exactly once; automatic discounts may coexist.
    const triggerSelector = "[data-checkout-discount-details]";
    yield* waitForReactHandler(browser, triggerSelector, "onFocus", {
      timeoutMs: config.timeouts.uiTransition,
    });
    yield* scrollIntoView(browser, triggerSelector, {
      timeoutMs: config.timeouts.browserAction,
    });
    yield* browser.use("focus browser element", (page) =>
      page
        .locator(triggerSelector)
        .filter({ visible: true })
        .focus({ timeout: config.timeouts.browserAction })
    );
    yield* waitForPageCondition(
      browser,
      "zero-total discount listed exactly once",
      isDiscountListedOnce,
      toDiscountListedOnce({
        adjustmentText: formatZeroTotalAdjustment(data.locale),
        label: zeroTotalDiscountLabels[data.locale],
      }),
      { timeoutMs: config.timeouts.uiTransition }
    );
  });

const returnToReservationWithConflictingQuery = ({
  config,
  data,
  locale,
  replacementData,
  openSession,
}: {
  readonly config: WorkspaceE2EConfig;
  readonly data: CheckoutData;
  readonly locale: LinkLocale;
  readonly replacementData: CheckoutData;
  readonly openSession: OpenE2EBrowserSession;
}): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const reservationPath = `/${locale}/reservation/meeting-room`;
    const browser = yield* openSession;
    // The Pay page links back to both reservation steps; the selection
    // step's link carries no `step`.
    yield* activateHydratedElement(
      browser,
      `a[href^="${reservationPath}?payState="]:not([href*="step="])`,
      { timeoutMs: config.timeouts.browserAction }
    );
    yield* waitForPageUrl({
      description: "restored reservation page",
      matches: (value) => {
        const url = parseUrl(value);
        return (
          url?.pathname === reservationPath && url.searchParams.has("payState")
        );
      },
      session: browser,
      timeoutMs: config.timeouts.uiTransition,
    });
    const restoredHref = yield* readPageUrl(browser);
    const conflictingUrl = yield* tryWorkspaceE2ESync(
      "build conflicting public query URL",
      () => {
        assert(data.meetingRoom, "original reservation interval missing");
        assert(replacementData.meetingRoom, "replacement interval missing");
        const url = parseUrl(restoredHref ?? "");
        assert(url, "restored reservation URL missing");
        url.searchParams.set(discountCodeQueryParam, unknownLinkCode);
        url.searchParams.set("email", testEmailAddress("conflicting-link"));
        url.searchParams.set("name", "Conflicting Link Name");
        url.searchParams.set("phone", "+420999999999");
        // The selection the page writes after an edit: it replaces the
        // restored selection, while contact details and the link code stay
        // signed.
        url.searchParams.set(
          "duration",
          getMeetingRoomReservationDurationKey(
            replacementData.meetingRoom.duration
          )
        );
        url.searchParams.set(
          "startDateTime",
          replacementData.meetingRoom.startDateTime
        );
        return url.href;
      }
    );
    yield* openPage(browser, config, conflictingUrl, {
      timeoutMs: config.timeouts.browserNavigation,
    });
    yield* waitForPageCondition(
      browser,
      "edited public selection with the signed contact details",
      isPrefilledReservation,
      toPrefilledReservation(replacementData, {
        reservationPeople: "contact-only",
      }),
      { timeoutMs: config.timeouts.uiTransition }
    );
    yield* waitForPageCondition(
      browser,
      "restored edit keeps the signed link code's zero price",
      isSelectedDurationZeroPrice,
      toSelectedDurationZeroPrice(replacementData),
      { timeoutMs: config.timeouts.uiTransition }
    );
  });

const assertSupersededLinkHold = ({
  datasourceConfig,
  firstOrderId,
  secondOrderId,
  secondRow,
}: {
  readonly datasourceConfig: DatasourceConfig;
  readonly firstOrderId: WorkspaceReservationId;
  readonly secondOrderId: WorkspaceReservationId;
  readonly secondRow: CheckoutRow;
}): Effect.Effect<void, WorkspaceE2EError, E2EDatabase> =>
  Effect.gen(function* () {
    const firstRow = yield* readCheckoutRow(firstOrderId).pipe(
      Effect.flatMap((row) =>
        tryWorkspaceE2ESync("read superseded reservation-link row", () => {
          assert(row, "superseded reservation-link row missing");
          return row;
        })
      )
    );
    const firstDotyposId = yield* tryWorkspaceE2ESync(
      "read superseded Dotypos id",
      () => {
        assert(
          firstRow.dotypos_reservation_id,
          "superseded Dotypos id missing"
        );
        return firstRow.dotypos_reservation_id;
      }
    );
    const secondDotyposId = yield* tryWorkspaceE2ESync(
      "read replacement Dotypos id",
      () => {
        assert(
          secondRow.dotypos_reservation_id,
          "replacement Dotypos id missing"
        );
        return secondRow.dotypos_reservation_id;
      }
    );
    const firstDotyposStatus = yield* readDotyposReservationStatus(
      datasourceConfig,
      firstDotyposId
    );
    const secondDotyposStatus = yield* readDotyposReservationStatus(
      datasourceConfig,
      secondDotyposId
    );
    yield* tryWorkspaceE2ESync("assert reservation-link hold replaced", () => {
      assert(
        secondOrderId !== firstOrderId,
        "resubmission reused the order id"
      );
      assert(
        firstRow.reservation_state === "cancelled",
        "superseded reservation-link hold was not cancelled"
      );
      assertHeldRowHasNoPaymentOrFulfillment(firstRow);
      assert(
        firstDotyposStatus === "CANCELLED",
        "superseded Dotypos hold was not cancelled"
      );
      assert(
        secondDotyposStatus === "NEW",
        "replacement Dotypos hold is not pending"
      );
    });
  });

const trackCheckoutState = (
  flowStates: CheckoutFlowState[],
  data: CheckoutData
) => {
  const state: CheckoutFlowState = { data };
  flowStates.push(state);
  return state;
};
