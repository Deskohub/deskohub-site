import {
  EmailConfigTag,
  type EmailRecipient,
  EmailServiceTag,
} from "@deskohub/email";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import { reservationStatusPath } from "@deskohub/workspace-domain/features/reservation/routes";
import { emailKindTags } from "@deskohub/workspace-domain/shared/email/email-kind";
import { Effect } from "effect";
import type { passPurchases } from "../../../db/schema";
import {
  EntryPackPurchaseEmail,
  entryPackPurchaseEmailSubject,
} from "../../../emails/entry-pack-purchase";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import { deploymentStageConfig } from "../../../shared/deployment/deployment-stage.config";
import { workspaceCallbackOriginConfig } from "../../../shared/deployment/workspace-url.config";
import type { PassPurchaseAccountingSnapshot } from "../../accounting/accounting-document-snapshot-schema";
import { passConfirmationEmailKinds } from "./pass-confirmation-email-kind";
import { createUnlimitedAccessUrl } from "./unlimited-access-capability";

export const sendEntryPackPurchaseEmail = Effect.fn(
  "sendEntryPackPurchaseEmail"
)(function* (input: {
  readonly purchase: typeof passPurchases.$inferSelect;
  readonly price: Pick<
    PassPurchaseAccountingSnapshot,
    "quote" | "coffeeAmountMinor"
  >;
  readonly paidAt: Temporal.Instant;
  readonly paymentAttemptId: PaymentAttemptId;
  readonly buyer: EmailRecipient;
  readonly holderEmail: string | null;
  readonly gift?: boolean;
  readonly invitationSent?: boolean;
  readonly invoiceRequested: boolean;
  readonly earlyStartRequested: boolean;
}) {
  const { purchase, buyer } = input;
  const { locale, id } = purchase;
  const origin = yield* workspaceCallbackOriginConfig;
  const deploymentEnvironment = yield* deploymentStageConfig.pipe(Effect.orDie);
  const mailer = yield* EmailServiceTag;
  const { defaultFrom } = yield* EmailConfigTag;
  const accessUrl =
    purchase.product === "unlimited" &&
    !input.gift &&
    purchase.holderAccountId === purchase.buyerAccountId
      ? yield* createUnlimitedAccessUrl({
          orderId: id,
          holderAccountId: purchase.holderAccountId,
          locale,
          origin,
        })
      : undefined;
  const rendered = yield* renderWorkspaceEmail(
    <EntryPackPurchaseEmail
      {...purchase}
      orderId={id}
      holderEmail={input.holderEmail}
      gift={input.gift}
      invitationSent={input.invitationSent}
      quote={input.price.quote}
      paidAt={input.paidAt}
      statusUrl={
        new URL(`/${locale}${reservationStatusPath}/${id}`, origin).href
      }
      termsUrl={
        new URL(getLegalDocumentPath(locale, "terms-and-conditions"), origin)
          .href
      }
      invoiceRequested={input.invoiceRequested}
      earlyStartRequested={input.earlyStartRequested}
      coffeeAmountMinor={input.price.coffeeAmountMinor}
      accessUrl={accessUrl}
    />
  );

  return yield* mailer.send({
    ...rendered,
    from: defaultFrom,
    to: buyer,
    subject: entryPackPurchaseEmailSubject({
      locale,
      entryCount: purchase.entryCount,
    }),
    idempotencyKey: `entry-pack-purchase:${id}`,
    ...emailKindTags(passConfirmationEmailKinds[purchase.product], {
      orderId: id,
      paymentAttemptId: input.paymentAttemptId,
      deploymentEnvironment,
    }),
    sensitiveContent: true,
  });
});
