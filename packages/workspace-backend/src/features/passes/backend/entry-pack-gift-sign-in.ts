import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { CustomerAccountSession } from "../../account/backend/customer-authentication.service";

type GiftInvitation = {
  readonly orderId: OrderId;
  readonly email: string;
  readonly holderAccountId: CustomerAccountId;
};

/**
 * Where a usable gift link takes its visitor. Undefined when the visitor is
 * signed in to another account, or to one awaiting deletion: the gift then
 * reads like an unusable link, and nothing tells them who holds it.
 */
export const entryPackGiftSignIn = (
  { orderId, email, holderAccountId }: GiftInvitation,
  visitor: Pick<
    CustomerAccountSession,
    "accountId" | "deletionRequested"
  > | null
) =>
  visitor &&
  (visitor.deletionRequested || visitor.accountId !== holderAccountId)
    ? undefined
    : { orderId, email, alreadySignedIn: visitor !== null };
