import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect, Exit } from "effect";
import {
  automationPlannerPath,
  resolveAutomationPlanner,
  tickAutomationPlanner,
} from "./automation-planner";

const syntheticToken = "synthetic-google-id-token";
const schedulerOrigin =
  "https://g-0123456789abcdef---workspace-scheduler-nightly-759037106024.europe-west1.run.app";
const invoker = [
  "workspace-nightly-invoker",
  "deskohub-workspace-sandbox.iam.gserviceaccount.com",
].join("@");
const environment = {
  WORKSPACE_E2E_AUTOMATION_SCHEDULER_ORIGIN: schedulerOrigin,
  WORKSPACE_E2E_AUTOMATION_INVOKER: invoker,
};

const recordingFetch = (respond: () => Promise<Response>) => {
  const requests: { readonly headers: Headers; readonly url: string }[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      requests.push({ headers: new Headers(init?.headers), url: String(url) });
      return respond();
    },
    {
      preconnect: () => {
        throw new Error("Unexpected automation planner preconnect");
      },
    }
  );
  return { fetch, requests };
};

const tick = (fetch: typeof globalThis.fetch) =>
  Effect.runPromiseExit(
    tickAutomationPlanner({
      target: resolveAutomationPlanner(environment),
      identityToken: async (account) => {
        expect(account).toBe(invoker);
        return syntheticToken;
      },
      fetch,
      timeoutMs: 1_000,
    })
  );

const failureMessage = <A, E>(exit: Exit.Exit<A, E>) =>
  JSON.stringify(Exit.isFailure(exit) ? exit.cause : undefined);

test.each([
  undefined,
  "https://workspace-scheduler-nightly-759037106024.europe-west1.run.app",
  `${schedulerOrigin}.example.org`,
])(
  "rejects a scheduler origin outside a tagged nightly sandbox revision (%s)",
  (origin) => {
    expect(() =>
      resolveAutomationPlanner({
        ...environment,
        WORKSPACE_E2E_AUTOMATION_SCHEDULER_ORIGIN: origin,
      })
    ).toThrow();
  }
);

test("rejects an invoker outside the sandbox nightly accounts", () => {
  expect(() =>
    resolveAutomationPlanner({
      ...environment,
      WORKSPACE_E2E_AUTOMATION_INVOKER: testEmailAddress("worker"),
    })
  ).toThrow();
});

test("calls the tagged scheduler with Google auth and no Vercel bypass", async () => {
  const { fetch, requests } = recordingFetch(
    async () => new Response("{}", { status: 200 })
  );

  const exit = await tick(fetch);

  expect(Exit.isSuccess(exit)).toBe(true);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe(`${schedulerOrigin}${automationPlannerPath}`);
  expect(requests[0]?.headers.get("authorization")).toBe(
    `Bearer ${syntheticToken}`
  );
  expect(requests[0]?.headers.has("x-vercel-protection-bypass")).toBe(false);
});

test("reports a refused tick by status alone", async () => {
  const { fetch } = recordingFetch(
    async () => new Response("Unauthorized", { status: 401 })
  );

  const exit = await tick(fetch);

  expect(Exit.isFailure(exit)).toBe(true);
  expect(failureMessage(exit)).toContain("401");
  expect(failureMessage(exit)).not.toContain(syntheticToken);
});

test("keeps the token out of a failed request's error", async () => {
  const { fetch } = recordingFetch(async () => {
    throw new Error(`fetch failed: authorization: Bearer ${syntheticToken}`);
  });

  const exit = await tick(fetch);

  expect(Exit.isFailure(exit)).toBe(true);
  expect(failureMessage(exit)).not.toContain(syntheticToken);
});
