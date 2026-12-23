import { describe, expect, mock, test } from "bun:test";
import { settleUnclearAction } from "./settle-unclear-action";

type Answer = {
  readonly data?: { readonly status: "changed" };
  readonly serverError?: string;
  readonly validationErrors?: { readonly formErrors: string[] };
};

const settle = async (
  answer: () => Promise<Answer>,
  readBack = mock(() => Promise.resolve({ status: "read-back" as const }))
) => {
  const change = mock((_input: undefined) => answer());
  const result = await settleUnclearAction(change, readBack)(undefined);
  expect(change).toHaveBeenCalledTimes(1);
  return { result, readBack };
};

describe("settleUnclearAction", () => {
  test.each<Answer>([
    { data: { status: "changed" } },
    { validationErrors: { formErrors: ["invalid"] } },
  ])("passes a clear answer through without reading back", async (answer) => {
    const { result, readBack } = await settle(() => Promise.resolve(answer));

    expect(result).toEqual(answer);
    expect(readBack).not.toHaveBeenCalled();
  });

  test.each([
    ["server error", () => Promise.resolve({ serverError: "unavailable" })],
    ["lost request", () => Promise.reject(new Error("synthetic network loss"))],
  ])("answers a %s with what is read back", async (_name, answer) => {
    const { result } = await settle(answer);

    expect(result).toEqual({ data: { status: "read-back" } });
  });

  test("stays unconfirmed when the state can't be read back", async () => {
    const { result } = await settle(
      () => Promise.reject(new Error("synthetic network loss")),
      mock(() => Promise.reject(new Error("still offline")))
    );

    expect(result).toEqual({ data: { status: "unconfirmed" } });
  });
});
