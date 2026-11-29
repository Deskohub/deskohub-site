export type { LinkedCustomerAccount } from "@deskohub/workspace-backend/features/account/customer-account";
export {
  CustomerAccountAccessError,
  type CustomerAccountAccessFailure,
  CustomerAccountFailureCause,
  type CustomerAccountFailureCode,
  type CustomerAccountId,
  type CustomerAccountLinkFailure,
  type CustomerAccountSupportReason,
  type CustomerSessionReadDiagnostic,
  customerAccountIdSchema,
  customerAccountUnavailable,
  isCustomerAccountAccessDenial,
  isCustomerAccountSupportRequired,
  isCustomerProfileMissing,
  mapCustomerAccountFailure,
} from "@deskohub/workspace-domain/features/account/customer-account";
