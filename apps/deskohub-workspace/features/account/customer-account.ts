export type { LinkedCustomerAccount } from "@deskohub/workspace-backend/features/account/customer-account";
export {
  CustomerAccountAccessError,
  type CustomerAccountAccessFailure,
  CustomerAccountFailureCause,
  type CustomerAccountId,
  customerAccountIdSchema,
  customerAccountUnavailable,
  isCustomerAccountAccessDenial,
} from "@deskohub/workspace-domain/features/account/customer-account";
