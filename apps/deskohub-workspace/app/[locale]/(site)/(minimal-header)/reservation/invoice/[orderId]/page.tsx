import { Effect } from "effect";
import { cookies, headers } from "next/headers";
import { connection } from "next/server";
import { Suspense } from "react";
import {
  type PostOrderInvoiceState,
  ReservationInvoiceService,
} from "@/features/accounting/backend/reservation-invoice.service";
import { PostOrderInvoicePage } from "@/features/accounting/components/post-order-invoice-page";
import { CheckoutFlowPageSkeleton } from "@/features/checkout/components/checkout-flow-page-skeleton";
import { type Locale, m } from "@/features/i18n";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import { readReservationAccessCookie } from "@/features/reservation/backend/reservation-access-cookie";
import { privateOrderPage } from "@/features/reservation/private-order-page.server";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { protectedReservationReadsBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

export const maxDuration = 30;
export const instant = true;

type PageProps = {
  params: Promise<{ locale: string; orderId: string }>;
};

const { generateMetadata, readOrderId } = privateOrderPage({
  title: m.postOrderInvoiceMetadataTitle,
  description: m.postOrderInvoiceMetadataDescription,
});

export { generateMetadata };

export default async function LocalizedPostOrderInvoicePage(props: PageProps) {
  return runWithRequestLocale((locale) => (
    <Suspense
      fallback={
        <CheckoutFlowPageSkeleton
          label={m.postOrderInvoiceMetadataTitle({}, { locale })}
          locale={locale}
        />
      }
    >
      <PostOrderInvoiceContent {...props} locale={locale} />
    </Suspense>
  ));
}

async function PostOrderInvoiceContent({
  locale,
  params,
}: PageProps & { readonly locale: Locale }) {
  await connection();
  const orderId = await readOrderId(params);
  const initialState = await Effect.gen(function* () {
    const { transport, preview } = yield* protectedReservationReadsBackend;
    if (transport === "local") {
      const store = yield* Effect.promise(cookies);
      const accessCookie = readReservationAccessCookie(store, orderId);
      return yield* Effect.flatMap(ReservationInvoiceService, (service) =>
        service.getPostOrderState({ orderId, locale, accessCookie })
      ).pipe(
        Effect.provide(ReservationInvoiceService.Live),
        Effect.tapError(() =>
          Effect.logWarning("Post-order invoice state could not be loaded")
        ),
        Effect.orElseSucceed((): PostOrderInvoiceState => "unavailable")
      );
    }
    const requestHeaders = yield* Effect.promise(headers);
    return yield* withWorkspaceRpcClient(
      RequestCaller.protectedReservation(requestHeaders, locale),
      preview,
      (client) => client.reservationInvoiceState({ orderId }),
      "protected-reservation"
    );
  }).pipe(runWorkspaceEffect("accounting.post-order-invoice.load"));

  return (
    <PostOrderInvoicePage
      initialState={initialState}
      locale={locale}
      orderId={orderId}
    />
  );
}
