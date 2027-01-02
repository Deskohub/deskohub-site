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
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Schema } from "effect";
import {
  UnlimitedAutoRenewalCancellationEmail,
  unlimitedAutoRenewalCancellationEmailSubject,
} from "../../../emails/unlimited-auto-renewal-cancellation";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import { deploymentStageConfig } from "../../../shared/deployment/deployment-stage.config";

const cancellationMetadata = Schema.Struct({
  orderId: orderIdSchema,
  paymentAttemptId: paymentAttemptIdSchema,
});

export const unlimitedAutoRenewalCancellationEmailKind = {
  category: "unlimited_auto_renewal_cancellation",
  metadata: Schema.toStandardSchemaV1(cancellationMetadata),
} satisfies EmailKind<typeof cancellationMetadata.Type>;

export const sendUnlimitedAutoRenewalCancellationEmail = Effect.fn(
  "sendUnlimitedAutoRenewalCancellationEmail"
)(function* (input: {
  readonly orderId: OrderId;
  readonly paymentAttemptId: PaymentAttemptId;
  readonly recipient: EmailRecipient;
  readonly locale: Locale;
  readonly cancelledAt: Temporal.Instant;
  readonly lastPaidDay: PlainDate;
  readonly chargeUnderWay: boolean;
}) {
  const mailer = yield* EmailServiceTag;
  const { defaultFrom } = yield* EmailConfigTag;
  const rendered = yield* renderWorkspaceEmail(
    <UnlimitedAutoRenewalCancellationEmail
      locale={input.locale}
      orderId={input.orderId}
      cancelledAt={input.cancelledAt}
      lastPaidDay={input.lastPaidDay}
      chargeUnderWay={input.chargeUnderWay}
    />
  );

  return yield* mailer.send({
    ...rendered,
    from: defaultFrom,
    to: input.recipient,
    subject: unlimitedAutoRenewalCancellationEmailSubject({
      locale: input.locale,
    }),
    idempotencyKey: `unlimited-auto-renewal-cancellation:${input.orderId}:${input.paymentAttemptId}`,
    ...emailKindTags(unlimitedAutoRenewalCancellationEmailKind, {
      orderId: input.orderId,
      paymentAttemptId: input.paymentAttemptId,
      deploymentEnvironment: yield* deploymentStageConfig.pipe(Effect.orDie),
    }),
    sensitiveContent: true,
  });
});
