import { createHash } from "node:crypto";
import { discountIdSchema } from "@deskohub/workspace-domain/features/discounts/contracts";
import { Schema } from "effect";

const decodeDiscountId = Schema.decodeUnknownSync(discountIdSchema);

export const deriveOpaqueDiscountId = (input: {
  readonly providerNamespace: string;
  readonly providerReference: string;
}) =>
  decodeDiscountId(
    createHash("sha256")
      .update(
        JSON.stringify([input.providerNamespace, input.providerReference])
      )
      .digest("base64url")
  );
