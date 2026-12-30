import { type SQL, sql } from "drizzle-orm";

/**
 * Whether an `invoices` row is listed to its customer. A customer keeps every
 * issued invoice, cancelled or archived, so it is always true.
 */
export const isVisibleToCustomer = (): SQL => sql`true`;
