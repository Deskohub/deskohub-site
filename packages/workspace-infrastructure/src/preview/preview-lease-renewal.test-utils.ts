import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import type {
  SyntheticCall,
  SyntheticStorage,
} from "./preview-registry-state.test-utils";

export const storageGate = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { opened: promise, open: resolve };
};
export const isStageListing = (call: SyntheticCall) =>
  call.method === "GET" && call.url.searchParams.has("prefix");

export const renewalOutcomes = [
  "renewed",
  "conflict",
  "unavailable",
  "replaced",
] as const;
type Outcome = (typeof renewalOutcomes)[number];

// Hold the engine's first scheduled renewal open while the caller tries
// to prove ownership. The test clock must also cover the original lease.
export const checkDuringRenewal = <E>(
  storage: SyntheticStorage,
  leaseKey: string,
  outcome: Outcome,
  verify: Effect.Effect<boolean, E>
) =>
  Effect.gen(function* () {
    const started = storageGate();
    const release = storageGate();
    const before = storage.objects.get(leaseKey)?.generation;
    if (!before) throw new Error("Expected an acquired preview lease");
    const offset = storage.calls.length;
    let exchanged = false;
    storage.intercept(async (call) => {
      if (
        call.method === "POST" &&
        call.url.searchParams.get("name") === leaseKey
      ) {
        started.open();
        await release.opened;
        if (outcome === "conflict") return new Response(null, { status: 412 });
        if (outcome === "unavailable")
          return new Response(null, { status: 503 });
        exchanged = true;
      }
      if (exchanged && outcome === "replaced" && isStageListing(call)) {
        exchanged = false;
        storage.put(
          leaseKey,
          JSON.stringify({ token: "other", expiresAt: Date.now() + 60_000 })
        );
      }
      return undefined;
    });
    const tick = yield* Effect.forkChild(TestClock.adjust("20 seconds"));
    yield* Effect.promise(() => started.opened);
    const check = yield* Effect.forkChild(verify, { startImmediately: true });
    const settled = check.pollUnsafe() !== undefined;
    const listed = storage.calls.slice(offset).some(isStageListing);
    release.open();
    const confirmed = yield* Fiber.join(check);
    yield* Fiber.join(tick);
    storage.intercept(undefined);
    const calls = storage.calls.slice(offset);
    const written = outcome === "renewed" || outcome === "replaced";
    const changes = calls.filter((call) => call.method !== "GET");
    expect(settled).toBe(false);
    expect(listed).toBe(false);
    expect(
      changes.map(({ method, url }) => [
        method,
        url.searchParams.get("name"),
        url.searchParams.get("ifGenerationMatch"),
      ])
    ).toEqual([["POST", leaseKey, before]]);
    expect(storage.objects.get(leaseKey)?.generation !== before).toBe(written);
    expect(calls.some(isStageListing)).toBe(written);
    expect(confirmed).toBe(outcome === "renewed");
    return confirmed;
  });
