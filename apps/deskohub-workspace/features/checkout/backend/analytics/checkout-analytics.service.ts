import {
  CheckoutAnalytics as CheckoutAnalyticsCapability,
  type ICheckoutAnalytics,
} from "@deskohub/workspace-backend/features/checkout/backend/analytics/checkout-analytics.service";
import {
  CheckoutAnalyticsDefault,
  CheckoutAnalyticsLive,
} from "@deskohub/workspace-backend/features/checkout/backend/analytics/checkout-analytics-live";

export type { ICheckoutAnalytics };

export class CheckoutAnalytics extends CheckoutAnalyticsCapability {
  static Default = CheckoutAnalyticsDefault;

  static Live = CheckoutAnalyticsLive;
}
