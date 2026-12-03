import { afterAll, afterEach, expect, expectTypeOf, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import Link from "next/link";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import type { ButtonProps } from "./button";

registerWorkspaceComponentTestEnv();

const { Button } = await import("./button");
const { Dialog, DialogTrigger } = await import("./dialog");
const { Toggle } = await import("./toggle");

afterEach(cleanup);
afterAll(unregisterWorkspaceComponentTestEnv);

test("prevents another activation until the pending action finishes", () => {
  let activations = 0;
  const save = (pending: boolean) => (
    <Button onClick={() => activations++} pending={pending}>
      Save
    </Button>
  );
  const view = render(save(true));
  const button = view.getByRole("button", { name: "Save" });

  expect(button).toHaveProperty("disabled", true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  fireEvent.click(button);
  expect(activations).toBe(0);

  view.rerender(save(false));
  expect(button).toHaveProperty("disabled", false);
  expect(button.hasAttribute("aria-busy")).toBe(false);
  fireEvent.click(button);
  expect(activations).toBe(1);
});

test("loading hides the contents while preserving the name and preventing activation", () => {
  const onClick = () => {
    throw new Error("A loading button must not receive clicks");
  };
  const label = "Save";
  const { getByRole } = render(
    <Button disabled loading onClick={onClick}>
      <svg aria-hidden="true" />
      {label}
    </Button>
  );
  const button = getByRole("button", { name: label });
  expect(
    button.querySelector(
      'svg[data-button-loading-die][aria-hidden="true"] path'
    )
  ).not.toBeNull();
  expect(button.classList.contains("button-disabled:opacity-50")).toBe(true);
  expect(button.classList.contains("disabled:opacity-50")).toBe(false);
  expect(button.hasAttribute("data-button-loading")).toBe(true);
  expect(button).toHaveProperty("disabled", true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  fireEvent.click(button);
});

test("asChild keeps the link's destination and native semantics", () => {
  const view = render(
    <Button asChild variant="secondary">
      <a href="/en-US/contact">Contact</a>
    </Button>
  );
  const link = view.getByRole("link", { name: "Contact" });

  expect(link.getAttribute("href")).toBe("/en-US/contact");
  expect(view.queryByRole("button")).toBeNull();
});

test("loading prevents navigation while keeping the styled link's name", () => {
  const name = "Contact";
  const { getByRole, rerender } = render(
    <Button asChild loading>
      <a href="/en-US/contact">{name}</a>
    </Button>
  );
  const link = getByRole("link", { name });

  expect(link.hasAttribute("href")).toBe(false);
  expect(link.getAttribute("aria-disabled")).toBe("true");
  expect(link.getAttribute("aria-busy")).toBe("true");
  expect(link.hasAttribute("data-button-loading")).toBe(true);

  rerender(
    <Button asChild>
      <a href="/en-US/contact">{name}</a>
    </Button>
  );
  expect(getByRole("link", { name }).getAttribute("href")).toBe(
    "/en-US/contact"
  );
});

test("keeps the router link mounted and blocks activation while loading", () => {
  const href = "/en-US/contact";
  const name = "Contact";
  const renderButton = (loading: boolean) => (
    <Button asChild loading={loading}>
      <Link href={href}>{name}</Link>
    </Button>
  );
  const view = render(renderButton(true));
  const busy = view.getByRole("link", { name });
  expect(busy.getAttribute("href")).toBe(href);
  expect(fireEvent.click(busy, { ctrlKey: true })).toBe(false);
  expect(
    fireEvent(
      busy,
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })
    )
  ).toBe(false);
  expect(busy.getAttribute("aria-disabled")).toBe("true");
  expect(fireEvent.keyDown(busy, { key: "Tab" })).toBe(true);
  expect(fireEvent.keyDown(busy, { key: "Tab", shiftKey: true })).toBe(true);
  expect(fireEvent.keyDown(busy, { key: "Enter" })).toBe(false);

  view.rerender(renderButton(false));
  expect(view.getByRole("link", { name })).toBe(busy);
});

test("preserves the outer button's explicit link tab order while loading", () => {
  for (const link of [
    <a href="/contact" key="anchor">
      Contact
    </a>,
    <Link href="/contact" key="router">
      Contact
    </Link>,
  ]) {
    const renderButton = (loading: boolean) => (
      <Button asChild loading={loading} tabIndex={-1}>
        {link}
      </Button>
    );
    const view = render(renderButton(false));
    const anchor = view.getByRole("link");
    expect(anchor.tabIndex).toBe(-1);
    view.rerender(renderButton(true));
    expect(anchor.tabIndex).toBe(-1);
    view.rerender(renderButton(false));
    expect(anchor.tabIndex).toBe(-1);
    view.unmount();
  }
});

test("preserves native disabling when a button is slotted", () => {
  const view = render(
    <Button asChild disabled>
      <button
        onClick={() => {
          throw new Error("disabled button activated");
        }}
        type="button"
      >
        Action
      </button>
    </Button>
  );
  const button = view.getByRole("button");
  expect(button).toHaveProperty("disabled", true);
  fireEvent.click(button);
});

test("keeps the styled child and dialog trigger semantics while loading", () => {
  const view = render(
    <Dialog>
      <DialogTrigger asChild loading>
        <Button aria-label="Rename" size="sm">
          <svg aria-hidden />
        </Button>
      </DialogTrigger>
    </Dialog>
  );

  const trigger = view.getByRole("button", { name: "Rename" });
  expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
  expect(trigger.hasAttribute("data-button-loading")).toBe(true);
  expect(trigger).toHaveProperty("disabled", true);
});

test("keeps the summary and cancels its native click while loading", () => {
  const { container } = render(
    <details>
      <Button asChild loading>
        <summary>Disclosure</summary>
      </Button>
      <p>Content</p>
    </details>
  );

  const summary = container.querySelector("summary");
  if (!summary) throw new Error("Missing disclosure control");
  expect(summary.getAttribute("aria-busy")).toBe("true");
  expect(fireEvent.click(summary)).toBe(false);
  expect(summary.parentElement?.hasAttribute("open")).toBe(false);
});

test("preserves toggle state and blocks navigation from a slotted toggle", () => {
  const view = render(
    <Toggle asChild loading pressed>
      <a href="/en-US/contact">Contact</a>
    </Toggle>
  );

  const toggle = view.getByRole("link");
  expect(toggle.hasAttribute("href")).toBe(false);
  expect(toggle.getAttribute("aria-busy")).toBe("true");
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  expect(fireEvent.click(toggle)).toBe(false);
});

test("only a native Button accepts a pending prop", () => {
  expectTypeOf<ButtonProps<true>["pending"]>().toEqualTypeOf<undefined>();
  expectTypeOf<ButtonProps["pending"]>().toEqualTypeOf<boolean | undefined>();
});

test("keeps a nested slotted link inert and places the die inside it", () => {
  const { getByRole } = render(
    <Dialog>
      <DialogTrigger asChild loading>
        <Button asChild>
          <a
            href="/contact"
            onClick={() => {
              throw new Error("Link activated");
            }}
          >
            Contact
          </a>
        </Button>
      </DialogTrigger>
    </Dialog>
  );

  const link = getByRole("link");
  expect(link.hasAttribute("href")).toBe(false);
  expect(link.getAttribute("aria-disabled")).toBe("true");
  expect(link.querySelector("[data-button-loading-die]")).not.toBeNull();
  fireEvent.click(link);
});

test("disables a slotted input and renders the die beside it", () => {
  const { getByRole } = render(
    <Button asChild loading>
      <input type="button" value="Save" />
    </Button>
  );

  const input = getByRole("button", { name: "Save" });
  expect(input.hasAttribute("disabled")).toBe(true);
  expect(
    input.parentElement?.querySelector("[data-button-loading-die]")
  ).not.toBeNull();
});
