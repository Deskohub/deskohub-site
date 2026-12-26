import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import { workspaceCacheTags } from "@deskohub/workspace-rpc";
import { Effect, Exit } from "effect";

type Refresh =
  | { readonly updateTag: string }
  | {
      readonly revalidateTag: string;
      readonly profile: "max" | { readonly expire: number };
    };

const refreshes: Refresh[] = [];
let refusal: Error | undefined;
const record = (call: Refresh) => {
  refreshes.push(call);
  if (refusal) throw refusal;
};
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidateTag: (tag: string, profile: "max" | { readonly expire: number }) =>
    record({ revalidateTag: tag, profile }),
  updateTag: (tag: string) => record({ updateTag: tag }),
}));
const afterResponse: Array<() => Promise<void>> = [];
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: (callback: () => Promise<void>) => afterResponse.push(callback),
}));

const {
  expireInvalidatedTags,
  expireInvalidatedTagsNow,
  revalidateInvalidatedTagsAfterResponse,
  updateInvalidatedTags,
} = await import("./cache-invalidation");

const { reservations, reservationRecords } = workspaceCacheTags;
const answer = {
  result: { status: "saved" },
  invalidated: [reservations, reservationRecords],
};
const unchanged = { result: answer.result, invalidated: [] };

const now = [
  {
    timing: "a Server Action's",
    refresh: updateInvalidatedTags<typeof answer.result>,
    calls: [{ updateTag: reservations }, { updateTag: reservationRecords }],
  },
  {
    timing: "a best-effort",
    refresh: expireInvalidatedTags<typeof answer.result>,
    calls: [
      { revalidateTag: reservations, profile: { expire: 1 } },
      { revalidateTag: reservationRecords, profile: { expire: 1 } },
    ],
  },
  {
    timing: "a webhook's",
    refresh: expireInvalidatedTagsNow<typeof answer.result>,
    calls: [
      { revalidateTag: reservations, profile: { expire: 0 } },
      { revalidateTag: reservationRecords, profile: { expire: 0 } },
    ],
  },
] as const;

beforeEach(() => {
  refreshes.length = 0;
  afterResponse.length = 0;
  refusal = undefined;
});

test.each(now)(
  "refreshes $timing tags before handing on its result",
  async ({ refresh, calls }) => {
    expect(await Effect.runPromise(refresh(answer))).toBe(answer.result);
    expect(refreshes).toEqual([...calls]);
    expect(afterResponse).toHaveLength(0);
  }
);

const runAfterResponse = async () => {
  for (const callback of afterResponse) await callback();
};

test("refreshes a page read's tags only after its response", async () => {
  expect(
    await Effect.runPromise(
      revalidateInvalidatedTagsAfterResponse(Effect.succeed(answer))
    )
  ).toBe(answer.result);
  expect(refreshes).toEqual([]);

  await runAfterResponse();
  expect(refreshes).toEqual([
    { revalidateTag: reservations, profile: "max" },
    { revalidateTag: reservationRecords, profile: "max" },
  ]);
});

test("registers a page read's refresh before the read answers", async () => {
  const read = Promise.withResolvers<typeof answer>();
  const page = Effect.runPromise(
    revalidateInvalidatedTagsAfterResponse(Effect.promise(() => read.promise))
  );
  // The visitor leaves, so Next runs what was registered by then.
  const left = runAfterResponse();
  read.resolve(answer);

  await Promise.all([page, left]);
  expect(refreshes).toHaveLength(2);
});

test("refreshes nothing when a page read answers no stale tags", async () => {
  expect(
    await Effect.runPromise(
      revalidateInvalidatedTagsAfterResponse(Effect.succeed(unchanged))
    )
  ).toBe(answer.result);
  await runAfterResponse();
  expect(refreshes).toEqual([]);
});

test("finishes the response's work when a page read fails", async () => {
  const exit = await Effect.runPromiseExit(
    revalidateInvalidatedTagsAfterResponse(Effect.fail("unavailable"))
  );
  expect(exit).toEqual(Exit.fail("unavailable"));
  await runAfterResponse();
  expect(refreshes).toEqual([]);
});

test.each(now)(
  "refreshes nothing when $timing answer staled nothing",
  async ({ refresh }) => {
    expect(await Effect.runPromise(refresh(unchanged))).toBe(answer.result);
    expect(refreshes).toEqual([]);
    expect(afterResponse).toHaveLength(0);
  }
);

test("keeps the result when Next refuses a best-effort refresh", async () => {
  refusal = new Error("Route rendered outside a request");

  expect(await Effect.runPromise(expireInvalidatedTags(answer))).toBe(
    answer.result
  );
  expect(refreshes).toHaveLength(2);
});

test.each([
  { timing: "an action's", refresh: updateInvalidatedTags },
  { timing: "a webhook's", refresh: expireInvalidatedTagsNow },
])("never hides that Next refused $timing refresh", async ({ refresh }) => {
  refusal = new Error("Called outside a request");

  const exit = await Effect.runPromiseExit(refresh(answer));
  expect(Exit.hasDies(exit)).toBe(true);
});
