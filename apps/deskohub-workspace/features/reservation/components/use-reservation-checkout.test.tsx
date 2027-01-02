import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { defaultReservationBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import type { ExistingBooking } from "@deskohub/workspace-domain/features/checkout/existing-booking";
import {
  normalizedMeetingRoomReservationOrderSchema,
  normalizedOfficeReservationOrderSchema,
} from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useAction } from "next-safe-action/hooks";
import { Activity, type ReactNode } from "react";
import { mockBrowserAccountSession } from "@/features/account/account-session.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import type { PreparedOfficeCheckout } from "@/features/checkout/prepared-office-checkout";
import { m } from "@/features/i18n";
import type { PreparePayStateInput } from "@/features/reservation/actions/prepare-pay-state.schema";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import {
  workspaceRouterPush as push,
  workspaceUseAction,
  workspaceUseSearchParams,
} from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { plainDateStringSchema } from "@/shared/utils/temporal";

type PreparePayStateData =
  | {
      readonly status: "pricing_changed" | "ready";
      readonly redirectUrl?: string;
      readonly expiresAt?: string;
      readonly preparedOffice?: PreparedOfficeCheckout;
    }
  | (Partial<ExistingBooking> & {
      readonly status: "existing_booking";
      readonly redirectUrl: string;
    })
  | { readonly status: "error"; readonly message: string };

const accountSession = mockBrowserAccountSession();
const accounts = {
  a: customerAccountIdSchema.make("account-a"),
  b: customerAccountIdSchema.make("account-b"),
};
const leaveDocument = mock((_url: string) => true);
const documentNavigation = await import("@/shared/browser/document-navigation");
mock.module("@/shared/browser/document-navigation", () => ({
  ...documentNavigation,
  leaveDocument,
}));

const executeAsync = mock((_input: PreparePayStateInput) =>
  Promise.resolve({})
);
let preparePayStateOptions:
  | Parameters<typeof workspaceUseAction>[1]
  | undefined;

let analyticsAccepted = false;
const cookieConsent = await import("@/features/cookie-consent");
mock.module("@/features/cookie-consent", () => ({
  ...cookieConsent,
  useVisitorConsent: () => analyticsAccepted,
  visitorConsent: {
    ...cookieConsent.visitorConsent,
    accepts: () => analyticsAccepted,
  },
}));

const vercelAnalytics = await import("@vercel/analytics/react");
const track = mock(
  (..._args: Parameters<typeof vercelAnalytics.track>) => undefined
);
mock.module("@vercel/analytics/react", () => ({ ...vercelAnalytics, track }));

mock.module("@/features/reservation/actions/prepare-pay-state", () => ({
  preparePayState: executeAsync,
}));

const { subscribeAnalyticsAccountIdentity } = await import(
  "@/features/account/analytics-identity"
);
const { useReservationCheckout } = await import("./use-reservation-checkout");

const reservationFor = (startHour: number) =>
  normalizedMeetingRoomReservationOrderSchema.make({
    kind: "meeting-room",
    duration: { unit: "hour", amount: 1 },
    reservationDate: "2099-07-30",
    startsAt: `2099-07-30T0${startHour}:00:00Z`,
    endsAt: `2099-07-30T0${startHour + 1}:00:00Z`,
    name: "Ada Lovelace",
    email: testEmailAddress("ada"),
    phone: "+420777777777",
  });

const completePreparation = (data: PreparePayStateData) =>
  preparePayStateOptions?.onSuccess?.({
    data,
    input: { reservation: reservationFor(7) },
  });

const expiresAt = "2099-07-30T07:10:00.000Z";
const genericError = m.reservationErrorMessage({}, { locale: "en-US" });

const onHoldPrepared = mock((_payStateToken: string) => undefined);

const renderCheckout = (
  options: Parameters<typeof renderHook>[1] = undefined
) =>
  renderHook(
    () => useReservationCheckout({ locale: "en-US", onHoldPrepared }),
    options
  );

const submittedAttemptIds = () =>
  executeAsync.mock.calls.map(([input]) => input.checkoutAttemptId);

describe("useReservationCheckout", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });

  beforeEach(() => {
    accountSession.signIn(accounts.a);
    workspaceUseAction.mockImplementation((_action, options) => {
      preparePayStateOptions = options;
      return { executeAsync, isExecuting: false, result: {} };
    });
  });

  afterEach(() => {
    cleanup();
    accountSession.releaseChecks();
    accountSession.failChecks(false);
    accountSession.signIn(undefined);
    executeAsync.mockReset();
    executeAsync.mockResolvedValue({});
    push.mockClear();
    leaveDocument.mockClear();
    onHoldPrepared.mockClear();
    workspaceUseAction.mockReset();
    workspaceUseSearchParams.mockReturnValue(new URLSearchParams());
    preparePayStateOptions = undefined;
    analyticsAccepted = false;
    track.mockClear();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  test("reuses the checkout attempt for a resubmitted order and starts a new one when the order changes", () => {
    const { result } = renderCheckout();
    const start = (startHour: number) =>
      act(() => {
        result.current.startCheckout({
          advertisedPriceToken: "signed-price",
          reservation: reservationFor(startHour),
        });
      });

    start(7);
    start(7);
    start(8);
    start(8);

    const [first, resubmitted, changed, changedResubmitted] =
      submittedAttemptIds();
    expect(first).toBeString();
    expect(resubmitted).toBe(first);
    expect(changed).toBeString();
    expect(changed).not.toBe(first);
    expect(changedResubmitted).toBe(changed);
  });

  test("never exposes a rejected office checkout while a matching retry is pending", async () => {
    workspaceUseAction.mockImplementation((action, options) =>
      useAction(action, options)
    );
    const { result } = renderCheckout();
    const startsOn = plainDateStringSchema.make("2099-07-30");
    const endsOn = plainDateStringSchema.make("2099-07-31");
    const rejectedUrl = "/en-US/checkout/pay?payState=rejected";
    const retryUrl = "/en-US/checkout/pay?payState=retry";
    const rejected: PreparePayStateData = {
      status: "ready",
      redirectUrl: rejectedUrl,
      expiresAt,
      preparedOffice: {
        startsOn,
        endsOn,
        seats: 2,
        total: { value: 175_000, exponent: 2, currency: "CZK" },
      },
    };
    const pending = Promise.withResolvers<{ data: PreparePayStateData }>();
    executeAsync
      .mockResolvedValueOnce({ data: rejected })
      .mockImplementationOnce(() => pending.promise);
    const start = (seats: number) =>
      result.current.startCheckout({
        advertisedPriceToken: "signed-office-price",
        reservation: normalizedOfficeReservationOrderSchema.make({
          kind: "office",
          startsOn,
          endsOn,
          seats,
          name: "Ada Lovelace",
          email: testEmailAddress("ada"),
          phone: "+420777777777",
          billing: defaultReservationBillingSelection,
        }),
      });

    await act(async () => {
      expect(await start(3)).toMatchObject({ status: "error" });
    });
    expect(result.current.preparedCheckout).toBeUndefined();

    let retry: ReturnType<typeof start> | undefined;
    await act(async () => {
      retry = start(2);
    });
    try {
      expect(result.current.isSubmittingCheckout).toBe(true);
      expect(result.current.hasPreparedPayRedirect).toBe(false);
      expect(result.current.preparedCheckout).toBeUndefined();
      expect(push).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        pending.resolve({ data: { ...rejected, redirectUrl: retryUrl } });
        await retry;
      });
    }
    expect(result.current.preparedCheckout?.redirectUrl).toBe(retryUrl);
    expect(push.mock.calls).toEqual([[retryUrl]]);
  });

  describe("coming back from the pay page", () => {
    const payUrl = "/en-US/checkout/pay?payState=held";
    let shown = true;
    // Next keeps a page the customer left mounted in a hidden Activity.
    const wrapper = ({ children }: { readonly children: ReactNode }) => (
      <Activity mode={shown ? "visible" : "hidden"}>{children}</Activity>
    );

    const renderPrepared = async () => {
      shown = true;
      workspaceUseAction.mockImplementation((action, options) =>
        useAction(action, options)
      );
      executeAsync.mockResolvedValue({
        data: { status: "ready", redirectUrl: payUrl, expiresAt },
      });
      const view = renderCheckout({ wrapper });
      const start = () =>
        act(async () => {
          await view.result.current.startCheckout({
            advertisedPriceToken: "signed-price",
            reservation: reservationFor(7),
          });
        });
      await start();
      expect(view.result.current.isPreparingCheckout).toBe(true);
      return { ...view, start };
    };

    test("shows the form again, which can continue to payment again", async () => {
      const { rerender, result, start } = await renderPrepared();

      await act(async () => {
        shown = false;
        rerender();
      });
      await act(async () => {
        shown = true;
        rerender();
      });

      expect(result.current.isPreparingCheckout).toBe(false);
      expect(result.current.preparedCheckout).toBeUndefined();

      await start();
      expect(push.mock.calls).toEqual([[payUrl], [payUrl]]);
    });

    test("shows the form again when the browser restores the whole page", async () => {
      const { result } = await renderPrepared();
      const showPage = (persisted: boolean) =>
        act(async () => {
          window.dispatchEvent(
            Object.assign(new Event("pageshow"), { persisted })
          );
        });

      await showPage(false);
      expect(result.current.isPreparingCheckout).toBe(true);

      await showPage(true);
      expect(result.current.isPreparingCheckout).toBe(false);
    });

    test("opens the booking when the same submission already made one, and can be left again", async () => {
      const { result, start } = await renderPrepared();
      const statusUrl = "/en-US/reservation/status/booked";
      const existing = {
        status: "existing_booking",
        redirectUrl: statusUrl,
      } as const;
      const restorePage = () =>
        act(async () => {
          window.dispatchEvent(
            Object.assign(new Event("pageshow"), { persisted: true })
          );
        });
      await restorePage();
      executeAsync.mockResolvedValue({ data: existing });

      await start();

      expect(leaveDocument.mock.calls).toEqual([[statusUrl]]);
      expect(push).toHaveBeenCalledTimes(1);
      expect(new Set(submittedAttemptIds()).size).toBe(1);
      expect(result.current.submissionError).toBeUndefined();
      expect(result.current.isPreparingCheckout).toBe(true);

      await restorePage();
      expect(result.current.isPreparingCheckout).toBe(false);
    });

    test("asks about the customer's booking, and books another one as a checkout of its own", async () => {
      accountSession.signIn(accounts.a);
      const { result } = await renderPrepared();
      const orderId = workspaceReservationIdSchema.make(
        "01a2d599-7790-7bd2-8eb2-f621aaff7ed6"
      );
      const redirectUrl = `/en-US/reservation/status/${orderId}`;
      await act(async () => {
        window.dispatchEvent(
          Object.assign(new Event("pageshow"), { persisted: true })
        );
      });
      const submit = (besides?: typeof orderId) =>
        act(async () => {
          await result.current.startCheckout({
            advertisedPriceToken: "signed-price",
            reservation: reservationFor(7),
            ...(besides && { besidesOrderId: besides }),
          });
        });
      executeAsync.mockResolvedValue({
        data: {
          status: "existing_booking",
          accountId: accounts.a,
          redirectUrl,
          orderId,
          payment: "pending",
        },
      });

      await submit();

      expect(result.current.repeatedBooking).toEqual({
        accountId: accounts.a,
        orderId,
        payment: "pending",
        bookingUrl: redirectUrl,
      });
      expect(result.current.isPreparingCheckout).toBe(false);
      expect(leaveDocument).not.toHaveBeenCalled();

      executeAsync.mockResolvedValue({
        data: { status: "ready", redirectUrl: payUrl, expiresAt },
      });
      await submit(orderId);

      const [, asked, another] = executeAsync.mock.calls.map(
        ([input]) => input
      );
      expect(asked?.ownBookingChoice).toEqual({});
      expect(another?.ownBookingChoice).toEqual({ besides: orderId });
      expect(another?.checkoutSessionId).not.toBe(asked?.checkoutSessionId);
      expect(another?.checkoutAttemptId).not.toBe(asked?.checkoutAttemptId);
      expect(result.current.repeatedBooking).toBeUndefined();
      expect(push).toHaveBeenCalledTimes(2);
    });

    describe("the customer's booking once the account changes in another tab", () => {
      const orderId = workspaceReservationIdSchema.make(
        "01a2d599-7790-7bd2-8eb2-f621aaff7ed6"
      );
      const answer = {
        data: {
          status: "existing_booking",
          accountId: accounts.a,
          redirectUrl: `/en-US/reservation/status/${orderId}`,
          orderId,
          payment: "pending",
        },
      } as const;
      const hold = {
        data: {
          status: "ready",
          accountId: accounts.a,
          redirectUrl: payUrl,
          expiresAt,
        },
      } as const;
      const refocus = () => window.dispatchEvent(new Event("focus"));
      const openAsA = async () => {
        accountSession.signIn(accounts.a);
        const { rerender, result } = await renderPrepared();
        await act(async () => {
          window.dispatchEvent(
            Object.assign(new Event("pageshow"), { persisted: true })
          );
        });
        return {
          result,
          show: (visible: boolean) =>
            act(async () => {
              shown = visible;
              rerender();
            }),
          submit: () =>
            act(async () => {
              await result.current.startCheckout({
                advertisedPriceToken: "signed-price",
                reservation: reservationFor(7),
              });
            }),
        };
      };

      /** Submits as A, whose answer arrives when told to. */
      const submitLate = async (late: typeof answer | typeof hold) => {
        const form = await openAsA();
        push.mockClear();
        onHoldPrepared.mockClear();
        const reply = Promise.withResolvers<object>();
        executeAsync.mockImplementation(() => reply.promise);
        act(() => {
          void form.result.current.startCheckout({
            advertisedPriceToken: "signed-price",
            reservation: reservationFor(7),
          });
        });
        return {
          ...form,
          arrive: () => act(async () => reply.resolve(late)),
        };
      };

      test.each([
        ["signs out", undefined],
        ["signs in somebody else", accounts.b],
      ])("goes when it %s", async (_label, next) => {
        const { result, submit } = await openAsA();
        executeAsync.mockResolvedValue(answer);
        await submit();
        expect(result.current.repeatedBooking?.orderId).toBe(orderId);

        await act(async () => accountSession.changeInAnotherTab(next));

        expect(result.current.repeatedBooking).toBeUndefined();
      });

      test("never comes when the answer arrives after the change", async () => {
        const { result, submit } = await openAsA();
        executeAsync.mockImplementation(async () => {
          accountSession.changeInAnotherTab(accounts.b);
          return answer;
        });

        await submit();

        expect(result.current.repeatedBooking).toBeUndefined();
        expect(result.current.submissionError).toBe(genericError);
      });

      test("is back once the page has checked the session again", async () => {
        const { result, submit } = await openAsA();
        executeAsync.mockResolvedValue(answer);
        await submit();

        await act(async () => {
          window.dispatchEvent(new Event("focus"));
        });

        expect(result.current.repeatedBooking?.orderId).toBe(orderId);
      });

      describe("while a session check is still running", () => {
        const release = () => act(async () => accountSession.releaseChecks());
        const changes = (
          [
            ["a sign-out", undefined],
            ["a switch to somebody else", accounts.b],
          ] as const
        ).flatMap(([label, next]) => {
          const change = () => accountSession.changeInAnotherTab(next);
          return [
            [`${label} after the check began`, [refocus, change]] as const,
            [`${label} before the check began`, [change, refocus]] as const,
          ];
        });
        test.each(changes)("goes at once on %s", async (_label, events) => {
          const { result, submit } = await openAsA();
          executeAsync.mockResolvedValue(answer);
          await submit();
          expect(result.current.repeatedBooking?.orderId).toBe(orderId);
          accountSession.holdChecks();

          for (const event of events) await act(async () => void event());
          expect(result.current.repeatedBooking).toBeUndefined();

          await release();
          expect(result.current.repeatedBooking).toBeUndefined();
        });

        test.each(
          changes.flatMap(([label, events]) => [
            [label, "their booking", events, answer] as const,
            [label, "their hold", events, hold] as const,
          ])
        )("ignores, on %s, %s on its way", async (_l, _k, events, late) => {
          const { arrive, result } = await submitLate(late);
          accountSession.holdChecks();
          const expectNothing = () => {
            expect(result.current.repeatedBooking).toBeUndefined();
            expect(push).not.toHaveBeenCalled();
            expect(onHoldPrepared).not.toHaveBeenCalled();
          };

          for (const event of events) await act(async () => void event());
          await arrive();
          expectNothing();

          await release();
          expectNothing();
          expect(result.current.isPreparingCheckout).toBe(false);
          expect(result.current.submissionError).toBe(genericError);
        });

        test("is back for the same customer after the check", async () => {
          const { result, submit } = await openAsA();
          executeAsync.mockResolvedValue(answer);
          await submit();
          accountSession.holdChecks();

          await act(async () => void refocus());
          expect(result.current.repeatedBooking).toBeUndefined();
          expect(result.current.submissionError).toBeUndefined();
          expect(result.current.isPreparingCheckout).toBe(false);

          await release();
          expect(result.current.repeatedBooking?.orderId).toBe(orderId);
        });

        test("follows the same customer's hold once, without waiting", async () => {
          const { arrive } = await submitLate(hold);
          accountSession.holdChecks();

          await act(async () => void refocus());
          await arrive();
          expect(push.mock.calls).toEqual([[payUrl]]);
          expect(onHoldPrepared.mock.calls).toEqual([["held"]]);

          await release();
          expect(push).toHaveBeenCalledTimes(1);
          expect(onHoldPrepared).toHaveBeenCalledTimes(1);
        });
      });

      describe("when the session check fails", () => {
        const failCheck = () =>
          act(async () => {
            accountSession.failChecks(true);
            refocus();
          });

        test("hides it, with an error to try again, until a check succeeds", async () => {
          const { result, submit } = await openAsA();
          executeAsync.mockResolvedValue(answer);
          await submit();

          await failCheck();
          expect(result.current.repeatedBooking).toBeUndefined();
          expect(result.current.submissionError).toBe(genericError);

          accountSession.failChecks(false);
          await act(async () => void refocus());
          expect(result.current.repeatedBooking?.orderId).toBe(orderId);
          expect(result.current.submissionError).toBeUndefined();
        });

        test("still follows the hold, as nothing says the customer changed", async () => {
          const { arrive } = await submitLate(hold);

          await failCheck();
          await arrive();

          expect(push.mock.calls).toEqual([[payUrl]]);
          expect(onHoldPrepared.mock.calls).toEqual([["held"]]);
        });

        test("drops the hold after a change in another tab", async () => {
          const { arrive, result } = await submitLate(hold);

          accountSession.failChecks(true);
          await act(async () => accountSession.changeInAnotherTab(accounts.b));
          await arrive();

          expect(push).not.toHaveBeenCalled();
          expect(onHoldPrepared).not.toHaveBeenCalled();
          expect(result.current.isPreparingCheckout).toBe(false);
          expect(result.current.submissionError).toBe(genericError);
        });

        // The page's first verified account counts as a change too.
        test("can send a dropped hold again as the same attempt", async () => {
          accountSession.signIn(undefined);
          const stop = subscribeAnalyticsAccountIdentity(() => undefined);
          await act(async () => undefined);
          stop();
          accountSession.holdChecks();
          const { arrive, result, submit } = await submitLate(hold);
          await act(async () => accountSession.releaseChecks());
          await failCheck();

          await arrive();
          expect(push).not.toHaveBeenCalled();
          expect(result.current.isPreparingCheckout).toBe(false);
          expect(result.current.submissionError).toBe(genericError);

          executeAsync.mockResolvedValue(hold);
          await submit();
          expect(push.mock.calls).toEqual([[payUrl]]);
          const [dropped, again] = submittedAttemptIds().slice(-2);
          expect(again).toBe(dropped ?? "");
        });
      });

      describe.each(["pending", "failed"])(
        "while the page's first session check is %s and another customer signs in",
        (first) => {
          const verifyB = async () => {
            accountSession.signIn(accounts.b);
            accountSession.failChecks(false);
            await act(async () => accountSession.releaseChecks());
            await act(async () => void refocus());
          };
          beforeEach(() => {
            if (first === "pending") accountSession.holdChecks();
            else accountSession.failChecks(true);
          });

          test.each(
            (["before", "after"] as const).flatMap((when) => [
              [when, "their booking", answer] as const,
              [when, "their hold", hold] as const,
            ])
          )(
            "never shows or follows, %s the change is announced, %s",
            async (when, _kind, late) => {
              const { arrive, result } = await submitLate(late);
              await verifyB();
              if (when === "after") {
                await act(async () => void accountSession.announceChange());
              }

              await arrive();
              const expectNothing = () => {
                expect(result.current.repeatedBooking).toBeUndefined();
                expect(push).not.toHaveBeenCalled();
                expect(onHoldPrepared).not.toHaveBeenCalled();
                expect(result.current.isPreparingCheckout).toBe(false);
                expect(result.current.submissionError).toBe(genericError);
              };
              expectNothing();

              await act(async () => void accountSession.announceChange());
              expectNothing();
            }
          );

          test("never shows their booking that came before", async () => {
            const { arrive, result } = await submitLate(answer);
            await arrive();
            expect(result.current.repeatedBooking).toBeUndefined();

            await verifyB();
            expect(result.current.repeatedBooking).toBeUndefined();
          });
        }
      );

      // The site's layout usually follows the account while a page is hidden.
      describe.each([
        ["followed elsewhere", true],
        ["followed by nobody", false],
      ])("while the page is hidden and %s", (_label, isFollowed) => {
        let stop: (() => void) | undefined;
        beforeEach(() => {
          if (isFollowed) {
            stop = subscribeAnalyticsAccountIdentity(() => undefined);
          }
        });
        afterEach(() => {
          stop?.();
          stop = undefined;
        });
        const change = (next: typeof accounts.a | undefined) =>
          act(async () => accountSession.changeInAnotherTab(next));
        const others = [
          ["a sign-out", undefined],
          ["a switch to somebody else", accounts.b],
        ] as const;

        test.each(others)("doesn't return after %s", async (_change, next) => {
          const { result, show, submit } = await openAsA();
          executeAsync.mockResolvedValue(answer);
          await submit();

          await show(false);
          await change(next);
          await show(true);

          expect(result.current.repeatedBooking).toBeUndefined();
        });

        test("returns for the same customer", async () => {
          const { result, show, submit } = await openAsA();
          executeAsync.mockResolvedValue(answer);
          await submit();

          await show(false);
          await show(true);

          expect(result.current.repeatedBooking?.orderId).toBe(orderId);
        });

        const answers = [
          ["their booking", answer],
          // Only what follows the account can tell a hold's page of a change.
          ...(isFollowed ? [["their hold", hold] as const] : []),
        ] as const;
        describe.each(answers)("and %s is still on its way", (kind, late) => {
          test.each(
            others.flatMap(([label, next]) => [
              [label, "before", next] as const,
              [label, "after", next] as const,
            ])
          )(
            "ignores it after %s when it arrives %s Back",
            async (_change, when, next) => {
              const { arrive, result, show } = await submitLate(late);

              await show(false);
              await change(next);
              if (when === "before") await arrive();
              await show(true);
              if (when === "after") await arrive();

              expect(result.current.repeatedBooking).toBeUndefined();
              expect(result.current.preparedCheckout).toBeUndefined();
              expect(push).not.toHaveBeenCalled();
              expect(onHoldPrepared).not.toHaveBeenCalled();
              expect(result.current.isPreparingCheckout).toBe(false);
            }
          );

          test.each(["before", "after"])(
            "follows it for the same customer when it arrives %s Back",
            async (when) => {
              const { arrive, result, show } = await submitLate(late);

              await show(false);
              if (when === "before") await arrive();
              await show(true);
              if (when === "after") await arrive();

              if (kind === "their booking") {
                expect(result.current.repeatedBooking?.orderId).toBe(orderId);
              } else {
                expect(push.mock.calls).toEqual([[payUrl]]);
              }
            }
          );
        });
      });
    });

    test("hands over the hold, so it doesn't count as taken", async () => {
      await renderPrepared();

      expect(onHoldPrepared.mock.calls).toEqual([["held"]]);
    });
  });

  test("follows a pricing-changed redirect to the pay page", async () => {
    renderCheckout();

    await act(async () => {
      completePreparation({
        status: "pricing_changed",
        redirectUrl: "/en-US/checkout/pay?payState=fresh",
        expiresAt,
      });
    });

    expect(push).toHaveBeenCalledWith("/en-US/checkout/pay?payState=fresh");
  });

  test("shows the action's message when preparation fails", async () => {
    const { result } = renderCheckout();
    const message = m.reservationMeetingRoomUnavailable(
      {},
      { locale: "en-US" }
    );

    await act(async () => {
      completePreparation({ status: "error", message });
    });

    expect(result.current.submissionError).toBe(message);
    expect(push).not.toHaveBeenCalled();
  });

  test("shows the generic error when a prepared checkout has no pay page", async () => {
    const { result } = renderCheckout();

    await act(async () => {
      completePreparation({ status: "ready" });
    });

    expect(result.current.submissionError).toBe(genericError);
    expect(push).not.toHaveBeenCalled();
  });

  test("tracks a started checkout once per submission with analytics consent", async () => {
    analyticsAccepted = true;
    renderCheckout();
    const succeed = () =>
      act(async () => {
        completePreparation({
          status: "ready",
          redirectUrl: "/en-US/checkout/pay",
          expiresAt,
        });
      });

    await succeed();
    await succeed();

    expect(track).toHaveBeenCalledTimes(1);
    expect(track.mock.calls[0]?.[0]).toBe("workspace_checkout_started");
    expect(push).toHaveBeenCalledTimes(2);
  });

  test("tracks nothing without analytics consent", async () => {
    renderCheckout();

    await act(async () => {
      completePreparation({
        status: "ready",
        redirectUrl: "/en-US/checkout/pay",
        expiresAt,
      });
    });

    expect(track).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith("/en-US/checkout/pay");
  });

  test("shows the server's error, or the generic one without it", () => {
    const { result } = renderCheckout();
    const serverError = m.reservationAvailabilityError({}, { locale: "en-US" });

    act(() => {
      preparePayStateOptions?.onError?.({
        error: { serverError },
        input: undefined,
      });
    });
    expect(result.current.submissionError).toBe(serverError);

    act(() => {
      preparePayStateOptions?.onError?.({ error: {}, input: undefined });
    });
    expect(result.current.submissionError).toBe(genericError);
  });

  test("shows the generic error when the request does not reach the server", () => {
    const { result } = renderCheckout();

    act(() => {
      preparePayStateOptions?.onTransportError?.({
        error: new Error("network"),
        input: undefined,
      });
    });

    expect(result.current.submissionError).toBe(genericError);
  });
});
