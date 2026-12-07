// Censors errors under Node, as the Workspace server runs, and prints the
// result. V8 gives an error's `stack` an accessor where Bun gives it a data
// property. Node strips the modules' types; the hook adds the `.ts`
// extension their relative imports leave out.
import { registerHooks } from "node:module";

registerHooks({
  resolve: (specifier, context, nextResolve) =>
    nextResolve(
      context.parentURL?.endsWith(".ts") && /^\.\.?\//.test(specifier)
        ? `${specifier}.ts`
        : specifier,
      context
    ),
});

const { censorLogValue } = await import("../censorship.ts");

const nativeError = new Error("private-message");

let customGetterCalls = 0;
const customError = new Error("private-message");
Object.defineProperty(customError, "stack", {
  get: () => {
    customGetterCalls += 1;
    return "Error: private-message\n    at customFrame (file:///custom.js:1:1)";
  },
});

console.log(
  JSON.stringify({
    nativeStackIsAccessor:
      "get" in Object.getOwnPropertyDescriptor(nativeError, "stack"),
    native: censorLogValue(nativeError),
    custom: censorLogValue(customError),
    customGetterCalls,
  })
);
