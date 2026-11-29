import "server-only";

import { readHeldPassGiftBuyers as readGiftBuyers } from "@deskohub/workspace-backend/features/passes/backend/pass-gift-reads";
import type { Layer } from "effect";
import { CustomerProfileService } from "@/features/account/backend/customer-profile.service";
import type { CustomerAccountId } from "@/features/account/customer-account";
import type { OrderId } from "@/features/order";

export { readBoughtPassGifts } from "@deskohub/workspace-backend/features/passes/backend/pass-gift-reads";

export const readHeldPassGiftBuyers = (
  holderAccountId: CustomerAccountId,
  heldIds: readonly OrderId[],
  profileLayer: Layer.Layer<
    CustomerProfileService,
    unknown
  > = CustomerProfileService.Live
) => readGiftBuyers(holderAccountId, heldIds, profileLayer);
