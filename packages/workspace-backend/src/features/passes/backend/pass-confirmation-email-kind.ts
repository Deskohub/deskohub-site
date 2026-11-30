import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import type { EmailKind } from "@deskohub/workspace-domain/shared/email/email-kind";
import { Schema } from "effect";
import type { passPurchases } from "../../../db/schema";

const metadata = Schema.Struct({
  orderId: orderIdSchema,
  paymentAttemptId: paymentAttemptIdSchema,
});

const confirmationMetadata = Schema.toStandardSchemaV1(metadata);

export const passConfirmationEmailKinds = {
  "entry-pack": {
    category: "entry_pack_purchase",
    metadata: confirmationMetadata,
  },
  unlimited: {
    category: "unlimited_pass_purchase",
    metadata: confirmationMetadata,
  },
} satisfies Record<
  (typeof passPurchases.$inferSelect)["product"],
  EmailKind<typeof metadata.Type>
>;
