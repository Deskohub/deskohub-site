import { Effect } from "effect";
import { HttpClient } from "effect/http";
import { getWorkspaceOfficePrice } from "@/features/checkout/product-catalog";
import { formatMoney } from "@/shared/money/money";
import type { WorkspaceE2EDateAllocation } from "../allocation";
import { waitForPageText } from "../browser";
import type { OpenE2EBrowserSession } from "../browser-session";
import {
  loadOfficeAvailability,
  makeOfficeCheckoutData,
  type OfficeCheckoutSlot,
  selectAvailableOfficeSlots,
} from "../checkout/data";
import { toReservationStep } from "../checkout/reservation-form-preparation";
import type { DatasourceConfig, WorkspaceE2EConfig } from "../config";
import {
  toWorkspaceE2EError,
  tryWorkspaceE2ESync,
  type WorkspaceE2EError,
} from "../errors";
import { getWorkspaceE2EOfficeInvitees } from "../office";
import { pollUntil } from "../polling";
import { isPreviewPageAvailable } from "../preview-readiness";
import { assert, log } from "../runtime";
import { workspaceE2EPollIntervalMs } from "../timeouts";
import type {
  CheckoutData,
  CheckoutFlowState,
  WorkspaceE2ECase,
} from "../types";
import { executeCheckoutFlow } from "./checkout";

export type OfficeE2EPreparation = {
  // Held by the paid office checkout.
  readonly slot: OfficeCheckoutSlot;
  // Never held: the reservation URL-state cases only open and edit the form
  // for it, so it must stay apart from the paid range to remain available.
  readonly urlStateSlot: OfficeCheckoutSlot;
};

export const prepareOfficeE2E = (
  config: WorkspaceE2EConfig,
  allocation: WorkspaceE2EDateAllocation
): Effect.Effect<
  OfficeE2EPreparation | undefined,
  WorkspaceE2EError,
  HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const pageAvailable = yield* isPreviewPageAvailable(
      config,
      "/en-US/reservation/office",
      "data-office-price"
    );
    if (!pageAvailable) {
      log("Office checkout e2e skipped because the office page is disabled");
      return undefined;
    }

    const [slot, urlStateSlot] = yield* selectAvailableOfficeSlots(
      config,
      2,
      allocation
    );
    return yield* tryWorkspaceE2ESync("assign office checkout ranges", () => {
      assert(slot && urlStateSlot, "office checkout ranges missing");
      return { slot, urlStateSlot };
    });
  });

export const makeOfficeE2ECases = ({
  config,
  datasourceConfig,
  flowStates,
  preparation,
}: {
  readonly config: WorkspaceE2EConfig;
  readonly datasourceConfig: DatasourceConfig;
  readonly flowStates: CheckoutFlowState[];
  readonly preparation: OfficeE2EPreparation | undefined;
}): Effect.Effect<
  readonly WorkspaceE2ECase[],
  WorkspaceE2EError,
  HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    if (!preparation) return [];

    const httpClient = yield* HttpClient.HttpClient;
    const data = makeOfficeCheckoutData(
      config.baseUrl,
      preparation.slot,
      "office-paid-multi-day"
    );
    const state = trackCheckoutState(flowStates, data);

    return [
      {
        checkoutStates: [state],
        execute: ({ openSeparateSession, openSession, runStep }) =>
          executeCheckoutFlow({
            openSeparateSession,
            config,
            data,
            datasourceConfig,
            expectedReservationInvitees: getWorkspaceE2EOfficeInvitees(
              preparation.slot.seats
            ),
            flow: {
              id: "office-paid-multi-day",
              toReservationPreparation: toReservationStep,
            },
            payPageSteps: () => [
              {
                execute: assertOfficePayPage(config, data, openSession),
                id: "assert-office-pay-summary",
                timeoutMs: config.timeouts.uiTransition,
              },
              {
                execute: assertHeldOfficeUnavailable(config, data).pipe(
                  Effect.provideService(HttpClient.HttpClient, httpClient)
                ),
                id: "assert-held-office-unavailable",
                timeoutMs: config.timeouts.datasource,
              },
            ],
            runStep,
            openSession,
            state,
          }).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.mapError((cause) =>
              toWorkspaceE2EError(
                "run paid multi-day office checkout e2e case",
                cause
              )
            )
          ),
        id: "checkout-office-paid-multi-day",
        timeoutMs: config.timeouts.paidCheckoutCase,
      },
    ];
  });

const assertOfficePayPage = (
  config: WorkspaceE2EConfig,
  data: CheckoutData,
  openSession: OpenE2EBrowserSession
): Effect.Effect<void, WorkspaceE2EError> =>
  Effect.gen(function* () {
    const office = yield* getOfficeSlot(data);
    const dayCount =
      Temporal.PlainDate.from(office.startsOn).until(
        Temporal.PlainDate.from(office.endsOn),
        { largestUnit: "day" }
      ).days + 1;
    const dayLabel = dayCount === 1 ? "day" : "days";
    const accessTitle = ` · ${dayCount} ${dayLabel}`;
    const seatTitle = `${office.seats} ${office.seats === 1 ? "person" : "people"} × `;
    const price = formatMoney(
      getWorkspaceOfficePrice({
        dayCount,
        seats: office.seats,
      }),
      data.locale
    ).replaceAll(/\s+/g, " ");

    yield* waitForPageText({
      description: "office pay summary",
      matches: (text) => {
        const normalized = text.replaceAll(/\s+/g, " ");
        return (
          normalized.includes(accessTitle) &&
          normalized.includes(seatTitle) &&
          normalized.includes(price)
        );
      },
      session: yield* openSession,
      timeoutMs: config.timeouts.uiTransition,
    });
    log("Office pay summary validated");
  });

const assertHeldOfficeUnavailable = (
  config: WorkspaceE2EConfig,
  data: CheckoutData
): Effect.Effect<void, WorkspaceE2EError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const office = yield* getOfficeSlot(data);
    const availability = yield* pollUntil(
      loadOfficeAvailability(config, office).pipe(
        Effect.map((result) => (result.officeUnavailable ? result : undefined))
      ),
      {
        intervalMs: workspaceE2EPollIntervalMs.datasource,
        label: "held office range to become unavailable",
        timeoutMs: config.timeouts.datasource,
      }
    );

    yield* tryWorkspaceE2ESync("assert held office availability", () => {
      assert(
        availability.officeUnavailable,
        "held office range remained available"
      );
    });
    log("Held office range is exclusively unavailable");
  });

const getOfficeSlot = (data: CheckoutData) =>
  tryWorkspaceE2ESync("read office checkout range", () => {
    assert(data.office, "office checkout range missing");
    return data.office;
  });

const trackCheckoutState = (
  flowStates: CheckoutFlowState[],
  data: CheckoutData
) => {
  const state: CheckoutFlowState = { data };
  flowStates.push(state);
  return state;
};
