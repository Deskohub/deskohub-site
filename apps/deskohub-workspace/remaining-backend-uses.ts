import type { backendEnvSchema } from "@deskohub/workspace-backend/shared/env/workspace-server-env.schema";

type BackendSetting = keyof typeof backendEnvSchema.fields;

/**
 * One thing the production website still does with the backend's own settings,
 * because that work has not moved to the Workspace backend yet.
 */
interface RemainingBackendUse {
  readonly use: string;
  /** The website modules that do it, from the app's root. */
  readonly code: readonly string[];
  /**
   * What these modules read or lead to, apart from what they only reach
   * through modules another entry lists for it. Production refuses to start
   * without these.
   */
  readonly settings: readonly BackendSetting[];
  /** Read too, but production may leave these unset. */
  readonly optional?: readonly BackendSetting[];
}

const dotypos = {
  settings: [
    "DOTYPOS_API_URL",
    "DOTYPOS_BRANCH_ID",
    "DOTYPOS_CLIENT_ID",
    "DOTYPOS_CLIENT_SECRET",
    "DOTYPOS_CLOUD_ID",
    "DOTYPOS_EMPLOYEE_ID",
    "DOTYPOS_REFRESH_TOKEN",
  ],
  optional: ["DOTYPOS_API_TIMEOUT"],
} as const;
const nexi = {
  settings: ["NEXI_API_KEY", "NEXI_API_ORIGIN"],
  optional: ["NEXI_CHECKOUT_CURRENCY_OVERRIDE"],
} as const;
const googleCalendar = [
  "GOOGLE_CALENDAR_PRIVATE_KEY",
  "GOOGLE_CALENDAR_SALES_ID",
  "GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL",
  "GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID",
] as const;
const cloudinary = ["CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"] as const;

/**
 * Every backend setting the production website still needs, by the use that
 * needs it. Production startup on Vercel requires exactly these beside the
 * website's own contract; anywhere else the website runs all backend code and
 * needs the whole backend contract. A change that moves a use to the backend
 * deletes its entry, and a setting no entry names can then leave production
 * Vercel. Once the list is empty, delete it together with `backendEnv`.
 *
 * `ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID` stands for the key it names
 * too, which production also refuses to start without. Stored records may need
 * older `ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_*` keys. Nothing here can tell which,
 * so before you remove one, check that no record uses it.
 *
 * `backend-settings.repository-wide.test.ts` compares the list with the code,
 * both ways.
 */
export const remainingBackendUses = [
  {
    use: "Recognising the signed-in customer or administrator",
    code: [
      "features/account/server/auth.server.ts",
      "features/account/backend/auth/auth-server.ts",
      "features/account/backend/customer-authentication.service.ts",
      "features/administrators/server/administrator-access-layer.server.ts",
      "features/administrators/backend/current-administrator.ts",
    ],
    settings: ["DATABASE_URL", "BETTER_AUTH_SECRETS"],
  },
  {
    use: "Account pages and profile",
    code: [
      "features/account/page-data.server.ts",
      "features/account/actions.ts",
      "features/account/backend/current-customer-account.ts",
    ],
    settings: [
      "DATABASE_URL",
      ...dotypos.settings,
      ...googleCalendar,
      ...cloudinary,
    ],
    optional: [...dotypos.optional],
  },
  {
    use: "Avatar upload",
    code: ["features/account/avatar-actions.ts"],
    settings: ["DATABASE_URL", ...dotypos.settings, ...cloudinary],
    optional: [...dotypos.optional],
  },
  {
    use: "Saved cards and the renewal card",
    code: [
      "features/account/saved-cards.server.ts",
      "features/account/saved-card-actions.ts",
      "features/account/saved-card-return-route.server.ts",
      "features/account/saved-card-webhook-route.server.ts",
    ],
    settings: ["DATABASE_URL", ...nexi.settings],
    optional: [...nexi.optional],
  },
  {
    use: "Pass gift sign-in",
    code: ["features/account/actions/continue-entry-pack-gift-sign-in.ts"],
    settings: ["DATABASE_URL", "CHECKOUT_PAY_STATE_KEYS"],
  },
  {
    use: "Settling a recorded withdrawal",
    code: ["features/withdrawal/backend/withdrawal-transport.server.ts"],
    settings: [
      "DATABASE_URL",
      ...dotypos.settings,
      "EMAIL_API_KEY",
      "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
    ],
    optional: [...dotypos.optional],
  },
  {
    use: "Deleting a customer's PostHog person",
    code: ["features/account/backend/person-anonymisation.server.ts"],
    settings: ["DATABASE_URL", "POSTHOG_PERSON_PRIVACY_API_KEY"],
  },
  {
    use: "Contact, last booking and passes on booking pages",
    code: [
      "features/reservation/backend/reservation-existing-customer.server.ts",
      "features/cowork/components/cowork-reservation-page.tsx",
    ],
    settings: ["DATABASE_URL", ...dotypos.settings],
    optional: [...dotypos.optional],
  },
  {
    use: "Booking analytics and referral while a checkout is prepared",
    code: [
      "features/reservation/actions/prepare-pay-state-transport.server.ts",
    ],
    settings: ["DATABASE_URL", ...dotypos.settings],
    optional: [...dotypos.optional],
  },
  {
    use: "Sealing and opening checkout drafts",
    code: [
      "features/reservation/actions/seal-checkout-contact.ts",
      "features/reservation/components/create-reservation-page.server.tsx",
    ],
    settings: ["DATABASE_URL", "CHECKOUT_PAY_STATE_KEYS"],
  },
  {
    use: "Payment page",
    code: ["app/[locale]/(site)/(minimal-header)/checkout/pay/page.tsx"],
    settings: [
      "DATABASE_URL",
      ...dotypos.settings,
      "CHECKOUT_PAY_STATE_KEYS",
      "FIO_RECEIVING_ACCOUNTS",
    ],
    optional: [...dotypos.optional],
  },
  {
    use: "Order status page",
    code: ["features/checkout/components/checkout-status-route.tsx"],
    settings: [
      "DATABASE_URL",
      ...dotypos.settings,
      ...nexi.settings,
      "FIO_RECEIVING_ACCOUNTS",
    ],
    optional: [...dotypos.optional, ...nexi.optional],
  },
  {
    use: "Language of a payment or reservation link",
    code: ["features/i18n/server/page-locale-preference.server.ts"],
    settings: [
      "DATABASE_URL",
      ...dotypos.settings,
      "CHECKOUT_PAY_STATE_KEYS",
      "RESERVATION_ACCESS_TOKEN_SECRET",
    ],
    optional: [...dotypos.optional],
  },
  {
    use: "Pass purchase pages",
    code: [
      "app/[locale]/(site)/(minimal-header)/passes/entry-pack/page.tsx",
      "app/[locale]/(site)/(minimal-header)/passes/unlimited/page.tsx",
    ],
    settings: [
      "DATABASE_URL",
      ...dotypos.settings,
      "CHECKOUT_PAY_STATE_KEYS",
      "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
    ],
    optional: [...dotypos.optional],
  },
  {
    // Recovery can confirm a reservation, so its services include door access.
    use: "Late payment recovery on the entry pack payment step",
    code: ["app/[locale]/(site)/(minimal-header)/passes/entry-pack/page.tsx"],
    settings: [
      ...nexi.settings,
      ...googleCalendar,
      "EMAIL_API_KEY",
      "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID",
      "IGLOOHOME_CLIENT_ID",
      "IGLOOHOME_CLIENT_SECRET",
      "RESERVATION_ACCESS_TOKEN_SECRET",
    ],
    optional: [
      ...nexi.optional,
      "IGLOOHOME_API_TIMEOUT",
      "IGLOOHOME_API_URL",
      "IGLOOHOME_AUTH_URL",
    ],
  },
  {
    use: "Delivering a paid pass",
    code: ["features/passes/backend/pass-checkout-transport.server.ts"],
    settings: [
      "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
      "EMAIL_API_KEY",
      "CHECKOUT_PAY_STATE_KEYS",
      "RESERVATION_ACCESS_TOKEN_SECRET",
    ],
  },
  {
    use: "Choosing the payment provider",
    code: [
      "features/checkout/backend/payment/payment-provider-selection.ts",
      "features/checkout/backend/payment/mock-payment-provider.ts",
    ],
    settings: [],
    optional: ["WORKSPACE_PAYMENT_PROVIDER"],
  },
  {
    use: "Time limit of the checkout form",
    code: ["features/checkout/backend/checkout/checkout-submit-deadline.ts"],
    settings: [],
    optional: [...dotypos.optional],
  },
  {
    use: "Prices, sales and discount codes",
    code: [
      "features/pricing/backend/price-list.server.ts",
      "features/discounts/active-public-sales.server.ts",
      "features/discounts/calendar-discount-source.server.ts",
      "features/public-pages/backend/public-page-markdown.server.ts",
      "features/reservation/actions/get-advertised-price.ts",
      "features/reservation/backend/advertised-prices.server.ts",
      "features/passes/entry-pack-checkout-actions.ts",
    ],
    settings: [
      "DATABASE_URL",
      ...dotypos.settings,
      ...googleCalendar,
      "CHECKOUT_PAY_STATE_KEYS",
    ],
    optional: [...dotypos.optional],
  },
  {
    use: "Team Table capacities",
    code: ["features/team-table/backend/team-table-capacity-preload.server.ts"],
    settings: ["DATABASE_URL", ...dotypos.settings],
    optional: [...dotypos.optional],
  },
  {
    use: "Occupancy figures in the FAQ",
    code: ["features/faq/backend/faq-occupancy.server.ts"],
    settings: ["DATABASE_URL", ...dotypos.settings],
    optional: [...dotypos.optional],
  },
  {
    use: "Administration pages",
    code: [
      "features/administration/page-data.server.ts",
      "features/passes/admin/pass-administration-actions.server.tsx",
    ],
    settings: ["DATABASE_URL", "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID"],
  },
  {
    use: "Administration pages building the customer and payment services",
    code: ["features/administration/page-data.server.ts"],
    settings: [...dotypos.settings, ...nexi.settings],
    optional: [...dotypos.optional, ...nexi.optional],
  },
  {
    // The build sees no transport setting, so it lists photos itself.
    use: "Photos on pages the build prerenders",
    code: ["features/gallery/backend/get-cloudinary-images.server.ts"],
    settings: [...cloudinary],
  },
] as const satisfies readonly RemainingBackendUse[];

type RemainingUse = (typeof remainingBackendUses)[number];
type OptionalSettings<Use> = Use extends {
  readonly optional: readonly (infer Setting)[];
}
  ? Setting
  : never;

/** A backend setting the production website still needs or reads. */
export type RemainingBackendSetting =
  | RemainingUse["settings"][number]
  | OptionalSettings<RemainingUse>;

/** The backend settings production refuses to start without. */
export const requiredBackendSettings: ReadonlySet<RemainingBackendSetting> =
  new Set(remainingBackendUses.flatMap(({ settings }) => [...settings]));

/** Every backend setting the production website may read. */
export const remainingBackendSettings: ReadonlySet<RemainingBackendSetting> =
  new Set([
    ...requiredBackendSettings,
    ...remainingBackendUses.flatMap((use) =>
      "optional" in use ? [...use.optional] : []
    ),
  ]);
