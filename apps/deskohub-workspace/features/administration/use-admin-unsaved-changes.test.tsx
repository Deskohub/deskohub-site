import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  cleanup,
  createEvent,
  fireEvent,
  render,
} from "@testing-library/react";
import { type ComponentPropsWithoutRef, type Ref, useRef } from "react";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

registerWorkspaceComponentTestEnv();

type NavigateEvent = {
  readonly preventDefault: () => void;
};

type MockLinkProps = ComponentPropsWithoutRef<"a"> & {
  readonly href: string;
  readonly onNavigate?: (event: NavigateEvent) => void;
  readonly prefetch?: boolean;
  readonly ref?: Ref<HTMLAnchorElement>;
};

function MockNextLink({
  href,
  onNavigate,
  prefetch: _prefetch,
  children,
  ref,
  ...props
}: MockLinkProps) {
  return (
    <a ref={ref} href={href} {...props} onClick={onNavigate}>
      {children}
    </a>
  );
}

mock.module("next/link", () => ({
  default: MockNextLink,
  useLinkStatus: () => ({ pending: false }),
}));

const { Button } = await import("@/shared/components/ui/button");
const { Input } = await import("@/shared/components/ui/input");
const { UnsavedChangesProvider } = await import(
  "@/shared/components/unsaved-changes-guard"
);
const { AdministrationLink } = await import("./admin-link");
const { administrationHref } = await import("./administration-href");
const {
  AdminUnsavedChangesScopeProvider,
  useAdminUnsavedChanges,
  useAdminUnsavedChangesScope,
} = await import("./use-admin-unsaved-changes");

const originalConfirm = window.confirm;
let confirmMock: ReturnType<typeof mock>;

function Harness({
  dirty,
  enabled = true,
}: {
  readonly dirty: boolean;
  readonly enabled?: boolean;
}) {
  useAdminUnsavedChanges({ dirty, enabled });
  return (
    <AdministrationLink
      href={administrationHref("/[locale]/admin/email-campaigns")}
    >
      Campaigns
    </AdministrationLink>
  );
}

const renderHarness = (dirty: boolean, enabled = true) =>
  render(
    <RouteLocaleProvider locale="en-US">
      <UnsavedChangesProvider>
        <Harness dirty={dirty} enabled={enabled} />
      </UnsavedChangesProvider>
    </RouteLocaleProvider>
  );

const clickLink = () => {
  const link = document.querySelector("a");
  if (!link) throw new Error("Expected AdministrationLink to render <a>");
  const event = createEvent.click(link);
  fireEvent(link, event);
  return event.defaultPrevented;
};

beforeEach(() => {
  window.location.href = "http://localhost/en-US/admin/email-audiences/new";
  confirmMock = mock((_message?: string) => false);
  window.confirm = confirmMock;
});

afterEach(() => {
  cleanup();
  window.confirm = originalConfirm;
});

afterAll(async () => {
  await unregisterWorkspaceComponentTestEnv();
});

test("blocks AdministrationLink navigation when dirty and declined, and allows it when confirmed", () => {
  renderHarness(true);

  expect(clickLink()).toBe(true);
  expect(confirmMock).toHaveBeenCalledTimes(1);

  confirmMock.mockReturnValue(true);
  expect(clickLink()).toBe(false);
  expect(confirmMock).toHaveBeenCalledTimes(2);
});

test("never asks on AdministrationLink or beforeunload when untouched or after saving", () => {
  const view = renderHarness(false);

  expect(clickLink()).toBe(false);
  expect(confirmMock).not.toHaveBeenCalled();

  const unloadClean = new Event("beforeunload", { cancelable: true });
  globalThis.dispatchEvent(unloadClean);
  expect(unloadClean.defaultPrevented).toBe(false);

  view.rerender(
    <RouteLocaleProvider locale="en-US">
      <UnsavedChangesProvider>
        <Harness dirty={true} />
      </UnsavedChangesProvider>
    </RouteLocaleProvider>
  );
  const unloadDirty = new Event("beforeunload", { cancelable: true });
  globalThis.dispatchEvent(unloadDirty);
  expect(unloadDirty.defaultPrevented).toBe(true);

  view.rerender(
    <RouteLocaleProvider locale="en-US">
      <UnsavedChangesProvider>
        <Harness dirty={false} />
      </UnsavedChangesProvider>
    </RouteLocaleProvider>
  );
  const unloadSaved = new Event("beforeunload", { cancelable: true });
  globalThis.dispatchEvent(unloadSaved);
  expect(unloadSaved.defaultPrevented).toBe(false);
});

test("confirmDiscard natively resets only the owning form in its scope, leaving sibling forms untouched", () => {
  let scopedResets = 0;
  let siblingResets = 0;
  const onDiscard = mock();

  function ScopedForm({ onReset }: { readonly onReset: () => void }) {
    const formRef = useRef<HTMLFormElement>(null);
    useAdminUnsavedChanges({ dirty: true, formRef, onDiscard });
    return (
      <form ref={formRef} onReset={onReset}>
        <Input defaultValue="initial" name="scoped" />
      </form>
    );
  }

  function SiblingForm({ onReset }: { readonly onReset: () => void }) {
    const formRef = useRef<HTMLFormElement>(null);
    useAdminUnsavedChanges({ dirty: true, formRef });
    return (
      <form ref={formRef} onReset={onReset}>
        <Input defaultValue="initial" name="sibling" />
      </form>
    );
  }

  function ScopeHarness() {
    const { scope, confirmDiscard } = useAdminUnsavedChangesScope();
    return (
      <>
        <AdminUnsavedChangesScopeProvider value={scope}>
          <ScopedForm
            onReset={() => {
              scopedResets += 1;
            }}
          />
          <Button onClick={() => confirmDiscard()} type="button">
            Discard scoped
          </Button>
        </AdminUnsavedChangesScopeProvider>
        <SiblingForm
          onReset={() => {
            siblingResets += 1;
          }}
        />
      </>
    );
  }

  const view = render(
    <RouteLocaleProvider locale="en-US">
      <UnsavedChangesProvider>
        <ScopeHarness />
      </UnsavedChangesProvider>
    </RouteLocaleProvider>
  );

  confirmMock.mockReturnValue(true);
  fireEvent.click(view.getByRole("button", { name: "Discard scoped" }));

  expect(confirmMock).toHaveBeenCalledTimes(1);
  expect(scopedResets).toBe(1);
  expect(siblingResets).toBe(0);
  expect(onDiscard).toHaveBeenCalledTimes(1);
});
