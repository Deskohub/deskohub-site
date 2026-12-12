import { expect, test } from "bun:test";
import { createLaunchRestart } from "./launch-restart";

test("Expo only reloads after landing and releases the overlay if reload fails", async () => {
  const gate = createLaunchRestart();
  const events: string[] = [];
  const next = new Promise<void>((resolve) =>
    gate.subscribe(() => {
      if (gate.get()) resolve();
    })
  );
  const updates = gate.wrap({
    reloadAsync: async () => {
      events.push("reload");
      throw new Error("failed");
    },
  });
  const reload = updates.reloadAsync();
  await next;
  expect(events).toEqual([]);
  gate.get()?.();
  await expect(reload).rejects.toThrow();
  expect(events).toEqual(["reload"]);
  expect(gate.get()).toBeUndefined();
});

test("a successful reload holds the landed mark until the runtime is replaced", async () => {
  const gate = createLaunchRestart();
  const updates = gate.wrap({ reloadAsync: async () => undefined });
  gate.subscribe(() => gate.get()?.());
  await updates.reloadAsync();
  expect(gate.get()).toBeDefined();
});
