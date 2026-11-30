import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { makePassChangeSchema } from "@deskohub/workspace-domain/features/passes/admin/pass-change";
import { Schema } from "effect";

export const passChangeSchema = makePassChangeSchema(DotyposCustomerIdSchema);

export const passChangeRequestIdSchema = Schema.String.check(Schema.isUUID());

const passChangeRequestSchema = Schema.Struct({
  requestId: passChangeRequestIdSchema,
  passId: orderIdSchema,
  change: passChangeSchema,
  reason: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
});

export type PassChangeRequest = Schema.Schema.Type<
  typeof passChangeRequestSchema
>;
