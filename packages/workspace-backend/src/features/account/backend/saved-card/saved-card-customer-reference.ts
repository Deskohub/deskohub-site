import { createHash } from "node:crypto";
import {
  type NexiCustomerReference,
  NexiCustomerReferenceSchema,
} from "@deskohub/nexi";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";

const referencePrefix = "dh";
const referenceLength = 32;

/**
 * The Nexi customer reference of the account's saved cards: a one-way hash of
 * the account id, so it never names a Dotypos customer, can't be turned back
 * into the account id, and fits Nexi's 32-character bound. Enrollment binds
 * each contract to it, and listing and deactivation find the contracts by it.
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
