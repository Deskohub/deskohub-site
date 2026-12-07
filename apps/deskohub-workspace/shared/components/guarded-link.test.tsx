import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  cleanup,
  createEvent,
  fireEvent,
  render,
} from "@testing-library/react";
import type { ComponentPropsWithoutRef, ReactNode, Ref } from "react";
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
  readonly ref?: Ref<HTMLAnchorElement>;
};

function MockNextLink({
  href,
  onNavigate,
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

mock.module("next/link", () => ({ default: MockNextLink }));

const { UnsavedChangesProvider, useUnsavedChanges } = await import(
  "./unsaved-changes-guard"
);
const { GuardedLink } = await import("./guarded-link");
const { Button } = await import("./ui/button");

const originalConfirm = window.confirm;
let confirmMock: ReturnType<typeof mock>;

function Guard({ dirty }: { readonly dirty: boolean }) {
  useUnsavedChanges({
    enabled: true,
    isDirty: () => dirty,
    message: "Leave this form?",
  });
  return null;
}

function withProvider(children: ReactNode) {
  return (
    <UnsavedChangesProvider>
      <Guard dirty />
      {children}
    </UnsavedChangesProvider>
  );
}

function invokeNavigate() {
  const link = document.querySelector("a");
  if (!link) throw new Error("Next Link not rendered");
  const event = createEvent.click(link);
  fireEvent(link, event);
  return { event, prevented: event.defaultPrevented };
}

beforeEach(() => {
  window.location.href = "http://localhost/form";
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

test("prevents changed client navigation and does not call the caller after rejection", () => {
  let callerCalls = 0;
  render(
    withProvider(
      <GuardedLink href="/next" onNavigate={() => callerCalls++}>
        Next
      </GuardedLink>
    )
  );

  const result = invokeNavigate();

  expect(result.prevented).toBe(true);
  expect(callerCalls).toBe(0);
  expect(confirmMock).toHaveBeenCalledWith("Leave this form?");
});

test("calls the caller after accepting changed client navigation", () => {
  confirmMock.mockReturnValue(true);
  let receivedEvent: NavigateEvent | undefined;
  render(
    withProvider(
      <GuardedLink
        href="/next?step=2"
        onNavigate={(event) => {
          receivedEvent = event;
        }}
      >
        Next
      </GuardedLink>
    )
  );

  const result = invokeNavigate();

  expect(result.prevented).toBe(false);
  expect(receivedEvent).toBeTruthy();
  expect(confirmMock).toHaveBeenCalledTimes(1);
});

test("allows exact-page and hash-only links without confirmation", () => {
  let callerCalls = 0;
  const view = render(
    withProvider(
      <GuardedLink href="/form" onNavigate={() => callerCalls++}>
        Current
      </GuardedLink>
    )
  );

  invokeNavigate();
  view.rerender(
    withProvider(
      <GuardedLink href="/form#details" onNavigate={() => callerCalls++}>
        Details
      </GuardedLink>
    )
  );
  invokeNavigate();

  expect(callerCalls).toBe(2);
  expect(confirmMock).not.toHaveBeenCalled();
});

test("a guarded link stays mounted and defers the navigation guard while loading", () => {
  const markup = (loading: boolean) =>
    withProvider(
      <Button asChild loading={loading}>
        <GuardedLink href="/next">Next</GuardedLink>
      </Button>
    );
  const view = render(markup(false));
  const link = view.getByRole("link");
  view.rerender(markup(true));
  expect(view.getByRole("link")).toBe(link);
  expect(link.getAttribute("aria-disabled")).toBe("true");
  expect(invokeNavigate().prevented).toBe(true);
  expect(confirmMock).not.toHaveBeenCalled();

  view.rerender(markup(false));
  expect(view.getByRole("link")).toBe(link);
  expect(invokeNavigate().prevented).toBe(true);
  expect(confirmMock).toHaveBeenCalledTimes(1);
});
