import { describe, expect, test } from "bun:test";
import * as booking from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import type { AdvertisedPriceRequest } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { Effect } from "effect";
import {
  previewBookingFutureDate,
  submitPreviewWebOffer,
} from "./preview-booking.postgres.test-utils";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";
import type { PreviewRoutes } from "./preview-routes.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Reservation forms on installed previews",
  () => {
    test.each(["page", "action"] as const)(
      "the %s offer is valid only on the API handling that website’s checkout",
      async (source) => {
        await withInstalledCustomers(
          booking,
          async ({
            one,
            two,
            withFrontend,
            firstBookingContact,
            firstCustomer,
            secondCustomer,
            checkIsolation,
          }) => {
            const { loadInstalledPage, runCheckoutAction } = await import(
              "./preview-checkout-page.test-utils"
            );
            const { preloadPageAdvertisedPrices } = await import(
              "@/features/reservation/backend/advertised-prices.server"
            );
            const { loadReservationCheckoutAccount } = await import(
              "@/features/reservation/backend/reservation-existing-customer.server"
            );
            const { getAdvertisedPrices } = await import(
              "@/features/reservation/actions/get-advertised-price"
            );
            const date = previewBookingFutureDate();
            const locale = "en-US";
            const offer = {
              locale,
              reservation: {
                kind: "cowork",
                details: {
                  kind: "cowork",
                  entryTier: "open-space",
                  coffee: false,
                  date,
                },
              },
            } as const satisfies AdvertisedPriceRequest;
            const priceFor = (routes: PreviewRoutes) =>
              Effect.gen(function* () {
                const guest = routes.web("");
                const page = yield* Effect.promise(() =>
                  guest.request(
                    preloadPageAdvertisedPrices([offer, offer]),
                    "GET",
                    1
                  )
                );
                expect(page.length).toBe(1);
                const reply = yield* runCheckoutAction(
                  guest,
                  locale,
                  () => getAdvertisedPrices([offer]),
                  "/reservation/cowork",
                  1
                );
                expect(reply.data?.length).toBe(1);
                const first = page[0]?.advertisedPrice;
                const second = reply.data?.[0]?.advertisedPrice;
                if (first?.kind !== "cowork" || second?.kind !== "cowork")
                  throw new Error("Missing cowork offer");
                expect(first.quote).toEqual(second.quote);
                expect(first.summary).toEqual(second.summary);
                expect(page[0]?.request).toEqual(offer);
                expect(reply.data?.[0]?.request).toEqual(offer);
                return (source === "page" ? first : second)
                  .advertisedPriceToken;
              });
            await withFrontend(one, ({ routes, session }) =>
              Effect.gen(function* () {
                const account = (customer: typeof firstCustomer) =>
                  loadInstalledPage(customer.web(routes), locale, () =>
                    loadReservationCheckoutAccount("cowork")
                  );
                const ownAccount = yield* account(firstCustomer);
                if (ownAccount.status !== "linked")
                  throw new Error(
                    `The account on its own form was ${ownAccount.status}`
                  );
                const { contact } = ownAccount.customer;
                expect(contact.name === firstBookingContact.name).toBe(true);
                expect(contact.email === firstBookingContact.email).toBe(true);
                expect(contact.phone === firstBookingContact.phone).toBe(true);
                expect((yield* account(secondCustomer)).status).toBe(
                  "signed-out"
                );
                const advertised = yield* priceFor(routes);
                const foreign = yield* Effect.promise(() =>
                  withFrontend(two, ({ routes: sibling }) => priceFor(sibling))
                );
                const submit = (advertisedPriceToken: string) =>
                  submitPreviewWebOffer(
                    {
                      locale,
                      contact: { ...contact, phone: contact.phone ?? "" },
                      advertisedPriceToken,
                      withCustomerClient: (use) =>
                        firstCustomer.withClient(session, locale, use),
                    },
                    offer.reservation.details
                  );
                const refused = yield* submit(foreign);
                expect(refused.result.status).toBe("rejected");
                expect(refused.result.reason).toBe("unavailable");
                expect(one.tasks.submitted).toHaveLength(0);
                const accepted = yield* submit(advertised);
                expect(accepted.result.status).toBe("ready");
                expect(one.tasks.submitted).toHaveLength(1);
                expect(one.tasks.duplicates).toHaveLength(0);
              })
            );
            expect(two.tasks.submitted).toHaveLength(0);
            checkIsolation();
          }
        );
      },
      120_000
    );
  }
);
