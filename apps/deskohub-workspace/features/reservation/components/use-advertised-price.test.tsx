import "@/shared/polyfills/temporal";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  test,
} from "bun:test";
import {
  type AdvertisedPriceRequest,
  advertisedPriceRequestBatchSize,
  type PreloadedAdvertisedPrice,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { advertiseMeetingRoom } from "@/features/reservation/advertised-price.test-utils";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

import { plainDateStringSchema } from "@/shared/utils/temporal";

type AdvertisedPriceActionResult = {
  readonly data?: readonly PreloadedAdvertisedPrice[];
  readonly serverError?: string;
};

const getAdvertisedPrices = mock(
  (
    _requests: ReadonlyArray<AdvertisedPriceRequest>
  ): Promise<AdvertisedPriceActionResult> => new Promise(() => undefined)
);

mock.module("@/features/reservation/actions/get-advertised-price", () => ({
  getAdvertisedPrices,
}));

const { useAdvertisedPrices } = await import("./use-advertised-price");

const requests = Array.from({ length: 17 }, (_, index) => {
  const reservationDate = plainDateStringSchema.make(
    `2099-07-${String(index + 1).padStart(2, "0")}`
  );
  return {
    locale: "en-US",
    reservation: {
      kind: "meeting-room",
      details: {
        kind: "meeting-room",
        duration: { amount: 1, unit: "hour" },
        reservationDate,
        lastServiceDate: reservationDate,
      },
    },
  } satisfies AdvertisedPriceRequest;
});

const BatchHarness = () => {
  const results = useAdvertisedPrices(requests);
  return requests.map((request, index) => (
    <output
      data-testid={`advertised-price-${index}`}
      key={request.reservation.details.reservationDate}
    >
      {results[index]?.status}
    </output>
  ));
};

beforeAll(() => {
  registerWorkspaceComponentTestEnv();
});

beforeEach(() => {
  getAdvertisedPrices.mockImplementation(() => new Promise(() => undefined));
});

afterEach(() => {
  cleanup();
  getAdvertisedPrices.mockClear();
});

afterAll(async () => {
  await unregisterWorkspaceComponentTestEnv();
});

test("splits coalesced advertised prices into server-sized batches", async () => {
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <BatchHarness />
    </QueryClientProvider>
  );

  await waitFor(() => expect(getAdvertisedPrices).toHaveBeenCalledTimes(2));
  expect(
    getAdvertisedPrices.mock.calls.map(([batch]) => batch.length).toSorted()
  ).toEqual([1, advertisedPriceRequestBatchSize]);
});

test("keeps a successful advertised-price batch independent from a failed sibling", async () => {
  getAdvertisedPrices.mockImplementation((batch) =>
    batch.length > 1
      ? Promise.resolve({ serverError: "advertised price batch failed" })
      : Promise.resolve({
          data: batch.map((request) => {
            if (request.reservation.kind !== "meeting-room") {
              throw new Error("Expected meeting-room request");
            }
            return {
              request,
              advertisedPrice: advertiseMeetingRoom({
                ...request,
                reservation: request.reservation,
              }).advertisedPrice,
            };
          }),
        })
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <BatchHarness />
    </QueryClientProvider>
  );

  await waitFor(
    () => {
      expect(view.getByTestId("advertised-price-0").textContent).toBe("error");
      expect(view.getByTestId("advertised-price-16").textContent).toBe(
        "success"
      );
    },
    { timeout: 5000 }
  );
});

test("keeps fresh page-loaded prices through the initial mount", async () => {
  const preloaded = requests.map((request) => advertiseMeetingRoom(request));
  const PreloadedHarness = () =>
    useAdvertisedPrices(requests, preloaded).map((result, index) => (
      <output
        data-testid={`advertised-price-${index}`}
        key={requests[index]?.reservation.details.reservationDate}
      >
        {result.status}
      </output>
    ));
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <PreloadedHarness />
    </QueryClientProvider>
  );

  // The batch flush is scheduled on a timer, so let it run.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(view.getByTestId("advertised-price-0").textContent).toBe("success");
  expect(getAdvertisedPrices).not.toHaveBeenCalled();
});
