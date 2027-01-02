# Discount administration

The [discount specification](../../../../apps/deskohub-workspace/docs/discount-codes.md) defines code syntax, limits, voucher credit, and audience policy. Use the Admin UI or `dhw` for ordinary discount, code, voucher, sale, and audience changes. Never prescribe direct SQL as an operator workflow.

## Mutation rules

- Route discount mutations through the `DiscountOperations` port (`features/discounts/admin/discount-operations.service.ts`), whose handler is the shared dispatcher `execute-discount-admin-mutation.ts`. `discount-operation-errors.ts` gives each failure its category and stable code; the Admin UI maps the code to copy in `mutation-error-message.ts`. The port declares the calendar discount-source refresh and the customer-page revalidation in `discountOperationSettlements`. See [the operation port](dhw-cli.md#operation-port).
- Admin UI forms and confirm-first buttons that send a discount mutation use `MutationForm` and `ConfirmedMutationButton` (`features/discounts/admin/mutation-controls.tsx`), including on the customer screens. They own the save, failure and stale-message behavior; don't write another wrapper.
- A discount needs complete locale labels, one adjustment, and at least one product target: a reservation family or one saleable cowork tier (`{kind:"cowork",tier}`). See [Cowork tier targets](#cowork-tier-targets). Code creation can create its discount atomically or reference an existing one.
- A voucher is a separate promotional-credit resource, never a product or a `discount_codes` variant. It has no discount definition and no use limit. Show issued and remaining credit rather than calling it unlimited.
- `promotion_codes` owns the globally unique entered value, scheduling, enablement, and customer audience. Discount codes and vouchers use separate child tables and claim ledgers.
- Nothing in the code reads or writes the copies of those fields that the database still keeps on `discount_codes` (`code`, `enabled`, `valid_from`, `valid_until`, `updated_at`) and in `discount_code_customers`. Database triggers maintain them for deployments that do. The `discountCodes` table leaves them out; only `db/schema/migration-schema.ts`, which drizzle-kit reads, still declares them, so `db:generate` doesn't drop them. Drop the copies, the triggers and their declarations in that module together in a later release, once no older deployment can serve, be rolled back to, or consume a queued message.
- Global and per-customer use limits belong to the discount-code child, not the shared discount. An omitted limit is unlimited in that dimension.
- A discount code can have service dates: the first and last reservation start date, in Prague, it applies to (`serviceDateFrom` and `serviceDateUntil`). A one-day range repeats the date. Both are set or both are empty, and the last isn't before the first. Vouchers never have them.
- Code create and update take the two dates together. Create without them makes a code for any date. An update that omits both keeps the stored dates, two nulls clear them, and two dates replace them. The shared contract and `DiscountAdministration` both reject one date alone, a date paired with null, an inverted range, and a non-canonical date; the service checks with `getServiceDateWindowIssue` (`features/discounts/service-date-eligibility.ts`). The Admin UI forms always send both: emptying both fields clears the dates.
- `insertDiscountCode` doesn't take service dates, so the administration service writes them onto the new code in the same transaction.
- Admin UI forms take voucher credit and fixed discounts in whole currency units ([money fields](dashboard.md#money-fields)) and convert them in `form-input.ts`. The API, `dhw`, and MCP tools take minor units. The form also refuses amounts above the 32-bit columns.
- An empty audience is unrestricted, so removing the last customer broadens access and needs explicit confirmation.
- Deleting a code or voucher must fail when immutable claims reference it. Prefer disabling.
- Deleting a discount fails with `discount-referenced` while a discount code references it (foreign key), and with `discount-referenced-by-automation` while an automation issues codes from it: the frozen email of the live version of an active or paused automated campaign, or of any version with unended runs (`automationEmailsUseDiscount`). `deleteDiscount` locks the discount `FOR UPDATE` before that non-locking check; activation locks the linked email's discounts `FOR SHARE` in id order (`lockLinkedEmailDiscounts`), so one of them waits for the other.
- Calendar sales: validate the discount definition before associating it with a sale. Load `deskohub-workspace-domain` for Calendar sale semantics.

## Cowork tier targets

- A cowork target without a tier covers every cowork tier. The shared contract and stored-definition decoding both reject duplicate targets and any mix of the whole-cowork target with tier targets.

## Evidence

Discount applications and code claims are immutable evidence. Voucher remaining credit is issued value minus reserved and redeemed applications; a released claim restores availability without rewriting history. Inspect evidence through allowlisted administration projections. Repair it only through a reviewed migration or dedicated repair workflow, never through ordinary mutations or direct edits. Load `deskohub-workspace-operations` before production diagnostics or database repair.
