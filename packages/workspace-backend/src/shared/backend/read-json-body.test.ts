import { describe, expect, test } from "bun:test";
import { Effect, Exit, Option } from "effect";
import { readJsonBody } from "./read-json-body";

const read = (body: BodyInit) =>
  Effect.runPromiseExit(
    readJsonBody(
      new Request("https://workspace.test/", { method: "POST", body })
    )
  );

describe("readJsonBody", () => {
  test.each([
    '{"order":"a","amounts":[1,2.5],"note":null,"paid":true}',
    "null",
    // Too large to be finite, which `JSON.parse` reads as infinity.
    '{"order":"a","extra":1e400,"nested":[-1e400]}',
    '{"__proto__":{"order":"a"}}',
  ])("reads %s as JSON.parse does", async (body) => {
    expect(await read(body)).toEqual(
      Exit.succeed(Option.some(JSON.parse(body)))
    );
  });

  test.each(["", " ", "not json", '{"order":', "NaN", "Infinity"])(
    "finds no JSON in %p",
    async (body) => {
      expect(await read(body)).toEqual(Exit.succeed(Option.none()));
    }
  );

  test("fails when the body doesn't arrive, rather than finding no JSON", async () => {
    const cutOff = new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode('{"order":'));
        controller.error(new Error("connection reset"));
      },
    });

    expect(Exit.isFailure(await read(cutOff))).toBe(true);
  });
});
