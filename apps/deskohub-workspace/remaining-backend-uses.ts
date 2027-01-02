import type { backendEnvSchema } from "@deskohub/workspace-backend/shared/env/workspace-server-env.schema";

type BackendSetting = keyof typeof backendEnvSchema.fields;

/**
 * One thing the production website still does with the backend's own settings,
 * because that work has not moved to the Workspace backend yet.
 */
interface RemainingBackendUse {
  readonly use: string;
  /** The website code that does it, from the app's root. */
  readonly code: readonly string[];
  /** Production refuses to start without these. */
  readonly settings: readonly BackendSetting[];
  /** Read too, but production may leave these unset. */
  readonly optional?: readonly BackendSetting[];
}

const session = ["DATABASE_URL", "BETTER_AUTH_SECRETS"] as const;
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
 * needs the whole backend contract. A change that moves a use to the backend deletes its entry,
 * and a setting no entry names can then leave production Vercel. Once the list
 * is empty, delete it together with `backendEnv`.
 *
 * `backend-settings.repository-wide.test.ts` checks the list against the code.
 */
export const remainingBackendUses = [
  {
    use: "Recognising the signed-in customer or administrator",
    code: [
      "features/account/backend/auth/auth-server.ts",
      "features/account/backend/customer-authentication.service.ts",
      "features/administrators/server/administrator-authorization.server.ts",
    ],
    settings: session,
  },
  {
    use: "Account pages and profile",
    code: [
      "features/account/page-data.server.ts",
      "features/account/actions.ts",
    ],
    settings: [...session, ...dotypos.settings, ...cloudinary],
    optional: dotypos.optional,
  },
  {
    use: "Avatar upload",
    code: ["features/account/avatar-actions.ts"],
    settings: [...session, ...cloudinary],
  },
  {
    use: "Saved cards and the renewal card",
    code: [
      "features/account/saved-cards.server.ts",
      "features/account/saved-card-actions.ts",
      "features/account/saved-card-return-route.server.ts",
      "features/account/saved-card-webhook-route.server.ts",
    ],
    settings: [...session, ...nexi.settings],
    optional: nexi.optional,
  },
  {
    use: "Settling a recorded withdrawal",
    code: ["features/withdrawal/backend/withdrawal-transport.server.ts"],
    settings: [...session, ...dotypos.settings, "EMAIL_API_KEY"],
    optional: dotypos.optional,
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
    settings: [...session, ...dotypos.settings],
    optional: dotypos.optional,
  },
  {
    use: "Sealing and opening checkout drafts",
    code: [
      "features/reservation/actions/seal-checkout-contact.ts",
      "features/reservation/components/create-reservation-page.server.tsx",
    ],
    settings: ["CHECKOUT_PAY_STATE_KEYS"],
  },
  {
    use: "Payment page",
    code: ["app/[locale]/(site)/(minimal-header)/checkout/pay/page.tsx"],
    settings: [
      ...session,
      ...dotypos.settings,
      ...nexi.settings,
      "CHECKOUT_PAY_STATE_KEYS",
      "FIO_RECEIVING_ACCOUNTS",
    ],
    optional: [...dotypos.optional, ...nexi.optional],
  },
  {
    use: "Order status page",
    code: ["features/checkout/components/checkout-status-route.tsx"],
    settings: [...session, "FIO_RECEIVING_ACCOUNTS"],
  },
  {
    use: "Language of a payment or reservation link",
    code: ["features/i18n/server/page-locale-preference.server.ts"],
    settings: [
      ...session,
      "CHECKOUT_PAY_STATE_KEYS",
      "RESERVATION_ACCESS_TOKEN_SECRET",
    ],
  },
  {
    use: "Pass purchase pages",
    code: [
      "app/[locale]/(site)/(minimal-header)/passes/entry-pack/page.tsx",
      "app/[locale]/(site)/(minimal-header)/passes/unlimited/page.tsx",
    ],
    settings: [
      ...session,
      ...dotypos.settings,
      "CHECKOUT_PAY_STATE_KEYS",
      "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
    ],
    optional: dotypos.optional,
  },
  {
    // Recovery can confirm a reservation, so its services include door access.
    use: "Late payment recovery on the entry pack payment step",
    code: ["app/[locale]/(site)/(minimal-header)/passes/entry-pack/page.tsx"],
    settings: [
      ...dotypos.settings,
      ...nexi.settings,
      ...googleCalendar,
      "CHECKOUT_PAY_STATE_KEYS",
      "DATABASE_URL",
      "EMAIL_API_KEY",
      "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID",
      "IGLOOHOME_CLIENT_ID",
      "IGLOOHOME_CLIENT_SECRET",
    ],
    optional: [
      ...dotypos.optional,
      ...nexi.optional,
      "IGLOOHOME_API_TIMEOUT",
      "IGLOOHOME_API_URL",
      "IGLOOHOME_AUTH_URL",
      "WORKSPACE_PAYMENT_PROVIDER",
    ],
  },
  {
    use: "Delivering a paid pass",
    code: ["features/passes/backend/pass-checkout-transport.server.ts"],
    settings: [
      ...dotypos.settings,
      "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
      "DATABASE_URL",
      "EMAIL_API_KEY",
    ],
    optional: dotypos.optional,
  },
  {
    use: "Prices, sales, discount codes and availability",
    code: [
      "features/pricing/backend/price-list.server.ts",
      "features/discounts/active-public-sales.server.ts",
      "features/reservation/backend/advertised-prices.server.ts",
      "features/reservation/backend/workspace-availability-loader.ts",
      "features/passes/entry-pack-checkout-actions.ts",
    ],
    settings: ["DATABASE_URL", ...googleCalendar],
  },
  {
    use: "Time limit of the checkout form",
    code: ["features/checkout/backend/checkout/checkout-submit-deadline.ts"],
    settings: [],
    optional: dotypos.optional,
  },
  {
    use: "Administration pages",
    code: [
      "features/administration/page-data.server.ts",
      "features/passes/admin/pass-administration-actions.server.tsx",
    ],
    settings: session,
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
    settings: cloudinary,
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
