import "server-only";

export {
  beginEntryPackPurchase,
  displayPassPurchasePrice,
  EntryPackPurchaseError,
  payForEntryPack,
  readEntryPackCheckoutDraft,
  readEntryPackCheckoutPayment,
  readEntryPackPaymentRetry,
  repriceEntryPackPurchase,
  requirePassPurchasesEnabled,
} from "@deskohub/workspace-backend/features/passes/backend/entry-pack-purchase";

import { type Locale, m } from "@/features/i18n";
import { getPaymentSubmitLegalDocuments } from "@/features/legal/payment-submit-evidence";

export const getEntryPackPaymentDisclosure = (
  locale: Locale,
  earlyStartRequired = true
) => ({
  documents: getPaymentSubmitLegalDocuments(locale),
  ...(earlyStartRequired && {
    earlyStartRequest: m.passEarlyStartConsent({}, { locale }),
  }),
});
