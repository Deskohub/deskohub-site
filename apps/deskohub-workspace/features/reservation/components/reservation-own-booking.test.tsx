import "@/shared/polyfills/temporal";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { customerApiClientHeader } from "@deskohub/workspace-customer-api/client-header";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Activity } from "react";
import { mockBrowserAccountSession } from "@/features/account/account-session.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import type { RequestedReservationTime } from "./reservation-own-booking";

const session = mockBrowserAccountSession();
const accounts = {
  a: customerAccountIdSchema.make("account-a"),
  b: customerAccountIdSchema.make("account-b"),
};

registerWorkspaceComponentTestEnv();
const { act, cleanup, render, waitFor } = await import(
  "@testing-library/react/pure"
);
const { ReservationOwnBooking } = await import("./reservation-own-booking");

const orderId = "01a2d599-7790-7bd2-8eb2-f621aaff7ed6";
const at = { startsAt: "2099-06-10T08:00:00Z", endsAt: "2099-06-10T09:00:00Z" };
const room = {
  orderId,
  product: { kind: "meeting-room" },
  status: "pending",
  ...at,
};

const read = spyOn(globalThis, "fetch");
beforeEach(() => session.signIn(accounts.a));
afterEach(() => {
  cleanup();
  read.mockReset();
});
afterAll(async () => {
  read.mockRestore();
  await unregisterWorkspaceComponentTestEnv();
});

const show = async (
  current: readonly object[],
  requested: RequestedReservationTime = { kind: "meeting-room", ...at }
) => {
  read.mockResolvedValue(Response.json({ current, past: [], unavailable: [] }));
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <ReservationOwnBooking locale="en-US" requested={requested} />
    </QueryClientProvider>
  );
  await waitFor(() => expect(read).toHaveBeenCalled());
  await waitFor(() => expect(client.isFetching()).toBe(0));
  return view.container.querySelector(
    `a[href="/en-US/reservation/status/${orderId}"]`
  );
};

describe("a taken place", () => {
  test.each<[string, object, RequestedReservationTime]>([
    ["meeting room", room, { kind: "meeting-room", ...at }],
    [
      "paid room",
      { ...room, status: "confirmed" },
      { kind: "meeting-room", ...at },
    ],
    [
      "office",
      { ...room, product: { kind: "office" } },
      { kind: "office", ...at },
    ],
    [
      "team table",
      { ...room, product: { kind: "other", family: "table" } },
      { kind: "table", ...at },
    ],
    [
      "coworking visit",
      { ...room, product: { kind: "cowork", tier: "open-space" } },
      { kind: "cowork", entryTier: "open-space", ...at },
    ],
  ])("leads to the customer's own %s", async (_name, own, requested) => {
    expect(await show([own], requested)).not.toBeNull();
    expect(read.mock.calls[0]?.[1]?.headers).toEqual({
      [customerApiClientHeader.name]: customerApiClientHeader.value,
    });
  });

  test("counts the setup time of the customer's own room", async () => {
    const later = { startsAt: at.endsAt, endsAt: "2099-06-10T10:00:00Z" };
    const withSetup = {
      ...room,
      ...later,
      setupStartsAt: "2099-06-10T08:45:00Z",
    };

    expect(await show([withSetup])).not.toBeNull();
  });

  test.each<[string, object[]]>([
    ["nothing of their own", []],
    ["a booking that ended unpaid", [{ ...room, status: "cancelled" }]],
    [
      "one right after it",
      [{ ...room, startsAt: at.endsAt, endsAt: "2099-06-10T10:00:00Z" }],
    ],
    ["another kind of space", [{ ...room, product: { kind: "office" } }]],
    ["one somebody else booked", [{ ...room, party: { kind: "booked-by" } }]],
    ["one made outside the website", [{ ...room, orderId: undefined }]],
  ])("says nothing more for a customer with %s", async (_name, current) => {
    expect(await show(current)).toBeNull();
  });
});

describe("a taken workstation", () => {
  const desk = (monitorOption?: string) => ({
    ...room,
    product: { kind: "cowork", tier: "reserved-desk" },
    bookedSelection: { selection: { monitorOption } },
  });
  const requested = {
    kind: "cowork",
    entryTier: "reserved-desk",
    takenMonitorOption: "2x27-qhd",
    otherPlaceFree: true,
    ...at,
  } as const;

  test("leads to the customer's own booking of that workstation", async () => {
    const link = await show([desk("2x27-qhd")], requested);

    expect(
      link
        ?.closest("[data-existing-booking]")
        ?.getAttribute("data-existing-booking")
    ).toBe("pending");
  });

  test.each(["1x32-4k", undefined])(
    "isn't explained by their desk with the workstation %s",
    async (monitorOption) => {
      expect(await show([desk(monitorOption)], requested)).toBeNull();
    }
  );

  test("leads to any desk of theirs once the day is full", async () => {
    const link = await show([desk()], {
      ...requested,
      takenMonitorOption: undefined,
      otherPlaceFree: undefined,
    });

    expect(link?.closest("[data-existing-booking=full]")).not.toBeNull();
  });
});

describe("the account behind the answer", () => {
  const openSlot = async () => {
    read.mockImplementation(
      Object.assign(() => Promise.resolve(Response.json({ current: [room] })), {
        preconnect: fetch.preconnect,
      })
    );
    const client = new QueryClient();
    const page = (mode: "hidden" | "visible") => (
      <QueryClientProvider client={client}>
        <Activity mode={mode}>
          <ReservationOwnBooking
            locale="en-US"
            requested={{ kind: "meeting-room", ...at }}
          />
        </Activity>
      </QueryClientProvider>
    );
    const form = () => render(page("visible"));
    const view = form();
    const link = ({ container } = view) => container.querySelector("a");
    await waitFor(() => expect(link()).not.toBeNull());
    const showPage = (mode: "hidden" | "visible") =>
      act(async () => view.rerender(page(mode)));
    return { client, form, link, showPage, view };
  };
  const answer = (respond: () => Promise<Response>) =>
    read.mockImplementation(
      Object.assign(respond, { preconnect: fetch.preconnect })
    );

  test("isn't shown again once a refresh is refused", async () => {
    const { client, form, link, view } = await openSlot();
    view.unmount();
    answer(() => Promise.resolve(new Response(null, { status: 401 })));
    const reads = read.mock.calls.length;

    const again = form();
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(client.isFetching()).toBe(0));

    expect(link(again)).toBeNull();
  });

  test("disappears when they sign out in another tab", async () => {
    const { client, link } = await openSlot();
    answer(() => Promise.resolve(new Response(null, { status: 401 })));

    await act(async () => session.changeInAnotherTab(undefined));

    expect(link()).toBeNull();
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .getAll()
          .filter(({ state }) => state.data !== undefined)
      ).toEqual([])
    );
  });

  test.each([
    ["signed out", undefined],
    ["switched to somebody else", accounts.b],
  ])("isn't there after Back once they %s", async (_label, next) => {
    const { link, showPage } = await openSlot();
    answer(() => Promise.withResolvers<Response>().promise);

    await showPage("hidden");
    await act(async () => session.changeInAnotherTab(next));
    await showPage("visible");

    expect(link()).toBeNull();
  });

  test("disappears before another account's answer arrives", async () => {
    const { link } = await openSlot();
    const next = Promise.withResolvers<Response>();
    answer(() => next.promise);
    const reads = read.mock.calls.length;

    await act(async () => session.changeInAnotherTab(accounts.b));
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads));
    expect(link()).toBeNull();

    const own = "01a2d599-7790-7bd2-8eb2-f621aaff7ed7";
    await act(async () =>
      next.resolve(Response.json({ current: [{ ...room, orderId: own }] }))
    );
    await waitFor(() =>
      expect(link()?.getAttribute("href")).toBe(
        `/en-US/reservation/status/${own}`
      )
    );
  });
});
