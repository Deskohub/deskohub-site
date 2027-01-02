import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  test,
} from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { cleanup, render } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

type CapturedLink = {
  readonly href: string;
  readonly prefetch: boolean | null | undefined;
};

const capturedLinks: CapturedLink[] = [];

mock.module("next/link", () => ({
  default: ({
    children,
    href,
    prefetch,
    ...props
  }: Omit<ComponentProps<"a">, "href"> & {
    readonly children?: ReactNode;
    readonly href: string | URL;
    readonly prefetch?: boolean | null;
  }) => {
    const stringHref = href.toString();
    capturedLinks.push({ href: stringHref, prefetch });
    return (
      <a href={stringHref} {...props}>
        {children}
      </a>
    );
  },
  useLinkStatus: () => ({ pending: false }),
}));

const nextNavigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...nextNavigation,
  useParams: () => ({ locale: "en-US" }),
  usePathname: () => "/en-US/admin/customers",
}));

beforeAll(() => {
  registerWorkspaceComponentTestEnv();
});

beforeEach(() => {
  capturedLinks.length = 0;
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterWorkspaceComponentTestEnv();
});

test("does not prefetch live administration routes", async () => {
  const { AdminShell } = await import("./admin-shell");
  const { AdministrationCustomerTable } = await import("./customer-table");
  const { customerListQuery } = await import("./customer-list-query");
  const customerId = DotyposCustomerIdSchema.make("customer-id");

  render(
    <AdminShell breadcrumb={<span>Customers</span>}>
      <AdministrationCustomerTable
        customers={[
          {
            customer: null,
            customerId,
            lastActivityAt: "2026-08-14T12:00:00Z",
            marketingConsent: "absent",
            reservationCount: 1,
          },
        ]}
        query={customerListQuery.parse({})}
      />
    </AdminShell>
  );

  expect(capturedLinks.length).toBeGreaterThan(0);
  expect(capturedLinks.every(({ prefetch }) => prefetch === false)).toBe(true);
  expect(capturedLinks.map(({ href }) => href)).toContain(
    "/en-US/admin/customers?direction=asc&sort=reservations"
  );
  expect(capturedLinks.map(({ href }) => href)).toContain(
    "/en-US/admin/customers?direction=asc&sort=activity"
  );
});
