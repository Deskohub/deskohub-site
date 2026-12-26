import {
  EmailConfigTag,
  type EmailRecipient,
  EmailServiceTag,
} from "@deskohub/email";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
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
  unlimitedRenewalFailureEmailSubject,
} from "../../../emails/unlimited-renewal-failure";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import { deploymentStageConfig } from "../../../shared/deployment/deployment-stage.config";

const failureMetadata = Schema.Struct({
  orderId: orderIdSchema,
  paymentAttemptId: paymentAttemptIdSchema,
  renewalOn: plainDateStringSchema,
});

export const unlimitedRenewalFailureEmailKind = {
  category: "unlimited_renewal_payment_failure",
  metadata: Schema.toStandardSchemaV1(failureMetadata),
} satisfies EmailKind<typeof failureMetadata.Type>;

export const unlimitedRenewalFailureEmailIdempotencyKey = (
  scheduledOrderId: OrderId
) => `unlimited-renewal-payment-failure:${scheduledOrderId}`;

export const sendUnlimitedRenewalFailureEmail = Effect.fn(
  "sendUnlimitedRenewalFailureEmail"
)(function* (input: {
  readonly orderId: OrderId;
  readonly paymentAttemptId: PaymentAttemptId;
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
    subject: unlimitedRenewalFailureEmailSubject({ locale: input.locale }),
    idempotencyKey: unlimitedRenewalFailureEmailIdempotencyKey(input.orderId),
    ...emailKindTags(unlimitedRenewalFailureEmailKind, {
      orderId: input.orderId,
      paymentAttemptId: input.paymentAttemptId,
      renewalOn: input.renewalOn,
      deploymentEnvironment: yield* deploymentStageConfig.pipe(Effect.orDie),
    }),
    sensitiveContent: true,
  });
});
