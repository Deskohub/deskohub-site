import type { CustomerUnlimitedAutoRenewal } from "@deskohub/workspace-customer-api";
import type { AccountUnlimitedPasses } from "@deskohub/workspace-rpc";
import type { AccountUnlimitedAutoRenewalHolding } from "../passes/backend/account-pass-holdings";

/**
 * Ordinary assignability permits a schema to silently omit an optional
 * field. Require the complete pending state on the account RPC, including
 * replacement eligibility and the order used to verify a browser return.
 */
type Pending<State> = Extract<State, { readonly status: "pending" }>;
type Holding = Pending<AccountUnlimitedAutoRenewalHolding>;
type AccountRpc = Pending<
  (typeof AccountUnlimitedPasses.Type)[number]["autoRenewal"]
>;
type RequireEmpty<Missing extends never> = Missing;

export type MissingRenewalRpcFields = RequireEmpty<
  Exclude<keyof Holding, keyof AccountRpc>
>;

/** Only the website handles the provider return. Never disclose its order ID in the app API. */
export type MissingRenewalAppFields = RequireEmpty<
  Exclude<
    keyof Holding,
    keyof CustomerUnlimitedAutoRenewal | "latestCardOrderId"
  >
>;
export type PrivateRenewalAppFields = RequireEmpty<
  Extract<keyof CustomerUnlimitedAutoRenewal, "latestCardOrderId">
>;
