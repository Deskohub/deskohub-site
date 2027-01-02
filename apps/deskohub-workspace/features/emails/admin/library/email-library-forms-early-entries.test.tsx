import { afterAll, afterEach, expect, mock, test } from "bun:test";
import {
  AdminUnsavedChangesScopeProvider,
  useAdminUnsavedChangesScope,
} from "@/features/administration/use-admin-unsaved-changes";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { visitEarly } from "@/shared/testing/early-visitor.test-utils";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

const createReusableEmail = mock((_input: { readonly title: string }) =>
  Promise.resolve({ serverError: "Not created" })
);
mock.module("./email-library-actions", () => ({
  createReusableEmail,
  writeReusableEmail: mock(),
}));
mock.module("../editor/preview-actions", () => ({ previewEmailDraft: mock() }));
mock.module("../editor/email-editor", () => ({ EmailEditor: () => null }));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
}));

registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent } = await import("@testing-library/react");
const { Button } = await import("@/shared/components/ui/button");
const { CreateReusableEmailForm } = await import("./email-library-forms");

const originalConfirm = window.confirm;
afterEach(() => {
  window.confirm = originalConfirm;
  cleanup();
  document.body.replaceChildren();
  createReusableEmail.mockClear();
});
afterAll(unregisterWorkspaceComponentTestEnv);

const closeResults = mock((_closed: boolean) => undefined);

function Page() {
  const { confirmDiscard, scope } = useAdminUnsavedChangesScope();
  return (
    <RouteLocaleProvider locale="en-US">
      <AdminUnsavedChangesScopeProvider value={scope}>
        <CreateReusableEmailForm />
        <Button
          data-testid="close"
          onClick={() => closeResults(confirmDiscard())}
          type="button"
        >
          Close
        </Button>
      </AdminUnsavedChangesScopeProvider>
    </RouteLocaleProvider>
  );
}

const find = <E extends Element>(container: HTMLElement, selector: string) => {
  const element = container.querySelector<E>(selector);
  if (!element) throw new Error(`The page has no ${selector}.`);
  return element;
};

test("a title typed before the page was ready is unsaved work", async () => {
  const { container, shown } = await visitEarly(<Page />, {
    title: "Spring news",
  });
  const close = find<HTMLButtonElement>(container, "[data-testid=close]");
  const confirm = mock(() => false);
  window.confirm = confirm;

  await act(async () => {
    fireEvent.click(close);
  });
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(closeResults).toHaveBeenLastCalledWith(false);
  expect(shown()).toEqual({ title: "Spring news" });

  confirm.mockImplementation(() => true);
  await act(async () => {
    fireEvent.click(close);
  });
  expect(closeResults).toHaveBeenLastCalledWith(true);
  expect(shown()).toEqual({ title: "" });

  await act(async () => {
    fireEvent.click(close);
  });
  expect(confirm).toHaveBeenCalledTimes(2);
});

test("a title typed before the page was ready is created as shown", async () => {
  const { container } = await visitEarly(<Page />, { title: "Spring news" });
  await act(async () => {
    fireEvent.submit(find(container, "form"));
  });
  expect(createReusableEmail.mock.calls[0]?.[0]).toEqual({
    title: "Spring news",
  });
});
