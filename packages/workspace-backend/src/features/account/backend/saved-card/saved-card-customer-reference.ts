import { createHash } from "node:crypto";
import {
  type NexiCustomerReference,
  NexiCustomerReferenceSchema,
} from "@deskohub/nexi";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";

const referencePrefix = "dh";
const referenceLength = 27;

/**
 * The Nexi customer reference of the account's saved cards: a one-way hash of
 * the account id, so it never names a Dotypos customer, can't be turned back
 * into the account id. Nexi hosted verification accepts 27 characters and
 * rejects 32 (GW0001). Keep this stable across enrollment, listing and removal.
 */
export const getSavedCardCustomerReference = (
  accountId: CustomerAccountId
): NexiCustomerReference =>
  NexiCustomerReferenceSchema.make(
    `${referencePrefix}${createHash("sha256").update(accountId).digest("hex")}`.slice(
      0,
      referenceLength
    )
  );
