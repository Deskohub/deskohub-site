import { expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { externalImagesOnly } from "./preview-image-runtime";

test("the external-image runtime refuses a build before starting Docker", async () => {
  const build = Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner;
    return yield* spawner.spawn(
      ChildProcess.make("docker", ["build", "/dev/null/preview"])
    );
  });
  const result = await Effect.runPromiseExit(
    build.pipe(Effect.provide(externalImagesOnly), Effect.scoped)
  );
  if (!Exit.isFailure(result)) throw new Error("Preview build accepted");
  expect(Cause.squash(result.cause)).toBe("Preview image build refused");
});
