import { Layer } from "effect";
import { WorkspaceEmailLayer } from "@/shared/backend/config/email.config";
import { AccountingStorage } from "./accounting-storage";

/**
 * The storage and email layers invoice emails read through: issued invoices,
 * their source snapshots for the recipient, and the email service.
 */
export const invoiceEmailDependencies = () =>
  Layer.merge(AccountingStorage.Live, WorkspaceEmailLayer);
