import { expect, jest, test } from "bun:test";
import { previewAction } from "./preview-environment.test-utils";

const { previewRemovalRequest } = await import(
  new URL("./preview-removal-request.mjs", import.meta.url).href
);
const { deleteExpectingEmpty } = await previewAction("provider-read");

const removal = (
  recheck: () => Promise<unknown>,
  owned: () => Promise<unknown>
) => {
  const calls: string[] = [];
  const send = async (_url: string, { method }: RequestInit) => {
    if (method) calls.push(method);
    return Response.json({});
  };
  const request = previewRemovalRequest(send, owned, recheck);
  const controller = new AbortController();
  const attempt = (method = "DELETE") =>
    request("https://test.invalid/resource", {
      method,
      signal: controller.signal,
    });
  return { calls, controller, attempt };
};

test("pass provider reads through and forward only one approved deletion", async () => {
  const checks: string[] = [];
  const { attempt, calls } = removal(
    async () => {
      checks.push("approved");
      return true;
    },
    async () => {
      checks.push("owned");
      return true;
    }
  );
  await attempt("GET");
  await attempt();
  await attempt("GET");
  await expect(attempt()).rejects.toThrow();
  expect(checks).toEqual(["owned", "approved", "owned"]);
  expect(calls).toEqual(["GET", "DELETE", "GET"]);
});

test("canceling a pending recheck or losing ownership prevents a delete even with an injected transport", async () => {
  for (const fault of [
    "expired",
    "refused",
    "lost",
    "lost-late",
    "thrown",
    "truthy",
    "missing",
  ]) {
    let checked = false;
    const { attempt, calls, controller } = removal(
      async () => {
        checked = true;
        if (fault === "expired") controller.abort();
        if (fault === "thrown") throw new Error("unavailable");
        if (fault === "truthy") return "yes";
        return fault !== "refused";
      },
      async () => {
        if (fault === "missing") return "unknown";
        if (fault === "lost-late" && checked) return false;
        return fault !== "lost";
      }
    );
    await expect(attempt()).rejects.toThrow();
    await expect(attempt()).rejects.toThrow();
    expect(calls).toEqual([]);
  }
});

test("a concurrent request cannot share the same deletion approval", async () => {
  let original = true;
  const { calls, attempt } = removal(
    async () => {
      if (original) {
        original = false;
        await expect(attempt()).rejects.toThrow();
      }
      return true;
    },
    async () => true
  );
  await attempt();
  expect(calls).toEqual(["DELETE"]);
});

test("a deletion is sent only when its rechecks finish within the 15-second request limit", async () => {
  for (const waitMs of [14_999, 15_000]) {
    const calls: string[] = [];
    const request = previewRemovalRequest(
      async (_url: string, { method }: RequestInit) => {
        if (method) calls.push(method);
        return Response.json({});
      },
      async () => true,
      async () => {
        jest.advanceTimersByTime(waitMs);
        return true;
      }
    );
    const deletion = deleteExpectingEmpty(
      request,
      "synthetic-token",
      "https://test.invalid/resource",
      "uncertain"
    );
    if (waitMs < 15_000) {
      expect(await deletion).toBe(true);
      expect(calls).toEqual(["DELETE"]);
    } else {
      await expect(deletion).rejects.toThrow();
      expect(calls).toEqual([]);
    }
  }
});
