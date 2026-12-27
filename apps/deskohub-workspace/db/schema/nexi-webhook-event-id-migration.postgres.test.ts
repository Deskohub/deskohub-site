import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { NexiWebhookEventIdSchema } from "@deskohub/nexi";
import { WebhookEventRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/webhook-event.repository";
import { Effect } from "effect";
import {
  createWorkspacePostgresSuiteDatabase,
  type WorkspacePostgresTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const mirrored = await createWorkspacePostgresSuiteDatabase(
  "webhook_event_id_mirror"
);
const withoutOldColumn = await createWorkspacePostgresSuiteDatabase(
  "webhook_event_id_dropped"
);
await withoutOldColumn?.pool.query(`
  drop function mirror_nexi_webhook_event_id() cascade;
  alter table webhook_events drop column event_id;
`);

afterAll(async () => {
  await Promise.all([mirrored?.close(), withoutOldColumn?.close()]);
});

const receivedAt = Temporal.Instant.from("2027-03-01T08:00:00Z");
const newEventId = () =>
  NexiWebhookEventIdSchema.make(`nexi-event-${crypto.randomUUID()}`);

const runWithRepository = <A, E>(
  database: WorkspacePostgresTestDatabase,
  operation: (
    repository: typeof WebhookEventRepository.Service
  ) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    Effect.flatMap(WebhookEventRepository, operation).pipe(
      Effect.provide(WebhookEventRepository.Default),
      Effect.provide(database.layer)
    )
  );

/** Stores a Nexi notification as the previous release does. */
const insertAsPreviousRelease = (
  database: WorkspacePostgresTestDatabase,
  eventId: string
) =>
  database.pool.query(
    `insert into webhook_events
       (id, provider, provider_event_id, event_id, received_at, state)
     values (uuid_generate_v7()::text, 'nexi', $1, default, $2, 'received')
     on conflict (provider, provider_event_id) do nothing
     returning event_id`,
    [eventId, receivedAt.toString()]
  );

/** Stores a Nexi notification as releases before provider event IDs do. */
const insertAsOlderRelease = (
  database: WorkspacePostgresTestDatabase,
  eventId: string
) =>
  database.pool.query(
    `insert into webhook_events (id, provider, event_id, received_at, state)
     values (uuid_generate_v7()::text, 'nexi', $1, $2, 'received')
     on conflict (event_id) do nothing
     returning provider_event_id`,
    [eventId, receivedAt.toString()]
  );

describe.skipIf(!mirrored || !withoutOldColumn)(
  "Nexi webhook event IDs across releases",
  () => {
    test.each([
      ["with the old column", () => mirrored],
      ["without the old column", () => withoutOldColumn],
    ])("stores, deduplicates and settles notifications %s", async (_, get) => {
      const database = get();
      assert(database);
      const eventId = newEventId();
      const identity = { type: "eventId", provider: "nexi", eventId } as const;
      const deliver = () =>
        runWithRepository(database, (repository) =>
          repository.insertReceived({ provider: "nexi", eventId, receivedAt })
        );

      const first = await deliver();
      const repeated = await deliver();
      await runWithRepository(database, (repository) =>
        repository.markProcessed({ ...identity, processedAt: receivedAt })
      );
      const claim = await runWithRepository(database, (repository) =>
        repository.claimRetry(identity)
      );

      expect(first.status).toBe("inserted");
      expect(repeated).toEqual({ status: "duplicate", event: first.event });
      expect(claim).toBe("processed");
    });

    test("shares notifications with older releases in both directions", async () => {
      assert(mirrored);
      const own = newEventId();
      const previous = newEventId();
      const older = newEventId();
      const deliver = (eventId: ReturnType<typeof newEventId>) =>
        runWithRepository(mirrored, (repository) =>
          repository.insertReceived({ provider: "nexi", eventId, receivedAt })
        );

      await deliver(own);
      expect((await insertAsPreviousRelease(mirrored, own)).rows).toEqual([]);
      expect((await insertAsOlderRelease(mirrored, own)).rows).toEqual([]);

      expect((await insertAsPreviousRelease(mirrored, previous)).rows).toEqual([
        { event_id: previous },
      ]);
      expect((await deliver(previous)).status).toBe("duplicate");

      expect((await insertAsOlderRelease(mirrored, older)).rows).toEqual([
        { provider_event_id: older },
      ]);
      expect((await deliver(older)).status).toBe("duplicate");
    });
  }
);
