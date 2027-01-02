import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

registerWorkspaceComponentTestEnv();
const { cleanup, render } = await import("@testing-library/react");

let linkPending = false;
mock.module("next/link", () => ({
  default: ({
    children,
    href,
  }: {
    readonly children?: ReactNode;
    readonly href: string;
  }) => <a href={href}>{children}</a>,
  useLinkStatus: () => ({ pending: linkPending }),
}));

const { RouteLocaleProvider } = await import("@/shared/i18n/route-locale");
const { administrationHref } = await import("./administration-href");
const { AdministrationLink } = await import("./admin-link");
const { AdministrationListLoadingProvider } = await import("./list-loading");
const { AdministrationTableFrame } = await import("./table-frame");

const list = administrationHref("/[locale]/admin/reservations");

const page = (href: typeof list, withLink = true) => (
  <RouteLocaleProvider locale="en-US">
    <AdministrationListLoadingProvider>
      {withLink && (
        <AdministrationLink href={href}>Next page</AdministrationLink>
      )}
      <AdministrationTableFrame>Reservations</AdministrationTableFrame>
    </AdministrationListLoadingProvider>
  </RouteLocaleProvider>
);

afterEach(() => {
  cleanup();
  linkPending = false;
});
afterAll(unregisterWorkspaceComponentTestEnv);

test("shows and announces a list its own link reloads, until the navigation ends", () => {
  window.happyDOM.setURL("https://deskohub.test/en-US/admin/reservations");
  const view = render(page(`${list}?page=2`));
  const frame = view.getByText("Reservations");
  expect(view.getByRole("status").textContent).toBe("");
  expect(frame.hasAttribute("aria-busy")).toBe(false);

  linkPending = true;
  view.rerender(page(`${list}?page=2`));
  expect(view.getByRole("status").textContent).not.toBe("");
  expect(frame.getAttribute("aria-busy")).toBe("true");

  linkPending = false;
  view.rerender(page(`${list}?page=2`));
  expect(view.getByRole("status").textContent).toBe("");
  expect(frame.hasAttribute("aria-busy")).toBe(false);
});

test("stops when the new list no longer has the followed link", () => {
  window.happyDOM.setURL("https://deskohub.test/en-US/admin/reservations");
  linkPending = true;
  const view = render(page(`${list}?page=2`));
  expect(view.getByRole("status").textContent).not.toBe("");

  view.rerender(page(`${list}?page=2`, false));
  expect(view.getByRole("status").textContent).toBe("");
});

test("leaves a link to another page to that page's own loading state", () => {
  window.happyDOM.setURL("https://deskohub.test/en-US/admin/customers");
  linkPending = true;
  const view = render(page(list));
  expect(view.getByRole("status").textContent).toBe("");
  expect(view.getByText("Reservations").hasAttribute("aria-busy")).toBe(false);
});
