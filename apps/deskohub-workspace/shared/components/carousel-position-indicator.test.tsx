import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { CarouselPositionIndicator } from "./carousel-position-indicator";

beforeAll(registerWorkspaceComponentTestEnv);
afterEach(cleanup);
afterAll(unregisterWorkspaceComponentTestEnv);

const backgrounds = (element: Element | null | undefined) =>
  (element?.className ?? "")
    .split(/\s+/)
    .filter((name) => name.startsWith("bg-"));

// Two backgrounds on one dot leave the colour to the stylesheet's order.
test.each(["light", "navy"] as const)(
  "gives only the current photo's %s dot the orange background",
  (variant) => {
    const view = render(
      <CarouselPositionIndicator
        activeIndex={1}
        count={3}
        getLabel={(index) => `Photo ${index + 1}`}
        onSelect={() => {}}
        variant={variant}
      />
    );
    const dots = view.getAllByRole("button");

    expect(
      dots.map((dot) => dot.getAttribute("aria-current") === "true")
    ).toEqual([false, true, false]);
    expect(dots.map((dot) => backgrounds(dot.firstElementChild))).toEqual([
      [expect.not.stringMatching("bg-burned-orange")],
      ["bg-burned-orange"],
      [expect.not.stringMatching("bg-burned-orange")],
    ]);
  }
);
