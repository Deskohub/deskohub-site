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
  UnlimitedAutoRenewalReminderEmail,
  unlimitedAutoRenewalReminderEmailSubject,
} from "../../../emails/unlimited-auto-renewal-reminder";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import { deploymentStageConfig } from "../../../shared/deployment/deployment-stage.config";

const reminderMetadata = Schema.Struct({
  orderId: orderIdSchema,
  paymentAttemptId: paymentAttemptIdSchema,
  renewalOn: plainDateStringSchema,
});

export const unlimitedAutoRenewalReminderEmailKind = {
  category: "unlimited_auto_renewal_reminder",
  metadata: Schema.toStandardSchemaV1(reminderMetadata),
} satisfies EmailKind<typeof reminderMetadata.Type>;

export const unlimitedAutoRenewalReminderIdempotencyKey = (
  paymentAttemptId: PaymentAttemptId,
  renewalOn: PlainDate
) => `unlimited-auto-renewal-reminder:${paymentAttemptId}:${renewalOn}`;

export const sendUnlimitedAutoRenewalReminderEmail = Effect.fn(
  "sendUnlimitedAutoRenewalReminderEmail"
)(function* (input: {
  readonly orderId: OrderId;
  readonly paymentAttemptId: PaymentAttemptId;
  readonly renewalOn: PlainDate;
  readonly amount: Money;
  readonly recipient: EmailRecipient;
  readonly locale: Locale;
  readonly managementUrl: string;
}) {
  const mailer = yield* EmailServiceTag;
  const { defaultFrom } = yield* EmailConfigTag;
  const rendered = yield* renderWorkspaceEmail(
    <UnlimitedAutoRenewalReminderEmail
      locale={input.locale}
      orderId={input.orderId}
      renewalOn={input.renewalOn}
      amount={input.amount}
      managementUrl={input.managementUrl}
    />
  );

  return yield* mailer.send({
    ...rendered,
    from: defaultFrom,
    to: input.recipient,
    subject: unlimitedAutoRenewalReminderEmailSubject({ locale: input.locale }),
    idempotencyKey: unlimitedAutoRenewalReminderIdempotencyKey(
      input.paymentAttemptId,
      input.renewalOn
    ),
    ...emailKindTags(unlimitedAutoRenewalReminderEmailKind, {
      orderId: input.orderId,
      paymentAttemptId: input.paymentAttemptId,
      renewalOn: input.renewalOn,
      deploymentEnvironment: yield* deploymentStageConfig.pipe(Effect.orDie),
    }),
    sensitiveContent: true,
  });
});
