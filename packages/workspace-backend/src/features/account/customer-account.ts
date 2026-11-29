import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
export type LinkedCustomerAccount = {
  readonly accountId: CustomerAccountId;
  readonly dotyposCustomerId: DotyposCustomerId;
};
