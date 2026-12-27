import { expect, jest, test } from "bun:test";
import type { MemberProps } from "@alchemy.run/gcp/IAM";
import { InMemoryService } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { retireTogether } from "./preview-member-retirement";

const members = new Map(
  ["First", "Second"].map((id): [string, MemberProps] => [
    id,
    {
      kind: "pubsub.topic",
      name: "projects/synthetic-project/topics/synthetic-topic",
      role: "roles/pubsub.publisher",
      member: `serviceAccount:synthetic-${id}`,
    },
  ])
);

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

// Every member waits for the others to record their markers.
for (const [timing, waitMs] of [
  ["just within", 29_999],
  ["at", 30_000],
] as const) {
  const allowed = waitMs < 30_000;
  test(`a sibling's marker arriving ${timing} the limit ${allowed ? "still allows" : "stops"} the one shared policy change`, async () => {
    let changes = 0;
    const removal = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* InMemoryService();
        return yield* retireTogether(
          members,
          {
            ...store,
            ownsRemoval: () => Effect.succeed(true),
            confirmRemoval: () => Effect.succeed(true),
            confirmed: () => undefined,
          },
          async (held) => {
            if (!(await held())) return;
            changes++;
            return "AQI=";
          }
        );
      })
    );
    const remove = (id: string) => {
      const props = members.get(id);
      if (!props) throw new Error("Missing member fixture");
      return Effect.runPromiseExit(
        removal.remove({
          id,
          fqn: id,
          instanceId: id,
          olds: props,
          output: props,
          bindings: [],
          session: { note: () => Effect.void },
        })
      );
    };
    const first = remove("First");
    await settle();
    jest.advanceTimersByTime(waitMs);
    await settle();
    const exits = await Promise.all([first, remove("Second")]);
    expect(exits.map(Exit.isSuccess)).toEqual([allowed, allowed]);
    expect(changes).toBe(allowed ? 1 : 0);
    expect(removal.policyEtag()).toBe(allowed ? "AQI=" : undefined);
  });
}
