import { Effect, Schema } from "effect";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { cache } from "react";
import { getAccountSignInPath } from "@/features/account/routes";
import { getDiscountCodeEntryEnabled } from "@/features/discounts/discount-code-entry.server";
import { type Locale, m } from "@/features/i18n";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import { type OrderId, orderIdSchema } from "@/features/order";
import { isCoworkPassesPageOpenAfterConnection } from "@/features/passes/backend/cowork-passes-release-gate.server";
import {
  readEntryPackPage,
  readPassOrderLocale,
} from "@/features/passes/backend/pass-page-transport.server";
import { EntryPackCheckout } from "@/features/passes/components/entry-pack-checkout";
import { PassCheckoutBoundary } from "@/features/passes/components/pass-checkout-fallback";
import {
  getEntryPackDetailsPath,
  getEntryPackPayPath,
  passCheckoutHandoffTokenSchema,
  readEntryPackSelection,
} from "@/features/passes/entry-pack-checkout";
import {
  entryPackOffers,
  getEntryPackLastUsableDate,
  getEntryPackValidity,
} from "@/features/passes/pass-offer";
import { getPassCheckoutHandoffPath } from "@/features/passes/routes";
import { reservationStatusPath } from "@/features/reservation/routes";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { currentInstant } from "@/shared/utils/temporal";

export const instant = false;

type Query = {
  readonly tier?: string | string[];
  readonly size?: string | string[];
  readonly step?: string | string[];
  readonly order?: string | string[];
  readonly codeOrder?: string | string[];
  readonly handoff?: string | string[];
};

const readOrderLocale = cache(async (orderId: OrderId) => {
  await connection();
  return readPassOrderLocale(orderId, "entry-pack").pipe(
    runWorkspaceEffectOrElse("passes.entry-pack-order-locale", {
      failureCode: "entry_pack_page_unavailable",
      orElse: () => undefined,
    })
  );
});

const requireEntryPackPageOpen = async (searchParams: Promise<Query>) => {
  if (await isCoworkPassesPageOpenAfterConnection()) return;
  const { order } = await searchParams;
  if (Schema.is(orderIdSchema)(order)) {
    const issuedLocale = await readOrderLocale(order);
    if (issuedLocale)
      redirect(`/${issuedLocale}${reservationStatusPath}/${order}`);
  }
  notFound();
};

export async function generateMetadata({
  searchParams,
}: {
  readonly searchParams: Promise<Query>;
}): Promise<Metadata> {
  return runWithRequestLocale(async (locale) => {
    await requireEntryPackPageOpen(searchParams);
    return {
      title: m.entryPackCheckoutTitle({}, { locale }),
      robots: { index: false, follow: false },
    };
  });
}

export default async function EntryPackPage({
  searchParams,
}: {
  readonly searchParams: Promise<Query>;
}) {
  return runWithRequestLocale(async (locale) => {
    await requireEntryPackPageOpen(searchParams);
    return (
      <PassCheckoutBoundary
        kind="entry-pack"
        locale={locale}
        searchParams={searchParams}
      >
        <EntryPackPageContent locale={locale} searchParams={searchParams} />
      </PassCheckoutBoundary>
    );
  });
}

async function EntryPackPageContent({
  locale,
  searchParams,
}: {
  readonly locale: Locale;
  readonly searchParams: Promise<Query>;
}) {
  await connection();
  const query = await searchParams;
  const handoffToken = Schema.is(passCheckoutHandoffTokenSchema)(query.handoff)
    ? query.handoff
    : undefined;
  if (
    query.handoff !== undefined &&
    (!handoffToken || query.order !== undefined || query.step !== "details")
  ) {
    notFound();
  }
  const orderId = Schema.is(orderIdSchema)(query.order)
    ? query.order
    : undefined;
  if (query.order !== undefined && !orderId) notFound();
  const isPaymentStep = orderId !== undefined && query.step === "pay";
  const { buyer, validity, draft, handoff, discountCodeEntryEnabled } =
    await runWorkspaceEffectOrElse("passes.entry-pack-page", {
      failureCode: "entry_pack_page_unavailable",
      orElse: () => ({
        buyer: { kind: "unavailable" } as const,
        validity: {},
        draft: undefined,
        handoff: undefined,
        discountCodeEntryEnabled: false,
      }),
    })(
      Effect.gen(function* () {
        const now = yield* currentInstant;
        const { buyer, handoff, draft } = yield* readEntryPackPage({
          order: orderId && {
            orderId,
            step: isPaymentStep ? "pay" : "details",
          },
          handoffToken,
        });
        const validity = Object.fromEntries(
          entryPackOffers
            .filter(({ product }) => product.tier === "open-space")
            .map(({ product }) => [
              product.size,
              getEntryPackLastUsableDate(
                getEntryPackValidity(now, product.size).validUntil
              ).toString(),
            ])
        );
        const discountCodeEntryEnabled =
          yield* getDiscountCodeEntryEnabled.pipe(
            Effect.orElseSucceed(() => false)
          );
        return { buyer, validity, draft, handoff, discountCodeEntryEnabled };
      })
    );
  if (handoffToken !== undefined) {
    if (buyer.kind === "signed-out") {
      redirect(
        getAccountSignInPath(
          locale,
          getPassCheckoutHandoffPath(locale, "entry-pack", handoffToken)
        )
      );
    }
    if (handoff?.product.kind !== "entry-pack") notFound();
    if (handoff.statusPath) redirect(handoff.statusPath);
  }
  if (draft?.kind === "missing") notFound();
  if (isPaymentStep) {
    if (buyer.kind === "signed-out") {
      redirect(
        getAccountSignInPath(locale, getEntryPackPayPath(locale, orderId))
      );
    }
    if (draft?.kind !== "retry" && draft?.kind !== "ready") {
      redirect(
        `/${(draft?.kind === "status" && "locale" in draft && draft.locale) || locale}${reservationStatusPath}/${orderId}`
      );
    }
    if (draft.kind === "ready" && buyer.kind === "profile-required") {
      redirect(getEntryPackDetailsPath(draft.locale, draft.product, orderId));
    }
    if (draft.locale !== locale)
      redirect(getEntryPackPayPath(draft.locale, orderId));
  }
  if (orderId && draft?.kind === "draft" && draft.locale !== locale) {
    redirect(getEntryPackDetailsPath(draft.locale, draft.product, orderId));
  }
  if (orderId && draft?.kind === "status") {
    redirect(`/${locale}${reservationStatusPath}/${orderId}`);
  }
  const details =
    draft?.kind === "draft" || draft?.kind === "ready" ? draft : undefined;
  const storedProduct =
    details?.product ?? (draft?.kind === "retry" ? draft.product : undefined);
  const product =
    handoff?.product.kind === "entry-pack"
      ? handoff.product
      : (storedProduct ?? readEntryPackSelection(query));
  const continuation =
    orderId && (details || buyer.kind === "signed-out")
      ? {
          orderId,
          holderEmail: details?.holderEmail,
          validUntil:
            details &&
            getEntryPackLastUsableDate(details.validUntil).toString(),
        }
      : undefined;
  const handoffContinuation =
    handoff && handoffToken
      ? {
          orderId: handoff.orderId,
          holderEmail: handoff.holderEmail,
          handoffToken,
        }
      : undefined;

  return (
    <EntryPackCheckout
      locale={locale}
      buyer={buyer}
      initialProduct={product}
      initialStep={query.step === "details" || orderId ? "details" : "choose"}
      continuation={handoffContinuation ?? continuation}
      initialDiscountCodeOrderId={
        Schema.is(orderIdSchema)(query.codeOrder) ? query.codeOrder : undefined
      }
      validity={validity}
      initialPayment={
        orderId && (draft?.kind === "ready" || draft?.kind === "retry")
          ? {
              orderId,
              state: {
                status: "ready",
                product: draft.product,
                price: draft.price,
                validFrom: draft.validFrom.toString(),
                lastUsableDate: getEntryPackLastUsableDate(
                  draft.validUntil
                ).toString(),
                disclosure: draft.disclosure,
                ...(draft.kind === "retry" && {
                  priorPaymentAttemptId: draft.priorPaymentAttemptId,
                }),
                billing: draft.billing,
                ...(draft.holderEmail && { holderEmail: draft.holderEmail }),
              },
            }
          : undefined
      }
      discountCodeEntryEnabled={discountCodeEntryEnabled}
    />
  );
}
