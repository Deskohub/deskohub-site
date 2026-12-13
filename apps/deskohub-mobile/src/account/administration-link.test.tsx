import { expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { AppLocaleProvider } from "../i18n/locale-context";
import { clientRoot } from "../testing/client-root";

const open = mock(async (_path: string, _locale: string) => ({
  type: "opened",
}));
mock.module("../routing/open-workspace-page", () => ({
  openWorkspacePage: open,
}));
mock.module("../ui/toast", () => ({
  useToast: () => ({ show: () => undefined }),
}));
mock.module("../ui/list", () => ({
  ListGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ListRow: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
const { AdministrationLink } = await import("./administration-link");
const { render, container } = clientRoot();
const row = (label: string) =>
  Array.from(container().querySelectorAll("button")).find(
    (button) => button.textContent === label
  );

test("the collapsed staff menu opens localized invoices without forwarding the app session", async () => {
  await render(
    <AppLocaleProvider locale="cs-CZ">
      <AdministrationLink />
    </AppLocaleProvider>
  );
  expect(row("Faktury")).toBeUndefined();
  await act(async () => row("Další pracovní postupy")?.click());
  expect(open).not.toHaveBeenCalled();
  await act(async () => row("Faktury")?.click());
  expect(open).toHaveBeenCalledWith("/admin/invoices", "cs-CZ");
  await act(async () => row("Skrýt pracovní postupy")?.click());
  expect(row("Faktury")).toBeUndefined();
});

test("the staff menu exposes each data backfill with its own protected workflow", async () => {
  await render(
    <AppLocaleProvider locale="cs-CZ">
      <AdministrationLink />
    </AppLocaleProvider>
  );
  await act(async () => row("Další pracovní postupy")?.click());
  expect(row("Doplnit údaje o produktech rezervací")).toBeTruthy();
  expect(row("Přiřadit staré záznamy správce")).toBeTruthy();

  await act(async () => row("Doplnit údaje o produktech rezervací")?.click());
  expect(open).toHaveBeenLastCalledWith(
    "/admin/reservations?workflow=product-details-backfill",
    "cs-CZ"
  );
  await act(async () => row("Přiřadit staré záznamy správce")?.click());
  expect(open).toHaveBeenLastCalledWith(
    "/admin/administrators?workflow=legacy-administrator-backfill",
    "cs-CZ"
  );
});
