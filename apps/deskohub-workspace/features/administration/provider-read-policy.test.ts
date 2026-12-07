import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { redirect } from "next/navigation";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import {
  degradeProviderRead,
  recoverProviderRead,
} from "./provider-read-policy";

// The redirect error, as `redirect` throws it.
const redirectError = Result.merge(Result.try(() => redirect("/target")));

// A provider failure whose cause chain carries Next.js control flow, as a
// Dotypos wire failure over a Next-patched fetch would.
const failedRead = Effect.fail(
  new Error("Dotypos read failed", { cause: redirectError })
);

const degradedRead = failedRead.pipe(
  Effect.catch(
    recoverProviderRead(
      degradeProviderRead,
      { message: "Details unavailable", source: "customer-details" },
      "fallback"
    )
  )
);

describe("recoverProviderRead", () => {
  test("recovers every failure outside a host with control flow", async () => {
    await expect(Effect.runPromise(degradedRead)).resolves.toBe("fallback");
  });

  test("passes Next.js control flow in the cause through a Workspace run", async () => {
    await expect(
      runWorkspaceEffect("test.provider-read")(degradedRead)
    ).rejects.toMatchObject({
      digest: expect.stringContaining("NEXT_REDIRECT"),
    });
  });

  test("still recovers a cause without control flow in a Workspace run", async () => {
    await expect(
      runWorkspaceEffect("test.provider-read")(
        Effect.fail(new Error("Dotypos read failed")).pipe(
          Effect.catch(
            recoverProviderRead(
              degradeProviderRead,
              { message: "Details unavailable", source: "customer-details" },
              "fallback"
            )
          )
        )
      )
    ).resolves.toBe("fallback");
  });
});
