import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import * as bookingBackend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import {
  entryPackConfirmationDeliveryReports,
  unlimitedConfirmationDeliveryReports,
} from "@deskohub/workspace-backend/features/passes/backend/pass-confirmation-delivery";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { Effect } from "effect";
import { orders, paymentAttempts } from "@/db/schema";
import {
  deliveryReportEmailId,
  deliveryReportEventId,
} from "@/shared/backend/email/delivery-reports";
import { insertContractWithdrawal } from "@/shared/testing/contract-withdrawal-row.test-utils";
import { settlePreviewPayment } from "./preview-booking.postgres.test-utils";
import {
  type InstalledCustomers,
  withInstalledCustomers,
} from "./preview-customer-pair.test-utils";
import {
  offerFor,
  type PassKind,
  websitePassCheckout,
} from "./preview-pass-checkout.test-utils";

const journeys = [
  ["web", "available"],
  ["native", "withheld"],
  ["pwa", "recorded"],
] as const;
type Surface = (typeof journeys)[number][0];
type Withdrawal = (typeof journeys)[number][1];

const deliverPassConfirmation = Effect.fnUntraced(function* (
  database: InstalledCustomers["firstSuite"]["database"],
  contract: { kind: "entry-pack" | "unlimited-pass"; orderId: OrderId }
) {
  const [paidOrder] = yield* database.db
    .select({ id: orders.id, attempt: orders.activePaymentAttemptId })
    .from(orders);
  if (!paidOrder?.attempt || paidOrder.id !== contract.orderId)
    throw new Error("Missing paid pass");
  const handler =
    contract.kind === "entry-pack"
      ? entryPackConfirmationDeliveryReports
      : unlimitedConfirmationDeliveryReports;
  // The consumer withdrawal period starts when the buyer gets the confirmation.
  const delivered = yield* handler
    .receive({
      eventId: deliveryReportEventId(crypto.randomUUID()),
      emailId: deliveryReportEmailId(
        EmailDeliveryIdSchema.make(crypto.randomUUID())
      ),
      event: "email.delivered",
      occurredAt: Temporal.Instant.fromEpochMilliseconds(Date.now()),
      deploymentEnvironment: "preview",
      tags: new Map([
        ["category", handler.category],
        ["orderId", contract.orderId],
        ["paymentAttemptId", paidOrder.attempt],
        ["deploymentEnvironment", "preview"],
      ]),
    })
    .pipe(Effect.provide(database.layer));
  expect(delivered.status).toBe("processed");
});

const exercisePassCheckout = async (
  surface: Surface,
  kind: PassKind,
  withdrawal: Withdrawal,
  {
    one,
    two,
    firstCustomer,
    firstBookingContact,
    secondCustomer,
    firstBystander,
    firstSuite,
    secondSuite,
    run,
    withFrontend,
    websiteInvalidations,
  }: InstalledCustomers
) => {
  const orderId = orderIdSchema.make(crypto.randomUUID());
  const locale = "en-US";
  const product = offerFor(kind);
  const begin = { orderId, locale, product } as const;
  const platform = surface === "web" ? "native" : surface;
  const db = firstSuite.database.db;
  const attempts = () =>
    db
      .select({
        id: paymentAttempts.orderId,
        provider: paymentAttempts.provider,
        state: paymentAttempts.state,
      })
      .from(paymentAttempts);
  await withFrontend(one, ({ routes, origin }) =>
    Effect.gen(function* () {
      const owner = firstCustomer.app(routes.app, origin);
      const foreign = secondCustomer.app(routes.app, origin);
      const bystander = firstBystander.app(routes.app, origin);
      expect(
        yield* foreign.beginPass(platform, begin).pipe(Effect.flip)
      ).toMatchObject({ _tag: "CustomerSessionRequired" });
      expect(yield* db.select({ id: orders.id }).from(orders)).toEqual([]);
      const web = firstCustomer.web(routes);
      if (product.kind === "unlimited") {
        const { runCheckoutAction } = yield* Effect.promise(
          () => import("./preview-checkout-page.test-utils")
        );
        const { getUnlimitedCheckoutAvailability } = yield* Effect.promise(
          () => import("@/features/passes/entry-pack-checkout-actions")
        );
        const availability = yield* runCheckoutAction(
          web,
          locale,
          () =>
            getUnlimitedCheckoutAvailability({
              locale,
              startsOn: product.selection.startDate,
            }),
          "/passes/unlimited"
        );
        expect(availability.data).toMatchObject({ status: "ready" });
      }
      const checkout = yield* websitePassCheckout(
        web,
        { locale, orderId, buyerEmail: firstBookingContact.email },
        product
      );
      const quote =
        surface === "web"
          ? yield* checkout.begin
          : yield* owner.beginPass(platform, begin);
      if (!("status" in quote))
        expect(quote).toMatchObject({ orderId, product });

      const { checkInstalledStatusPage, loadInstalledPage } =
        yield* Effect.promise(
          () => import("./preview-checkout-page.test-utils")
        );
      const passPages = yield* Effect.promise(
        () => import("@/features/passes/backend/pass-page-transport.server")
      );
      const orderLocale = passPages.readPassOrderLocale(orderId, kind);
      expect(yield* Effect.promise(() => web.request(orderLocale, "GET"))).toBe(
        locale
      );
      for (const other of [
        firstBystander.web(routes),
        secondCustomer.web(routes),
        routes.web(""),
      ]) {
        expect(
          yield* Effect.promise(() => other.request(orderLocale, "GET"))
        ).toBeUndefined();
      }
      if (product.kind === "entry-pack") {
        const read = passPages.readEntryPackPage({
          order: { orderId, step: "details" },
          handoffToken: undefined,
        });
        expect(
          yield* Effect.promise(() => web.request(read, "GET"))
        ).toMatchObject({
          buyer: { kind: "linked" },
          draft: { kind: "draft", locale, product },
        });
        expect(
          yield* Effect.promise(() =>
            firstBystander.web(routes).request(read, "GET")
          )
        ).toMatchObject({
          draft: { kind: "missing" },
        });
      } else {
        const read = passPages.readUnlimitedContinuation(orderId, "draft");
        expect(
          yield* Effect.promise(() => web.request(read, "GET"))
        ).toMatchObject({
          kind: "details",
          locale,
          selection: product.selection,
        });
        expect(
          yield* Effect.promise(() =>
            firstBystander.web(routes).request(read, "GET")
          )
        ).toBeUndefined();
      }
      // Continue each client’s order through the real payment page on its website.
      const searchParams = Promise.resolve({ order: orderId, step: "pay" });
      const price = {
        total: quote.price.total,
        fingerprint: quote.price.fingerprint,
      };
      if (product.kind === "entry-pack") {
        const { default: EntryPack } = yield* Effect.promise(
          () =>
            import(
              "@/app/[locale]/(site)/(minimal-header)/passes/entry-pack/page"
            )
        );
        const payment = yield* loadInstalledPage(web, locale, async () => {
          const content = (await EntryPack({ searchParams })).props.children;
          const checkout = await content.type(content.props);
          return checkout.props.initialPayment;
        });
        expect(payment).toMatchObject({
          orderId,
          state: { status: "ready", product, price },
        });
      } else {
        const { default: Unlimited } = yield* Effect.promise(
          () =>
            import(
              "@/app/[locale]/(site)/(minimal-header)/passes/unlimited/page"
            )
        );
        const payment = yield* loadInstalledPage(
          web,
          locale,
          async () => {
            const content = (await Unlimited({ searchParams })).props.children;
            const checkout = await content.type(content.props);
            return checkout.props.children.props.initialPayment;
          },
          { concurrentReads: 2 }
        );
        expect(payment).toMatchObject({
          orderId,
          selection: product.selection,
          state: { price },
        });
      }
      // Interleave the same order identifier on a sibling with no release choices.
      yield* Effect.promise(() =>
        withFrontend(two, ({ routes, origin }) =>
          Effect.gen(function* () {
            const sibling = secondCustomer.app(routes.app, origin);
            yield* checkInstalledStatusPage(
              secondCustomer.web(routes),
              locale,
              orderId,
              "missing"
            );
            expect(
              yield* sibling.beginPass(platform, begin).pipe(Effect.flip)
            ).toMatchObject({ _tag: "CustomerPassesUnavailable" });
            expect(
              yield* secondSuite.database.db
                .select({ id: orders.id })
                .from(orders)
            ).toEqual([]);
          })
        )
      );
      expect(
        yield* bystander.passStatus(platform, orderId).pipe(Effect.flip)
      ).toMatchObject({ _tag: "CustomerPassNotFound" });
      const payWeb = (accepted: boolean, earlyStart = accepted) =>
        checkout.pay(web, quote.price.fingerprint, accepted, earlyStart);
      const submitApp = (accepted: boolean, earlyStart = accepted) => {
        if ("status" in quote) throw new Error("Missing app quote");
        return owner.submitPass(platform, orderId, {
          productKind: product.kind,
          accepted,
          ...(quote.disclosure.earlyStartRequest !== undefined && {
            unlimitedEarlyStartAccepted: earlyStart,
          }),
          acceptedDocuments: accepted
            ? quote.disclosure.documents.map(({ key, hash }) => ({ key, hash }))
            : [],
          displayedPriceFingerprint: quote.price.fingerprint,
          billing: { purpose: "personal", invoice: "none" },
          returnTarget: platform === "native" ? "native-app" : "web-app",
        });
      };
      if (surface === "web") {
        expect(yield* payWeb(false)).toMatchObject({
          status: "purchase_error",
          reason: "consent-required",
        });
      } else {
        expect(yield* submitApp(false).pipe(Effect.flip)).toMatchObject({
          _tag: "CustomerPassPurchaseRefused",
          reason: "consent-required",
        });
      }
      expect(yield* attempts()).toEqual([]);
      if (kind === "unlimited") {
        const noEarlyStart =
          surface === "web"
            ? yield* payWeb(true, false)
            : yield* submitApp(true, false);
        expect(noEarlyStart).toMatchObject({
          status: "terms_changed",
          disclosure:
            surface === "web"
              ? { earlyStartRequired: true }
              : { earlyStartRequest: expect.any(String) },
        });
        expect(yield* attempts()).toEqual([]);
      }
      const payment =
        surface === "web" ? yield* payWeb(true) : yield* submitApp(true);
      if (payment.status !== "hosted")
        throw new Error(
          `Expected a hosted pass payment, received ${payment.status}`
        );
      const path = `passes/purchases/${orderId}?after=payment`;
      const expectedDestination = {
        web: `${origin}/${locale}/reservation/status/${orderId}`,
        native: `deskohub://${path}`,
        pwa: `${origin}/app/${path}`,
      }[surface];
      expect(payment.statusUrl).toBe(
        surface === "web"
          ? `/${locale}/reservation/status/${orderId}`
          : expectedDestination
      );
      const { replay } = yield* settlePreviewPayment({
        booking: { deploymentOrigin: origin, locale, routes },
        orderId,
        redirectUrl: payment.redirectUrl,
        expectedDestination,
        ...(surface !== "web" && {
          passReturnTarget:
            platform === "native"
              ? ("native-app" as const)
              : ("web-app" as const),
        }),
        decision: "approved",
        eventId: `installed-pass-${run}`,
      });
      yield* replay;
      if (kind === "unlimited") {
        expect(websiteInvalidations).toContainEqual({
          tag: workspaceCacheTags.reservationRecords,
          profile: { expire: 0 },
        });
      }
      expect(yield* attempts()).toEqual([
        { id: orderId, provider: "mock", state: "paid" },
      ]);
      expect(yield* db.select({ id: orders.id }).from(orders)).toEqual([
        { id: orderId },
      ]);
      expect(yield* checkout.status).toMatchObject({ status: "paid" });
      const heldStatus = kind === "entry-pack" ? "active" : "upcoming";
      const holdings = yield* Effect.promise(
        () => import("@/features/passes/backend/passes-transport.server")
      );
      const readPacks = holdings.accountEntryPackHoldingsWithTransport(locale);
      const readUnlimited =
        holdings.accountUnlimitedPassHoldingsWithTransport(locale);
      const otherWeb = firstBystander.web(routes);
      const { loadCoworkFormPasses } = yield* Effect.promise(
        () => import("@/features/cowork/backend/cowork-passes-transport.server")
      );
      const readForm = () =>
        loadCoworkFormPasses({ locale, restored: undefined });
      expect(yield* loadInstalledPage(web, locale, readForm)).toMatchObject({
        bookingPasses: {
          packs:
            kind === "entry-pack"
              ? [{ id: orderId, entriesLeft: 5, tier: "open-space" }]
              : [],
        },
        passPurchaseOffered: kind === "entry-pack",
      });
      for (const other of [
        otherWeb,
        secondCustomer.web(routes),
        routes.web(""),
      ]) {
        expect(yield* loadInstalledPage(other, locale, readForm)).toMatchObject(
          {
            bookingPasses: { packs: [] },
            passPurchaseOffered: true,
          }
        );
      }
      expect(yield* Effect.promise(() => web.listPasses(locale))).toMatchObject(
        {
          passes: [{ pass_id: orderId, kind, status: heldStatus }],
        }
      );
      expect(
        yield* Effect.promise(() => otherWeb.listPasses(locale))
      ).toMatchObject({ passes: [] });
      expect(
        yield* Effect.promise(() => web.request(readPacks, "GET"))
      ).toMatchObject({
        held:
          kind === "entry-pack"
            ? [{ orderId, entriesLeft: 5, status: "active" }]
            : [],
        boughtForOthers: [],
      });
      expect(
        yield* Effect.promise(() => otherWeb.request(readPacks, "GET"))
      ).toEqual({ held: [], boughtForOthers: [] });
      expect(
        yield* Effect.promise(() => web.request(readUnlimited, "GET"))
      ).toMatchObject(
        kind === "unlimited" ? [{ orderId, status: "upcoming" }] : []
      );
      expect(
        yield* Effect.promise(() => otherWeb.request(readUnlimited, "GET"))
      ).toEqual([]);
      for (const client of ["native", "pwa"] as const) {
        expect(yield* owner.passStatus(client, orderId)).toMatchObject({
          orderId,
          productKind: kind,
          status: "paid",
        });
        const { held } = yield* owner.passes(client);
        expect(held).toHaveLength(1);
        expect(held[0]).toMatchObject({
          passId: orderId,
          kind: product.kind,
          status: heldStatus,
        });
        expect(yield* bystander.passes(client)).toMatchObject({ held: [] });
        expect(yield* foreign.passes(client).pipe(Effect.flip)).toMatchObject({
          _tag: "CustomerSessionRequired",
        });
      }
      const contract = {
        kind: kind === "entry-pack" ? "entry-pack" : "unlimited-pass",
        orderId,
      } as const;
      if (withdrawal !== "recorded")
        yield* deliverPassConfirmation(firstSuite.database, contract);
      if (withdrawal === "available") {
        const { checkInstalledWithdrawal } = yield* Effect.promise(
          () => import("./preview-withdrawal.test-utils")
        );
        yield* checkInstalledWithdrawal({
          locale,
          contract,
          accountId: firstCustomer.accountId,
          web,
          bystander: otherWeb,
          paid: quote.price.total,
          admin: { routes, origin, siblingDatabase: secondSuite.database },
          database: firstSuite.database,
        });
      } else {
        if (withdrawal === "withheld") {
          const { checkWithheldWithdrawal } = yield* Effect.promise(
            () => import("./preview-withdrawal.test-utils")
          );
          yield* checkWithheldWithdrawal(
            web,
            locale,
            contract,
            firstSuite.database
          );
        } else {
          yield* checkInstalledStatusPage(web, locale, orderId, "paid");
        }
        yield* insertContractWithdrawal(db, {
          contractId: orderId,
          accountId: firstCustomer.accountId,
          kind: kind === "entry-pack" ? "entry-pack" : "unlimited-pass",
          amount: {
            value: kind === "entry-pack" ? 12_905 : 14_423,
            currency: "CZK",
            exponent: 2,
          },
        });
        yield* checkInstalledStatusPage(
          web,
          locale,
          orderId,
          "withdrawn",
          kind === "entry-pack" ? "CZK\u00a0129.05" : "CZK\u00a0144.23"
        );
      }
      yield* checkInstalledStatusPage(
        firstBystander.web(routes),
        locale,
        orderId,
        "forbidden"
      );
      yield* checkInstalledStatusPage(
        routes.web(""),
        locale,
        orderId,
        "sign-in"
      );
    })
  );
  expect(
    await Effect.runPromise(
      secondSuite.database.db.select({ id: orders.id }).from(orders)
    )
  ).toEqual([]);
};

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Pass checkout on two installed previews",
  () => {
    for (const kind of ["entry-pack", "unlimited"] as const)
      test.each(journeys)(
        `keeps %s ${kind} purchases, payment and access on their preview with withdrawal %s`,
        (surface, withdrawal) =>
          withInstalledCustomers(
            bookingBackend,
            (pair) => exercisePassCheckout(surface, kind, withdrawal, pair),
            {
              website: {
                cowork_passes: true,
                online_withdrawal: withdrawal !== "recorded",
              },
              first: {
                cowork_passes: true,
                online_withdrawal: withdrawal === "available",
              },
            }
          ),
        120_000
      );
  }
);
