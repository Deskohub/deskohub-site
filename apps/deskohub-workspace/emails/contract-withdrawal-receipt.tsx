// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  ContractWithdrawalReceiptEmail,
  contractWithdrawalReceiptEmailSubject,
  default,
} from "@deskohub/workspace-backend/emails/contract-withdrawal-receipt";
