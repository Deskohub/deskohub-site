import type { staffHandoffs } from "@deskohub/workspace-ports";

type WorkflowPageModules = {
  "/admin/access-codes": typeof import("@/app/[locale]/admin/access-codes/page").default;
  "/admin/administrators": typeof import("@/app/[locale]/admin/administrators/page").default;
  "/admin/bookings": typeof import("@/app/[locale]/admin/bookings/page").default;
  "/admin/cli/authenticate": typeof import("@/app/[locale]/admin/cli/authenticate/page").default;
  "/admin/cli/sessions": typeof import("@/app/[locale]/admin/cli/sessions/page").default;
  "/admin/codes": typeof import("@/app/[locale]/admin/codes/page").default;
  "/admin/customers": typeof import("@/app/[locale]/admin/customers/page").default;
  "/admin/discounts": typeof import("@/app/[locale]/admin/discounts/page").default;
  "/admin/email-campaigns": typeof import("@/app/[locale]/admin/email-campaigns/page").default;
  "/admin/email-audiences": typeof import("@/app/[locale]/admin/email-audiences/page").default;
  "/admin/email-campaigns/library": typeof import("@/app/[locale]/admin/email-campaigns/library/page").default;
  "/admin/invoices": typeof import("@/app/[locale]/admin/invoices/page").default;
  "/admin/operations": typeof import("@/app/[locale]/admin/operations/page").default;
  "/admin/orders": typeof import("@/app/[locale]/admin/orders/page").default;
  "/admin/passes": typeof import("@/app/[locale]/admin/passes/page").default;
  "/admin/reservations": typeof import("@/app/[locale]/admin/reservations/page").default;
  "/admin/sales": typeof import("@/app/[locale]/admin/sales/page").default;
  "/admin/vouchers": typeof import("@/app/[locale]/admin/vouchers/page").default;
};

type WorkflowDestination =
  | keyof WorkflowPageModules
  | `/admin/reservations?workflow=product-details-backfill`
  | `/admin/administrators?workflow=legacy-administrator-backfill`;

/** A new staff destination requires its real page module before it can be registered. */
type WorkflowBindings<
  Groups extends Record<
    string,
    Record<string, { readonly path: WorkflowDestination }>
  >,
> = {
  readonly [Capability in keyof Groups]: {
    readonly [Operation in keyof Groups[Capability]]: WorkflowPageFor<
      Groups[Capability][Operation]["path"]
    >;
  };
};

type WorkflowPageFor<Path extends string> =
  Path extends `${infer Page}?workflow=${string}`
    ? Page extends keyof WorkflowPageModules
      ? WorkflowPageModules[Page]
      : never
    : Path extends keyof WorkflowPageModules
      ? WorkflowPageModules[Path]
      : never;

export type StaffBindings = WorkflowBindings<typeof staffHandoffs>;
