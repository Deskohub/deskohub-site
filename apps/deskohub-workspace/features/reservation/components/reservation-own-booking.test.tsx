import "@/shared/polyfills/temporal";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { customerApiClientHeader } from "@deskohub/workspace-customer-api/client-header";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import type { RequestedReservationTime } from "./reservation-own-booking";

registerWorkspaceComponentTestEnv();
const { cleanup, render, waitFor } = await import(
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
