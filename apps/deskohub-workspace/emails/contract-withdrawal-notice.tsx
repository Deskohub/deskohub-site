// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  ContractWithdrawalNoticeEmail,
  contractWithdrawalNoticeEmailSubject,
  default,
} from "@deskohub/workspace-backend/emails/contract-withdrawal-notice";
