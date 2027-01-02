import {
  EmailConfigTag,
  type EmailRecipient,
  EmailServiceTag,
} from "@deskohub/email";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import {
  type EmailKind,
  emailKindTags,
} from "@deskohub/workspace-domain/shared/email/email-kind";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import {
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Schema } from "effect";
import {
  UnlimitedRenewalFailureEmail,
  type UnlimitedRenewalFailureOutcome,
  unlimitedRenewalFailureEmailSubject,
} from "../../../emails/unlimited-renewal-failure";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import { deploymentStageConfig } from "../../../shared/deployment/deployment-stage.config";

const failureMetadata = Schema.Struct({
  orderId: orderIdSchema,
  renewalOn: plainDateStringSchema,
});

export const unlimitedRenewalFailureEmailKind = {
  category: "unlimited_renewal_payment_failure",
  metadata: Schema.toStandardSchemaV1(failureMetadata),
} satisfies EmailKind<typeof failureMetadata.Type>;

export const unlimitedRenewalFailureEmailIdempotencyKey = (
  agreementId: string,
  renewalOn: PlainDate,
  outcome: UnlimitedRenewalFailureOutcome
) => `unlimited-renewal-failure:${agreementId}:${renewalOn}:${outcome}`;

export const sendUnlimitedRenewalFailureEmail = Effect.fn(
  "sendUnlimitedRenewalFailureEmail"
)(function* (input: {
  readonly orderId: OrderId;
  readonly agreementId: string;
  readonly outcome: UnlimitedRenewalFailureOutcome;
  readonly renewalOn: PlainDate;
  readonly amount: Money;
  readonly recipient: EmailRecipient;
  readonly locale: Locale;
  readonly checkoutUrl: string;
}) {
  const mailer = yield* EmailServiceTag;
  const { defaultFrom } = yield* EmailConfigTag;
  const rendered = yield* renderWorkspaceEmail(
    <UnlimitedRenewalFailureEmail
      locale={input.locale}
      outcome={input.outcome}
      orderId={input.orderId}
      renewalOn={input.renewalOn}
      amount={input.amount}
      checkoutUrl={input.checkoutUrl}
    />
  );

  return yield* mailer.send({
    ...rendered,
    from: defaultFrom,
    to: input.recipient,
    subject: unlimitedRenewalFailureEmailSubject(input),
    idempotencyKey: unlimitedRenewalFailureEmailIdempotencyKey(
      input.agreementId,
      input.renewalOn,
      input.outcome
    ),
    ...emailKindTags(unlimitedRenewalFailureEmailKind, {
      orderId: input.orderId,
      renewalOn: input.renewalOn,
      deploymentEnvironment: yield* deploymentStageConfig.pipe(Effect.orDie),
    }),
    sensitiveContent: true,
  });
});
