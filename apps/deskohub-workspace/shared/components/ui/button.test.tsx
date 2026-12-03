import { afterAll, afterEach, expect, expectTypeOf, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import type { ButtonProps } from "./button";

registerWorkspaceComponentTestEnv();

const { Button } = await import("./button");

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
    <Button loading onClick={onClick}>
      <svg aria-hidden="true" />
      {label}
    </Button>
  );
  const button = getByRole("button", { name: label });
  const contents = button.querySelector(".opacity-0");

  expect(contents?.textContent).toBe(label);
  expect(contents?.querySelector("svg")).not.toBeNull();
  expect(button.querySelector("span[aria-hidden] svg")).not.toBeNull();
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
  expect(link.querySelector("span[aria-hidden] svg")).not.toBeNull();

  rerender(
    <Button asChild>
      <a href="/en-US/contact">{name}</a>
    </Button>
  );
  expect(getByRole("link", { name }).getAttribute("href")).toBe(
    "/en-US/contact"
  );
});

test("only a native Button accepts a pending prop", () => {
  expectTypeOf<ButtonProps<true>["pending"]>().toEqualTypeOf<undefined>();
  expectTypeOf<ButtonProps["pending"]>().toEqualTypeOf<boolean | undefined>();
});
