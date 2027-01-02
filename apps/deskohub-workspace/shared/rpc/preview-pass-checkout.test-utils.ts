import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect } from "effect";
import type { SignedInPreviewCustomer } from "./preview-booking-host.test-utils";

type SignedInBrowser = ReturnType<SignedInPreviewCustomer["web"]>;
export type PassKind = "entry-pack" | "unlimited";
export const previewEntryPack = {
  kind: "entry-pack",
  tier: "open-space",
  size: 5,
} as const;
export const offerFor = (kind: PassKind) => {
  if (kind === "entry-pack") return previewEntryPack;
  return {
    kind,
    selection: {
      startDate: plainDateStringSchema.make(
        getCurrentWorkspaceDate(Temporal.Now.instant())
          .add({ days: 3 })
          .toString()
      ),
      tier: "open-space",
      coffee: false,
    },
  } as const;
};

// Load Next's transport after the website has installed its request and cache adapters.
export const websitePassCheckout = Effect.fnUntraced(function* (
  web: SignedInBrowser,
  buyer: {
    readonly locale: SupportedLocale;
    readonly orderId: OrderId;
    readonly buyerEmail: string;
  },
  product: ReturnType<typeof offerFor>
) {
  const { orderId, locale } = buyer;
  const passCheckout = yield* Effect.promise(
    () => import("@/features/passes/backend/pass-checkout-transport.server")
  );
  const { readShownPaymentDocuments } = yield* Effect.promise(
    () => import("@/features/legal/published-payment-documents.server")
  );
  const { passesBackend } = yield* Effect.promise(
    () => import("./workspace-backend-preview.server")
  );
  const begin = Effect.promise(async () => {
    const quote =
      product.kind === "entry-pack"
        ? await web.request(
            passCheckout.beginEntryPackCheckoutWithTransport({
              ...buyer,
              product,
            }),
            "POST"
          )
        : await web.request(
            passCheckout.beginUnlimitedCheckoutWithTransport({
              ...buyer,
              selection: product.selection,
            }),
            "POST"
          );
    if (quote.status !== "ready")
      throw new Error(`Expected web pass checkout: ${quote.status}`);
    return quote;
  });
  const pay = (
    browser: SignedInBrowser,
    displayedPriceFingerprint: string,
    accepted: boolean,
    earlyStart = accepted
  ) =>
    Effect.promise(() =>
      browser.request(
        Effect.gen(function* () {
          const acceptedDocuments = accepted
            ? yield* readShownPaymentDocuments(locale)
            : [];
          return yield* passCheckout.payPassCheckoutWithTransport({
            locale,
            orderId,
            productKind: product.kind,
            accepted,
            acceptedDocuments,
            ...(product.kind === "unlimited" && {
              unlimitedEarlyStartAccepted: earlyStart,
            }),
            displayedPriceFingerprint,
            billing: { purpose: "personal", invoice: "none" },
          });
        }),
        "POST"
      )
    );
  const status = Effect.promise(() =>
    web.request(
      Effect.gen(function* () {
        const { preview } = yield* passesBackend;
        return yield* passCheckout.loadPassPurchaseStatusRemotely(
          orderId,
          "buyer",
          locale,
          preview
        );
      }),
      "GET"
    )
  );
  return { begin, pay, status };
});
