import { expect, test } from "bun:test";
import { appLocales } from "./app-locale";
import { m } from "./messages";
import { m as compiledMessages } from "./paraglide/messages.js";

type AnyMessage = (inputs: object, options: object) => string;

// Enough input for every message: numbers fill plurals and plain text alike.
const inputs = new Proxy({}, { get: () => 3 });

test.each([...appLocales])(
  "reads every %s message as Paraglide's index does",
  (locale) => {
    const keys = Object.keys(compiledMessages) as (keyof typeof m)[];
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      const read = m[key] as unknown as AnyMessage;
      const compiled = compiledMessages[key] as unknown as AnyMessage;
      expect({ key, text: read(inputs, { locale }) }).toEqual({
        key,
        text: compiled(inputs, { locale }),
      });
    }
  }
);

test("a message keeps its identity between reads", () => {
  expect(m.account_cancel).toBe(m.account_cancel);
});

// The index imports every locale, which would put them all in the web app's
// first download again.
test("the module loads no compiled messages itself", async () => {
  const source = await Bun.file(
    new URL("./messages.ts", import.meta.url)
  ).text();
  const imported = new Bun.Transpiler({ loader: "ts" })
    .scanImports(source)
    .map(({ path }) => path);
  expect(imported).toEqual(["./message-catalogs"]);
});
