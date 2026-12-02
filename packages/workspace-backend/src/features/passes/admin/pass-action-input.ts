import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  passGrantSelectionSchema,
  refundValueSchema,
} from "@deskohub/workspace-domain/features/passes/admin/pass-change";
import { reservationCustomerEmailSchema } from "@deskohub/workspace-domain/features/reservation/reservation-contact.i18n";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Schema } from "effect";
import { passChangeRequestIdSchema } from "./pass-change";

const recipient = {
  email: reservationCustomerEmailSchema,
  recipientName: Schema.optionalKey(
    Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120))
  ),
};

/** A pass change as the administrator asked for it, before holders resolve. */
export const passActionInputSchema = Schema.Struct({
  requestId: passChangeRequestIdSchema,
  reason: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  change: Schema.TaggedUnion({
    grant: { ...recipient, selection: passGrantSelectionSchema },
    reassign: {
      ...recipient,
      passId: orderIdSchema,
      expectedHolderAccountId: customerAccountIdSchema,
      expectedHolderVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    },
    validity: {
      passId: orderIdSchema,
      expectedValidUntil: plainDateStringSchema,
      lastDay: plainDateStringSchema,
      refundValue: refundValueSchema,
    },
    cancel: {
      passId: orderIdSchema,
      expectedValidUntil: plainDateStringSchema,
      refundValue: refundValueSchema,
      sendCancellationEmail: Schema.Boolean,
    },
  }),
});

export type PassActionInput = typeof passActionInputSchema.Encoded;
