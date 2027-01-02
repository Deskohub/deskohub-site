import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import {
  DotyposService,
  DotyposTableIdSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { reservationOrderIssuanceSchema } from "@deskohub/workspace-domain/features/reservation/reservation-order";
import { asc, eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import { useAction } from "next-safe-action/hooks";
import { Activity } from "react";
import { useForm } from "react-hook-form";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { workspaceReservations } from "@/db/schema";
import { WorkspaceLockSections } from "@/db/workspace-locks";
import { mockBrowserAccountSession } from "@/features/account/account-session.test-utils";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@/features/account/customer-account";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { ReservationHoldCleanupScheduleService } from "@/features/checkout/backend/holds";
import { holdReleaseDotypos } from "@/features/checkout/backend/holds/hold-release-dotypos.test-utils";
import { WorkspaceTableAssignmentServiceMock } from "@/features/checkout/backend/reservation/workspace-table-assignment.service.mock";
import { checkoutDetailsSchema } from "@/features/checkout/schemas/checkout-details";
import { m } from "@/features/i18n";
import type { PreparePayStateInput } from "@/features/reservation/actions/prepare-pay-state.schema";
import { toExistingBooking } from "@/features/reservation/actions/prepare-pay-state-form";
import { OpenSpaceTableMoves } from "@/features/team-table/backend/open-space-table-moves";
import { TeamTableHoldClaims } from "@/features/team-table/backend/team-table-hold-claims";
import { Button } from "@/shared/components/ui/button";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import {
  workspaceRouterPush as push,
  workspaceUseAction,
} from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { coworkCardPayments } from "../backend/cowork-card-payments.test-utils";
import { ReservationHolds } from "../backend/reservation-holds.service";
import { WorkspaceAvailabilityService } from "../backend/workspace-availability.service";
import { WorkspaceReservationRepository } from "../backend/workspace-reservation.repository";
import { dotyposCreatedReservationFixture } from "../backend/workspace-reservation.test-utils";

const preparePayState = mock(
  (_input: PreparePayStateInput): Promise<object> => Promise.resolve({})
);
const browserSession = mockBrowserAccountSession();
mock.module("@/features/reservation/actions/prepare-pay-state", () => ({
  preparePayState,
}));
mock.module(
  "@/features/agent-tools/webmcp/use-prepare-reservation-site-tool",
  () => ({ usePrepareReservationSiteTool: () => undefined })
);
mock.module("./use-checkout-email-verification", () => ({
  useCheckoutEmailVerification: () => ({
    clearError: () => undefined,
    error: undefined,
    isVerifying: false,
    verify: () => undefined,
  }),
}));
mock.module("./use-reservation-checkout-step", () => ({
  useReservationCheckoutStep: () => ({
    goTo: () => undefined,
    step: "contact",
  }),
}));

// React DOM detects input events when it loads, so the DOM must exist first.
registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react/pure"
);
const { ReservationCheckoutForm } = await import("./reservation-checkout-form");

const postgresDatabase = await connectWorkspacePostgresTestDatabase();

const contact = {
  name: "Ada Lovelace",
  email: testEmailAddress("ada"),
  phone: "+420777777777",
};
const decodeVisit = (coffee: boolean) => {
  const visit = Schema.decodeUnknownSync(reservationOrderIssuanceSchema("CZ"))({
    kind: "cowork",
    entryTier: "open-space",
    date: "2099-06-10",
    coffee,
    ...contact,
    billing: { purpose: "personal", invoice: "none" },
  });
  if (visit.kind !== "cowork") throw new Error("Expected a coworking visit");
  return visit;
};
const visits = { plain: decodeVisit(false), coffee: decodeVisit(true) };

const price = { value: 29_000, exponent: 2, currency: "CZK" };
const checkoutDetailsFor = (reservation: PreparePayStateInput["reservation"]) =>
  Schema.decodeUnknownSync(checkoutDetailsSchema)({
    locale: "en-US",
    reservation,
    payment: {
      expectedPrice: price,
      undiscountedPrice: price,
      discounts: [],
      summary: { sections: [], total: price },
    },
    legal: {},
  });

/** The checkout form, with coffee as its only choice. */
function BookingForm() {
  const form = useForm({
    defaultValues: {
      billing: { purpose: "personal" as const, invoice: "none" as const },
      coffee: false,
      emailConfirmation: "",
      marketingConsent: false,
      ...contact,
    },
  });
  return (
    <>
      <Button
        id="coffee"
        onClick={() => form.setValue("coffee", !form.getValues("coffee"))}
      >
        Coffee
      </Button>
      <ReservationCheckoutForm
        advertisedPrice={{
          isError: false,
          isFetching: false,
          retry: () => undefined,
          token: "signed-price",
        }}
        availability={{ isPending: false }}
        checkoutCustomer={{
          status: "linked",
          replacesTypedContact: false,
          existingCustomer: {
            contact,
            hasMarketingConsent: true,
            initialMode: "account",
            otherContact: contact,
          },
        }}
        fields={{
          selection: [],
          emailConfirmation: "emailConfirmation",
          marketingConsent: { name: "marketingConsent", value: true },
        }}
        form={form}
        getReservation={({ coffee }) => visits[coffee ? "coffee" : "plain"]}
        locale="en-US"
        onHoldPrepared={() => undefined}
        selection={{ kind: "cowork", fromSearchParams: () => undefined }}
        selectionSummary={{ reservationTitle: "Open Space", rows: [] }}
      >
        {null}
      </ReservationCheckoutForm>
    </>
  );
}

describe.skipIf(!postgresDatabase)(
  "a form submitted again after its payment started",
  () => {
    const postgres = requireTestDatabase(postgresDatabase);
    const payments = coworkCardPayments(postgres, () =>
      NexiOrderIdSchema.make(`order-${crypto.randomUUID()}`)
    );
    const authors: CustomerAccountId[] = [];

    afterEach(async () => {
      cleanup();
      browserSession.releaseChecks();
      browserSession.failChecks(false);
      preparePayState.mockReset();
      push.mockClear();
      await payments.forget(authors);
      for (const author of authors) {
        await postgres.db
          .delete(workspaceReservations)
          .where(eq(workspaceReservations.authorAccountId, author))
          .pipe(Effect.runPromise);
      }
      authors.length = 0;
    });
    afterAll(unregisterWorkspaceComponentTestEnv);

    /** A signed-in customer, whose every Pay page starts its payment if it does. */
    const signIn = async ({ startsPayment = true } = {}) => {
      const author = await workspaceFixtures(postgres.db)
        .customerAccount()
        .pipe(Effect.runPromise);
      authors.push(author);
      browserSession.signIn(author);
      const customer = syntheticDotyposCustomerId();
      const records: ReturnType<typeof dotyposCreatedReservationFixture>[] = [];
      const createReservation = mock<
        DotyposService["Service"]["createReservation"]
      >((input) =>
        Effect.sync(() => {
          const record = dotyposCreatedReservationFixture(
            `dotypos-hold-${crypto.randomUUID()}`,
            input
          );
          records.push(record);
          return record;
        })
      );
      const provider = Layer.mock(DotyposService, {
        createReservation,
        listActiveReservationsOverlapping: () => Effect.sync(() => records),
        ...holdReleaseDotypos({
          getReservationStatus: () => Effect.succeed("NEW"),
          cancelReservation: (id) =>
            Effect.sync(() => {
              const index = records.findIndex((record) => record.id === id);
              if (index >= 0) records.splice(index, 1);
            }),
        }),
      });
      const layer = ReservationHolds.Default.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            WorkspaceDatabaseAdvisoryLock.makeLayer(postgres.databasePool),
            WorkspaceReservationRepository.Default.pipe(
              Layer.provide(postgres.layer)
            ),
            Layer.mock(WorkspaceAvailabilityService, {
              ensureAvailable: () => Effect.void,
            }),
            Layer.mock(OpenSpaceTableMoves, {}),
            provider,
            TeamTableHoldClaims.Default.pipe(
              Layer.provide(Layer.merge(postgres.layer, provider))
            ),
            WorkspaceTableAssignmentServiceMock({
              assignTableId: () =>
                Effect.succeed(DotyposTableIdSchema.make("table-id")),
            }),
            Layer.mock(ReservationHoldCleanupScheduleService, {
              enqueueCleanup: () => Effect.void,
            }),
            recordCheckoutAnalytics().layer,
            TestSealedStateKeys
          )
        )
      );
      const orders = () =>
        postgres.db
          .select()
          .from(workspaceReservations)
          .where(eq(workspaceReservations.authorAccountId, author))
          .orderBy(asc(workspaceReservations.id))
          .pipe(Effect.runPromise);

      workspaceUseAction.mockImplementation((action, options) =>
        useAction(action, options)
      );
      const book = (input: PreparePayStateInput) =>
        ReservationHolds.pipe(
          Effect.flatMap((holds) =>
            holds.holdForAttempt({
              checkout: {
                sessionId: input.checkoutSessionId,
                attemptId: input.checkoutAttemptId,
                ownBookingChoice: input.ownBookingChoice,
              },
              reservation: input.reservation,
              booking: {
                author,
                customer,
                locale: "en-US",
                purpose: "personal",
                bookedAt: Temporal.Now.instant(),
              },
              checkoutDetails: checkoutDetailsFor(input.reservation),
            })
          ),
          WorkspaceLockSections.customerAccount(author),
          Effect.provide(layer)
        );
      preparePayState.mockImplementation((input) =>
        book(input).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const row = (yield* Effect.promise(orders)).find(
                ({ paymentState, reservationState }) =>
                  reservationState === "held" && paymentState === "not_started"
              );
              if (!row) throw new Error("Expected an order");
              if (startsPayment) yield* payments.start(row);
              return {
                status: "ready",
                accountId: author,
                redirectUrl: "/en-US/checkout/pay?payState=held",
                expiresAt: "2099-06-10T07:10:00.000Z",
              };
            })
          ),
          Effect.catchTag("CheckoutAttemptBookedError", (existing) =>
            Effect.succeed(toExistingBooking(existing, "en-US"))
          ),
          Effect.catchTag("DotyposUnavailable", () =>
            Effect.succeed({ status: "error", message: "failed" })
          ),
          Effect.map((data) => ({ data })),
          Effect.runPromise
        )
      );
      return {
        /** Dotypos refuses the next booking without making it. */
        refuseNextBooking: () =>
          createReservation.mockImplementationOnce(() =>
            Effect.fail(
              new DotyposUnavailable({
                operation: "createReservation",
                reason: "rate-limited",
                httpStatus: 429,
                request: "reservation.create",
              })
            )
          ),
        payable: async () =>
          (await orders()).map(({ reservationState, paymentState }) => [
            reservationState,
            paymentState,
          ]),
      };
    };

    const openForm = () => {
      const page = (mode: "hidden" | "visible") => (
        <Activity mode={mode}>
          <BookingForm />
        </Activity>
      );
      const view = render(page("visible"));
      const element = (selector: string) =>
        view.container.querySelector(selector);
      const click = (selector: string) =>
        act(async () => {
          fireEvent.click(elementOf(element(selector), HTMLElement));
        });
      /** Clicks, and waits for the server's answer. */
      const send = async (selector: string) => {
        const sent = preparePayState.mock.calls.length;
        await click(selector);
        await waitFor(() =>
          expect(preparePayState).toHaveBeenCalledTimes(sent + 1)
        );
        await act(async () => {
          await Promise.allSettled([
            preparePayState.mock.results.at(-1)?.value,
          ]);
        });
      };
      return {
        asks: () => element("[data-existing-booking]") !== null,
        opens: () =>
          element("#reservation-repeated-booking-open")?.getAttribute("href"),
        /** To another page, which Next keeps this one hidden behind, or back. */
        show: (mode: "hidden" | "visible") =>
          act(async () => view.rerender(page(mode))),
        focus: (selector: string) =>
          elementOf(element(selector), HTMLElement).focus(),
        noticeHasFocus: () =>
          element("[data-existing-booking]")?.contains(
            document.activeElement
          ) ?? false,
        bookAnother: () => send("#reservation-repeated-booking-another"),
        close: view.unmount,
        /** Back from the Pay page, with the whole page restored. */
        goBack: () =>
          act(async () => {
            window.dispatchEvent(
              Object.assign(new Event("pageshow"), { persisted: true })
            );
          }),
        /** What the form says went wrong, while it can be sent again. */
        retryableError: () =>
          element("#reservation-submit:not(:disabled)") &&
          element("[role=alert]")?.textContent,
        submit: () => send("#reservation-submit"),
        toggleCoffee: () => click("#coffee"),
      };
    };

    test("asks after an edit that never reached the server and its undo", async () => {
      const { payable } = await signIn();
      const form = openForm();
      await form.submit();
      await form.goBack();

      await form.toggleCoffee();
      preparePayState.mockImplementationOnce(() =>
        Promise.reject(new Error("offline"))
      );
      await form.submit();
      await form.toggleCoffee();
      await form.submit();

      expect(form.asks()).toBe(true);
      expect(await payable()).toEqual([["held", "pending"]]);
    });

    test("asks about the payment before it takes an edit", async () => {
      const { payable } = await signIn();
      const form = openForm();
      await form.submit();
      await form.goBack();

      await form.toggleCoffee();
      await form.submit();

      expect(form.asks()).toBe(true);
      expect(await payable()).toEqual([["held", "pending"]]);
    });

    test("asks when a failed try is sent again after another tab started paying", async () => {
      const { payable, refuseNextBooking } = await signIn();
      refuseNextBooking();
      const failed = openForm();
      await failed.submit();
      const other = openForm();
      await other.submit();
      other.close();

      await failed.submit();

      const [first, , again] = preparePayState.mock.calls;
      expect(again?.[0].checkoutAttemptId).toBe(
        first?.[0].checkoutAttemptId ?? ""
      );
      expect(failed.asks()).toBe(true);
      expect(await payable()).toEqual([
        ["draft", "not_started"],
        ["held", "pending"],
      ]);
    });

    test("shows the booking after Back only while its customer is signed in", async () => {
      await signIn();
      const first = openForm();
      await first.submit();
      first.close();
      const form = openForm();
      await form.submit();
      const booking = form.opens();
      expect(booking).toBeTruthy();

      await form.show("hidden");
      await form.show("visible");
      expect(form.opens()).toBe(booking);

      await form.show("hidden");
      await act(async () => browserSession.changeInAnotherTab(undefined));
      await form.show("visible");
      expect(form.opens()).toBeUndefined();
    });

    describe("while a session check is still running", () => {
      const openBooking = async () => {
        const { payable } = await signIn();
        const first = openForm();
        await first.submit();
        first.close();
        const form = openForm();
        await form.submit();
        const booking = form.opens();
        expect(booking).toBeTruthy();
        browserSession.holdChecks();
        return { booking, form, payable };
      };
      const refocus = () => window.dispatchEvent(new Event("focus"));
      const signOut = () => browserSession.changeInAnotherTab(undefined);
      const switchAccount = () =>
        browserSession.changeInAnotherTab(
          customerAccountIdSchema.make("account-b")
        );

      test.each([
        ["a sign-out after it began", [refocus, signOut]],
        ["a sign-out before it began", [signOut, refocus]],
        ["a switch after it began", [refocus, switchAccount]],
        ["a switch before it began", [switchAccount, refocus]],
      ])("drops the booking's link at once on %s", async (_label, events) => {
        const { form } = await openBooking();

        for (const event of events) await act(async () => void event());
        expect(form.opens()).toBeUndefined();

        await act(async () => browserSession.releaseChecks());
        expect(form.opens()).toBeUndefined();
      });

      test("brings the link back for the same customer", async () => {
        const { booking, form } = await openBooking();

        await act(async () => void refocus());
        expect(form.opens()).toBeUndefined();

        await act(async () => browserSession.releaseChecks());
        expect(form.opens()).toBe(booking);
      });

      test("books nothing when the form is sent in the meantime", async () => {
        const { booking, form, payable } = await openBooking();
        await act(async () => void refocus());

        await form.submit();
        expect(await payable()).toEqual([["held", "pending"]]);

        await act(async () => browserSession.releaseChecks());
        expect(form.opens()).toBe(booking);
        expect(await payable()).toEqual([["held", "pending"]]);
      });

      test.each([
        [
          "returns to the notice that had it",
          "#reservation-repeated-booking-open",
          true,
        ],
        ["stays in the field that had it", "#coffee", false],
      ])("the keyboard focus %s", async (_label, selector, returns) => {
        const { form } = await openBooking();
        expect(form.noticeHasFocus()).toBe(true);
        form.focus(selector);

        await act(async () => void refocus());
        await act(async () => browserSession.releaseChecks());

        expect(form.noticeHasFocus()).toBe(returns);
      });
    });

    test("keeps one hold when its answer was dropped and the form is sent again", async () => {
      const { payable } = await signIn({ startsPayment: false });
      const form = openForm();
      const book = preparePayState.getMockImplementation();
      preparePayState.mockImplementationOnce(async (input) => {
        const held = await book?.(input);
        browserSession.failChecks(true);
        browserSession.announceChange();
        return held ?? {};
      });

      await form.submit();
      expect(push).not.toHaveBeenCalled();
      expect(form.retryableError()).toContain(
        m.reservationErrorMessage({}, { locale: "en-US" })
      );
      expect(await payable()).toEqual([["held", "not_started"]]);

      browserSession.failChecks(false);
      await form.submit();
      expect(push).toHaveBeenCalledTimes(1);
      expect(await payable()).toEqual([["held", "not_started"]]);
    });

    test.each(["pending", "failed"])(
      "never shows the booking to somebody verified after a %s first check",
      async (first) => {
        await signIn();
        const earlier = openForm();
        await earlier.submit();
        earlier.close();
        if (first === "pending") browserSession.holdChecks();
        else browserSession.failChecks(true);
        const form = openForm();
        await form.submit();
        expect(form.opens()).toBeUndefined();

        browserSession.signIn(customerAccountIdSchema.make("account-b"));
        browserSession.failChecks(false);
        await act(async () => browserSession.releaseChecks());
        await act(async () => void window.dispatchEvent(new Event("focus")));
        expect(form.opens()).toBeUndefined();

        await act(async () => void browserSession.announceChange());
        expect(form.opens()).toBeUndefined();
      }
    );

    test("asks on a reloaded page, and books another one when told to", async () => {
      const { payable } = await signIn();
      const first = openForm();
      await first.submit();
      first.close();

      const reloaded = openForm();
      await reloaded.submit();
      expect(reloaded.asks()).toBe(true);
      expect(await payable()).toEqual([["held", "pending"]]);

      await reloaded.bookAnother();
      expect(await payable()).toEqual([
        ["held", "pending"],
        ["held", "pending"],
      ]);

      // The choice was for that one booking, not for what is submitted next.
      await reloaded.goBack();
      await reloaded.toggleCoffee();
      await reloaded.submit();
      expect(reloaded.asks()).toBe(true);
      expect(await payable()).toHaveLength(2);
    });
  }
);
