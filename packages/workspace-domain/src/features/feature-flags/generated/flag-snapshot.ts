import type { PostHogFeatureFlagSnapshot } from "@deskohub/analytics-posthog/feature-flags";

/** Generated from PostHog feature flag definitions. Do not edit manually. */
export const postHogFeatureFlagSnapshot = {
  generatedAt: "2026-12-24T22:29:15.784Z",
  constantValues: {
    "account_avatars": false,
    "agent_booking": true,
    "calendar_sales": true,
    "cowork_passes": true,
    "cowork_unlimited_auto_renewal": false,
    "customer_discounts": false,
    "discount_codes": true,
    "login_email_code": true,
    "login_passkeys": true,
    "meeting_room_page": true,
    "office_page": false,
    "online_withdrawal": false,
    "overnight_stays": true,
    "qr_payments": false,
    "referrals": false,
    "saved_payment_methods": false,
    "seating_map": false,
    "team_table_page": true,
    "webmcp_site_tools": true,
  },
} as const satisfies PostHogFeatureFlagSnapshot;
