export type { LinkedCustomerAccount } from "@deskohub/workspace-backend/features/account/customer-account";
export {
  CustomerAccountAccessError,
  type CustomerAccountAccessFailure,
  CustomerAccountFailureCause,
  type CustomerAccountId,
  type CustomerAccountLinkFailure,
  type CustomerSessionReadDiagnostic,
  customerAccountIdSchema,
  customerAccountUnavailable,
  isCustomerAccountAccessDenial,
  mapCustomerAccountFailure,
} from "@deskohub/workspace-domain/features/account/customer-account";
