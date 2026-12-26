import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { KeptUpcomingAccess } from "./kept-upcoming-access";

beforeAll(() => {
  registerWorkspaceComponentTestEnv();
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterWorkspaceComponentTestEnv();
});

const page = (state: "upcoming" | "failed" | "answered") => (
  <KeptUpcomingAccess
    isUpcoming={state === "upcoming"}
    isReadFailure={state === "failed"}
  >
    <p>{state}</p>
  </KeptUpcomingAccess>
);

test("keeps the upcoming page through failed reads until a real answer", () => {
  const view = render(page("upcoming"));

  view.rerender(page("failed"));
  view.rerender(page("failed"));
  expect(view.container.textContent).toBe("upcoming");

  view.rerender(page("answered"));
  expect(view.container.textContent).toBe("answered");

  view.rerender(page("failed"));
  expect(view.container.textContent).toBe("failed");
});

test("shows a first read that failed", () => {
  expect(render(page("failed")).container.textContent).toBe("failed");
});
