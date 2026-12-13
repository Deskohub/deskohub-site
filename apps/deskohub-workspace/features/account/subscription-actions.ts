import { replaceUnlimitedRenewalCard } from "@/features/account/saved-card-actions";
import { cancelAccountUnlimitedAutoRenewal } from "@/features/account/unlimited-auto-renewal-actions";

/** These two server actions are callable from account controls. Keep the read on the server. */
export const subscriptionActions = {
  cancelRenewal: cancelAccountUnlimitedAutoRenewal,
  changeCard: replaceUnlimitedRenewalCard,
};
