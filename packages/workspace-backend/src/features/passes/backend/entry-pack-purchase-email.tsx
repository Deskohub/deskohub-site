import {
  EmailConfigTag,
  type EmailRecipient,
  EmailServiceTag,
} from "@deskohub/email";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import { reservationStatusPath } from "@deskohub/workspace-domain/features/reservation/routes";
import { emailKindTags } from "@deskohub/workspace-domain/shared/email/email-kind";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Data, Effect } from "effect";
import type { passPurchases } from "../../../db/schema";
import {
  EntryPackPurchaseEmail,
  entryPackPurchaseEmailSubject,
} from "../../../emails/entry-pack-purchase";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import { deploymentStageConfig } from "../../../shared/deployment/deployment-stage.config";
import { workspaceCallbackOriginConfig } from "../../../shared/deployment/workspace-url.config";
import type { PassPurchaseAccountingSnapshot } from "../../accounting/accounting-document-snapshot-schema";
import { acceptedUnlimitedTerms } from "./accepted-unlimited-terms";
import { passConfirmationEmailKinds } from "./pass-confirmation-email-kind";
import { createUnlimitedAccessUrl } from "./unlimited-access-capability";

class AcceptedRenewalTermsMissing extends Data.TaggedError(
  "AcceptedRenewalTermsMissing"
) {}

export const sendEntryPackPurchaseEmail = Effect.fn(
  "sendEntryPackPurchaseEmail"
)(function* (input: {
  readonly purchase: typeof passPurchases.$inferSelect;
  readonly price: Pick<
    PassPurchaseAccountingSnapshot,
    "quote" | "coffeeAmountMinor"
  >;
  readonly renewal?: Money & {
    readonly acceptedAt: Temporal.Instant;
    readonly nextRenewalOn: PlainDate;
    readonly termsHash: string;
  };
  readonly paidAt: Temporal.Instant;
  readonly paymentAttemptId: PaymentAttemptId;
  readonly buyer: EmailRecipient;
  readonly holderEmail: string | null;
  /** The desk an assigned-desk pass starts at; absent when unknown. */
  readonly deskLabel?: string | undefined;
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
  const terms =
    input.renewal && acceptedUnlimitedTerms(input.renewal.termsHash);
  if (input.renewal && !terms) return yield* new AcceptedRenewalTermsMissing();
  const rendered = yield* renderWorkspaceEmail(
    <EntryPackPurchaseEmail
      {...purchase}
      orderId={id}
      renewal={
        input.renewal && {
          ...input.renewal,
          manageUrl: new URL(`/${locale}/account/passes`, origin).href,
        }
      }
      holderEmail={input.holderEmail}
      deskLabel={input.deskLabel}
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
    ...(terms && {
      attachments: [
        {
          filename: "unlimited-terms.txt",
          contentType: "text/plain",
          content: Buffer.from(
            [
              terms.title,
              terms.updatedAt,
              terms.lead,
              "translationNotice" in terms ? terms.translationNotice : "",
              ...terms.sections.flatMap((section) => [
                section.heading,
                ...section.body,
              ]),
            ]
              .filter(Boolean)
              .join("\n\n"),
            "utf8"
          ),
        },
      ],
    }),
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
