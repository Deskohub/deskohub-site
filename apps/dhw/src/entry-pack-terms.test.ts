import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Layer } from "effect";
import { DhwConfig } from "./config/dhw-config.service";
import { readEntryPackTerms } from "./entry-pack-terms";
import { servePublicApi } from "./testing/public-api-server";

const read = (workspace: string, timeout = "1 second") =>
  readEntryPackTerms.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(DhwConfig, {
          baseUrl: new URL(workspace),
          requestHeaders: {},
          isCi: false,
          stateDirectory: "/nonexistent/dhw-entry-pack-terms-test",
          updateChecksDisabled: true,
        }),
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ DHW_PUBLIC_API_TIMEOUT: timeout })
        )
      )
    ),
    Effect.runPromise
  );

const readAnswer = async (entry_pack_terms?: string) => {
  using server = servePublicApi({
    offerings: entry_pack_terms === undefined ? {} : { entry_pack_terms },
  });
  return await read(server.workspace);
};

test.each([
  ["nothing", ""],
  ["only spaces", "  "],
  ["only international spaces", "\u00a0\u202f"],
  ["only invisible characters", "\u200b\u2060"],
  [
    "text with a terminal escape and a carriage return",
    "sample\u001b[2K\rsecond line",
  ],
  ["text with a line break", "first\nsecond"],
  ["text with DEL", "sample\u007f"],
  ["text with a C1 control", "sample\u009b2K"],
  ["an invisible letter", "\u3164"],
  ["text with a zero-width space", "sam\u200bple"],
  ["text with a soft hyphen", "sam\u00adple"],
  ["text with reversed digits", "Coffee \u202e05\u202c CZK"],
  ["text with an isolated direction", "Coffee \u206705\u2069 CZK"],
  ["text with right-to-left letters", "Coffee \u05d0 05 CZK"],
])("an answer of %s counts as not available", async (_, terms) => {
  expect(await readAnswer(terms)).toBe(await readAnswer());
});

test.each([
  "Coffee costs 50\u00a0CZK a day.",
  "Káva stojí 1\u202f050\u00a0Kč.",
  "Coffee – the day’s first – costs €2.",
])("terms keep their international spacing: %s", async (terms) => {
  expect(await readAnswer(terms)).toBe(terms);
});

test.each(["soon", "0 seconds", "-1 seconds", "Infinity"])(
  "a time limit of %s still gives a prompt Workspace time to answer",
  async (timeout) => {
    using server = servePublicApi({
      offerings: { entry_pack_terms: "Coffee costs 50 CZK." },
    });
    expect(await read(server.workspace, timeout)).toBe("Coffee costs 50 CZK.");
  }
);

// This process outlives the read, so only the read itself can close the connection.
test.each(["server/discover", "initialize", "tools/call"])(
  "a Workspace that never answers %s loses the connection when the read gives up",
  async (held) => {
    using server = servePublicApi({ held });
    expect(await read(server.workspace)).toBe(await readAnswer());
    await server.heldReceived;
    await server.heldClosed;
  },
  10_000
);
