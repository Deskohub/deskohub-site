import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { reservationBillingSelectionSchema } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type {
  PassCheckoutRequests,
  PassCheckoutResults,
} from "@deskohub/workspace-rpc";
import { Data, type Duration, Effect, Layer, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountContactService } from "@/features/account/backend/customer-account-contact.service";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { checkoutSubmitDeadline } from "@/features/checkout/backend/checkout/checkout-submit-deadline";
import { LatePaymentVerificationService } from "@/features/checkout/backend/payment/late-payment-verification.service";
import { PublishedPaymentDocumentsLive } from "@/features/legal/published-payment-documents.server";
import { type OrderId, orderIdSchema } from "@/features/order";
import { revalidateInvalidatedTagsAfterResponse } from "@/shared/backend/cache-invalidation";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import {
  activeScopedPreviewRequest,
  type WorkspacePreviewBinding,
} from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { readOwnedPassPurchaseOrderLocale } from "./entry-pack-order";
import {
  displayPassPurchasePrice,
  readEntryPackCheckoutDraft,
  readEntryPackCheckoutPayment,
  readEntryPackPaymentDisclosure,
} from "./entry-pack-purchase";
import { readPassCheckoutHandoffForPage } from "./pass-checkout-handoff";
import { passCheckoutDocuments } from "./pass-checkout-terms.server";
import { readPassPurchaseBuyer } from "./pass-purchase-buyer";
import {
  loadUnlimitedCheckoutContinuation,
  readUnlimitedCheckoutRenewal,
  readUnlimitedPassPaymentDisclosure,
} from "./unlimited-pass-purchase";

type PassPageRequest = typeof PassCheckoutRequests.readPage.Type;
type PassPage = typeof PassCheckoutResults.readPage.Type;
type PageOf<Kind extends PassPage["kind"]> = Extract<
  PassPage,
  { readonly kind: Kind }
>;
type Handoff = NonNullable<PageOf<"unlimited">["handoff"]>;
type UnlimitedSelection = Extract<
  Handoff["product"],
  { readonly kind: "unlimited" }
>["selection"];

class PassPageMismatch extends Data.TaggedError("PassPageMismatch")<{
  readonly requested: PassPage["kind"];
  readonly answered: PassPage["kind"];
}> {}

const orderId = (value: string) => orderIdSchema.make(value);
const plainDate = (value: string) => plainDateStringSchema.make(value);

const customerServices = Layer.mergeAll(
  WorkspaceDatabase.Default,
  CurrentCustomerAccount.Live,
  CustomerAccountContactService.Live
);

/** What a payment read runs with, built only when a page shows Pay. */
const paymentServices = Layer.mergeAll(
  AccountingDocumentSnapshots.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        AccountingSnapshotKeyService.Default
      )
    )
  ),
  LatePaymentVerificationService.Live
).pipe(Layer.provide(VercelQueuePublisher));

/**
 * Where a pass purchase page reads its buyer and orders: on the paired API
 * during an installed preview request, and with this deployment's own services
 * otherwise. An installed request that has ended fails; it never reads here.
 * Each side is built only when it is chosen.
 */
const onPassPageHost = <A, E, R, B, F, S>(reads: {
  readonly ordinary: () => Effect.Effect<A, E, R>;
  readonly installed: (
    preview: WorkspacePreviewBinding
  ) => Effect.Effect<B, F, S>;
}) =>
  Effect.gen(function* () {
    const scoped = yield* activeScopedPreviewRequest();
    if (scoped === undefined) return yield* reads.ordinary();
    return yield* reads.installed(scoped.binding);
  });

/** The API knows the buyer by the session cookie alone. */
const readPage = <Kind extends PassPage["kind"]>(
  preview: WorkspacePreviewBinding,
  request: PassPageRequest & { readonly kind: Kind },
  deadline?: Duration.Input
) =>
  Effect.gen(function* () {
    // The API returns order data. The page formats it in the buyer’s language.
    const caller = RequestCaller.customer(
      yield* currentRequestHeaders,
      baseLocale
    );
    const page = yield* withWorkspaceRpcClient(
      caller,
      preview,
      (client) => client.readPassCheckoutPage(request),
      "protected-reservation",
      deadline
    ).pipe(revalidateInvalidatedTagsAfterResponse);
    const isRequested = (answer: PassPage): answer is PageOf<Kind> =>
      answer.kind === request.kind;
    if (!isRequested(page)) {
      return yield* new PassPageMismatch({
        requested: request.kind,
        answered: page.kind,
      });
    }
    return page;
  });

const decodeBilling = Schema.decodeUnknownEffect(
  reservationBillingSelectionSchema
);

const unlimitedSelection = (selection: UnlimitedSelection) => ({
  ...selection,
  startDate: plainDate(selection.startDate),
});

const pageHandoff = ({ product, ...handoff }: Handoff) => ({
  statusPath: handoff.statusPath,
  holderEmail: handoff.holderEmail,
  orderId: orderId(handoff.orderId),
  predecessorOrderIds: handoff.predecessorOrderIds?.map(orderId),
  product:
    product.kind === "unlimited"
      ? { kind: product.kind, selection: unlimitedSelection(product.selection) }
      : product,
});

const entryPackDraft = Effect.fnUntraced(function* (
  draft: NonNullable<PageOf<"entry-pack">["draft"]>
) {
  switch (draft.kind) {
    case "ready":
      return { ...draft, billing: yield* decodeBilling(draft.billing) };
    case "retry":
      return {
        ...draft,
        billing: yield* decodeBilling(draft.billing),
        priorPaymentAttemptId: paymentAttemptIdSchema.make(
          draft.priorPaymentAttemptId
        ),
      };
    default:
      return draft;
  }
});

/** The language the buyer's own order was issued in. */
export const readPassOrderLocale = (
  id: OrderId,
  product: "entry-pack" | "unlimited"
) =>
  onPassPageHost({
    installed: (preview) =>
      readPage(preview, { kind: "order-locale", orderId: id, product }).pipe(
        Effect.map(({ locale }) => locale)
      ),
    ordinary: () =>
      readOwnedPassPurchaseOrderLocale(id, product).pipe(
        Effect.provide(customerServices)
      ),
  });

/** The buyer and their sealed checkout link on this deployment. */
const readOrdinaryBuyer = Effect.fnUntraced(function* (
  product: "entry-pack" | "unlimited",
  handoffToken: string | undefined
) {
  const buyer = yield* readPassPurchaseBuyer();
  const handoff =
    handoffToken && buyer.kind !== "signed-out"
      ? yield* readPassCheckoutHandoffForPage(handoffToken, product).pipe(
          Effect.provide(SealedStateKeys.Default)
        )
      : undefined;
  return { buyer, handoff };
});

interface EntryPackPageInput {
  readonly order:
    | { readonly orderId: OrderId; readonly step: "details" | "pay" }
    | undefined;
  readonly handoffToken: string | undefined;
}

const readOrdinaryEntryPackPage = Effect.fnUntraced(function* ({
  order,
  handoffToken,
}: EntryPackPageInput) {
  const page = yield* readOrdinaryBuyer("entry-pack", handoffToken);
  const { kind } = page.buyer;
  if (!order || (kind !== "linked" && kind !== "profile-required")) {
    return { ...page, draft: undefined };
  }
  const draft = yield* Effect.gen(function* () {
    if (order.step !== "pay") {
      return yield* readEntryPackCheckoutDraft(order.orderId);
    }
    const payment = yield* readEntryPackCheckoutPayment(order.orderId).pipe(
      Effect.provide(paymentServices)
    );
    if (payment.kind === "status") return payment;
    return { ...payment, price: displayPassPurchasePrice(payment.quote) };
  }).pipe(
    Effect.catchTag("EntryPackPurchaseError", () =>
      Effect.succeed({ kind: "missing" as const })
    )
  );
  return { ...page, draft };
}, Effect.provide(customerServices));

const readInstalledEntryPackPage = Effect.fnUntraced(function* (
  preview: WorkspacePreviewBinding,
  { order, handoffToken }: EntryPackPageInput
) {
  const page = yield* readPage(
    preview,
    {
      kind: "entry-pack",
      ...(order && { order }),
      ...(handoffToken !== undefined && { handoffToken }),
    },
    // Paying again first asks the provider about the earlier payment.
    order?.step === "pay" ? checkoutSubmitDeadline : undefined
  );
  return {
    buyer: page.buyer,
    handoff: page.handoff && pageHandoff(page.handoff),
    draft: page.draft && (yield* entryPackDraft(page.draft)),
  };
});

/** The Entry Pack page's buyer, sealed link and order, with what Pay discloses. */
export const readEntryPackPage = Effect.fnUntraced(function* (
  input: EntryPackPageInput
) {
  const { draft, ...page } = yield* onPassPageHost({
    installed: (preview) => readInstalledEntryPackPage(preview, input),
    ordinary: () => readOrdinaryEntryPackPage(input),
  });
  if (draft?.kind !== "ready" && draft?.kind !== "retry") {
    return { ...page, draft };
  }
  const disclosure = yield* readEntryPackPaymentDisclosure(
    draft.locale,
    draft.billing.purpose === "personal"
  ).pipe(Effect.provide(PublishedPaymentDocumentsLive));
  return { ...page, draft: { ...draft, disclosure } };
});

/** The Unlimited page's buyer and sealed link. */
export const readUnlimitedPage = (handoffToken: string | undefined) =>
  onPassPageHost({
    installed: (preview) =>
      readPage(preview, {
        kind: "unlimited",
        ...(handoffToken !== undefined && { handoffToken }),
      }).pipe(
        Effect.map(({ buyer, handoff }) => ({
          buyer,
          handoff: handoff && pageHandoff(handoff),
        }))
      ),
    ordinary: () =>
      readOrdinaryBuyer("unlimited", handoffToken).pipe(
        Effect.provide(customerServices)
      ),
  });

const readInstalledContinuation = Effect.fnUntraced(function* (
  preview: WorkspacePreviewBinding,
  id: OrderId,
  mode: "draft" | "submitted" | "payment"
) {
  const { continuation } = yield* readPage(preview, {
    kind: "unlimited-continuation",
    orderId: id,
    mode,
    ...(yield* passCheckoutDocuments),
  });
  if (!continuation || continuation.kind === "status") return continuation;
  const details = {
    locale: continuation.locale,
    selection: unlimitedSelection(continuation.selection),
    holderEmail: continuation.holderEmail,
    renewsPassId:
      continuation.renewsPassId === null
        ? null
        : orderId(continuation.renewsPassId),
    ...(continuation.autoRenew && { autoRenew: continuation.autoRenew }),
  };
  if (continuation.kind === "details") {
    return { kind: continuation.kind, ...details };
  }
  const {
    billing,
    earlyStartRequired,
    renewal,
    priorPaymentAttemptId,
    ...payment
  } = continuation.payment;
  return {
    kind: continuation.kind,
    ...details,
    payment: {
      ...payment,
      validFrom: plainDate(payment.validFrom),
      billing: yield* decodeBilling(billing),
      ...(priorPaymentAttemptId && {
        priorPaymentAttemptId: paymentAttemptIdSchema.make(
          priorPaymentAttemptId
        ),
      }),
      disclosure: yield* readUnlimitedPassPaymentDisclosure(
        continuation.locale,
        earlyStartRequired,
        renewal && {
          ...renewal,
          nextRenewalOn: plainDate(renewal.nextRenewalOn),
        }
      ).pipe(Effect.provide(PublishedPaymentDocumentsLive)),
    },
  };
});

/** Where an Unlimited checkout continues, with the disclosure a payment shows. */
export const readUnlimitedContinuation = (
  id: OrderId,
  mode: "draft" | "submitted" | "payment"
) =>
  onPassPageHost({
    installed: (preview) => readInstalledContinuation(preview, id, mode),
    ordinary: () =>
      loadUnlimitedCheckoutContinuation(id, mode).pipe(
        Effect.provide(customerServices)
      ),
  });

const readInstalledRenewal = (
  preview: WorkspacePreviewBinding,
  passId: OrderId,
  resumePending: boolean
) =>
  readPage(preview, { kind: "unlimited-renewal", passId, resumePending }).pipe(
    Effect.map(({ renewal }) =>
      renewal?.kind === "open"
        ? {
            kind: renewal.kind,
            selection: unlimitedSelection(renewal.selection),
            pendingOrderId:
              renewal.pendingOrderId !== undefined
                ? orderId(renewal.pendingOrderId)
                : undefined,
          }
        : renewal
    )
  );

/** The renewal a pass offers its holder, or the order already renewing it. */
export const readUnlimitedRenewal = (passId: OrderId, resumePending: boolean) =>
  onPassPageHost({
    installed: (preview) =>
      readInstalledRenewal(preview, passId, resumePending),
    ordinary: () =>
      readUnlimitedCheckoutRenewal(passId, resumePending).pipe(
        Effect.provide(customerServices)
      ),
  });
