import { expect, mock, test } from "bun:test";

const initBotId = mock(
  (_options: {
    readonly protect: ReadonlyArray<{
      readonly path: string;
      readonly method: string;
    }>;
  }) => undefined
);
mock.module("botid/client/core", () => ({ initBotId }));

mock.module("./client-env", () => ({
  getClientEnv: () => ({ NEXT_PUBLIC_VERCEL_ENV: "production" }),
}));

mock.module("./features/passes/entry-pack-gift-sign-in.browser", () => ({
  isEntryPackGiftSignInDocument: () => false,
  prepareEntryPackGiftSignInDocument: () => undefined,
}));

await import("./instrumentation-client");

test("protects every reservation form route including Team Table in production", () => {
  expect(initBotId).toHaveBeenCalledTimes(1);
  const [options] = initBotId.mock.calls[0] ?? [];
  expect(options?.protect).toContainEqual({
    path: "/*/reservation/cowork",
    method: "POST",
  });
  expect(options?.protect).toContainEqual({
    path: "/*/reservation/meeting-room",
    method: "POST",
  });
  expect(options?.protect).toContainEqual({
    path: "/*/reservation/office",
    method: "POST",
  });
  expect(options?.protect).toContainEqual({
    path: "/*/reservation/table",
    method: "POST",
  });
});
