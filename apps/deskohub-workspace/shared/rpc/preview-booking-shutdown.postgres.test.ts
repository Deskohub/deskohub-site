import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import * as bookingBackend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import {
  previewPublishingGrants,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { Effect } from "effect";
import {
  type BookingDrain,
  fulfillPaidBooking,
  verifyPaidBookingState,
  verifySiblingUntouched,
} from "./preview-booking-delivery.test-utils";
import {
  closePreviewApi,
  closingOptions,
  expectBookingRefused,
  installedGrants,
  payForOpenSpace,
  providerQueues,
  readBookingRecords,
  readInstalledOffer,
  readQueuedBooking,
  retirePreviewQueue,
  withdrawPreviewFrontend,
} from "./preview-booking-shutdown.test-utils";
import { withClosingCustomers } from "./preview-customer-pair.test-utils";
import { withPreviewFrontendSession } from "./preview-frontend-request.server";
import { PreviewBackendUnavailable } from "./workspace-backend-preview.server";

const draining = { state: "wait", reason: "queue-draining" };

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Closing a preview with a paid booking still queued",
  () => {
    test.each(["web", "native", "pwa"] as const)(
      "a paid %s booking is confirmed once after its preview stops taking requests",
      (platform) =>
        withClosingCustomers(bookingBackend, async (customers) => {
          const { pair, one, two, firstSuite, secondSuite, withFrontend } =
            customers;
          const { tasks, expected } = one;
          if (!tasks || !two.tasks)
            throw new Error("Expected preview task publication.");
          const siblingTasks = two.tasks;
          const cache = await import(
            "@/app/api/internal/cache-invalidations/route"
          );
          const options = closingOptions(pair.first.run);
          const { writes } = pair.mock;
          const initialWrites = writes.length;
          const grants = installedGrants(customers, expected);
          const siblingGrants = installedGrants(customers, two.expected);
          const siblingPolicies = siblingGrants.snapshot();
          const queues = providerQueues(customers, expected);
          const allPublishers = previewPublishingGrants.map(() => true);
          const published = {
            frontend: true,
            api: true,
            worker: true,
            publishers: allPublishers,
          };
          expect(grants.read()).toEqual(published);
          expect(siblingGrants.read()).toEqual(published);

          // The drain review must see the backlog, and change nothing.
          const expectDraining = async () => {
            const before = writes.length;
            expect(await retirePreviewQueue(options)).toMatchObject(draining);
            expect(writes).toHaveLength(before);
          };
          const siblingServes = () =>
            withFrontend(two, (frontend) =>
              readInstalledOffer(customers, "second", frontend)
            );

          const closedOrderId = await withFrontend(one, (frontend) =>
            Effect.promise(async () => {
              const { active, session, world, origin } = frontend;
              const closeToBookings = ({
                booking,
                offer,
              }: Effect.Success<ReturnType<typeof payForOpenSpace>>) =>
                Effect.runPromise(
                  Effect.gen(function* () {
                    // Neither the confirmation nor the later hold check has run.
                    expect(queues.waiting()).toBe(2);

                    expect(
                      yield* Effect.promise(() =>
                        withdrawPreviewFrontend(options)
                      )
                    ).toEqual({ state: "frontend-withdrawn" });
                    expect(grants.read()).toEqual({
                      ...published,
                      frontend: false,
                    });
                    // A new instance can read its record but gets no API identity.
                    yield* Effect.promise(() =>
                      withFrontend(one, (cold) =>
                        Effect.gen(function* () {
                          expect(
                            yield* readQueuedBooking(
                              customers,
                              "first",
                              cold.active,
                              booking
                            ).pipe(Effect.flip)
                          ).toBeInstanceOf(PreviewBackendUnavailable);
                          expect(cold.world.issued()).toBe(0);
                          expect(cold.world.envelopes).toEqual([]);
                        })
                      )
                    );
                    // The running website keeps using the ID it already holds.
                    const issued = world.issued();
                    yield* readQueuedBooking(
                      customers,
                      "first",
                      session,
                      booking
                    );
                    expect(world.issued()).toBe(issued);
                    yield* Effect.promise(expectDraining);

                    expect(
                      yield* Effect.promise(() => closePreviewApi(options))
                    ).toEqual({ state: "api-closed" });
                    expect(grants.read()).toEqual({
                      ...published,
                      frontend: false,
                      api: false,
                    });
                    const records = yield* Effect.promise(() =>
                      readBookingRecords(firstSuite.database)
                    );
                    const queued = {
                      submitted: tasks.submitted.length,
                      duplicates: tasks.duplicates.length,
                      tokens: tasks.tokens.length,
                    };
                    yield* expectBookingRefused(
                      customers,
                      booking,
                      offer,
                      frontend
                    );
                    expect(
                      yield* Effect.promise(() =>
                        readBookingRecords(firstSuite.database)
                      )
                    ).toEqual(records);
                    expect(customers.firstDotypos.reservations.size).toBe(1);
                    expect({
                      submitted: tasks.submitted.length,
                      duplicates: tasks.duplicates.length,
                      tokens: tasks.tokens.length,
                    }).toEqual(queued);
                    expect(queued.submitted).toBe(0);
                    expect(queues.waiting()).toBe(2);
                    yield* Effect.promise(expectDraining);
                    yield* Effect.promise(siblingServes);
                  })
                );

              const book = async () => {
                const purchase = await Effect.runPromise(
                  payForOpenSpace(customers, "first", platform, frontend)
                );
                const paid = await verifyPaidBookingState({
                  database: firstSuite.database,
                  booking: purchase.booking,
                  authorAccountId: customers.firstCustomer.accountId,
                  dotyposCustomerId: customers.firstBookingCustomerId,
                  tableId: customers.firstDotypos.tableId,
                  dotypos: customers.firstDotypos,
                });
                return { paid, close: () => closeToBookings(purchase) };
              };
              const drain: BookingDrain = {
                queues: customers.queues,
                book,
                settled: async (task, next) => {
                  // Only the publisher grants still admit follow-up work.
                  if (next) expect(queues.waiting()).toBe(3);
                  queues.remove(task);
                  if (queues.waiting() > 0) await expectDraining();
                },
              };
              const { orderId } = await fulfillPaidBooking(
                pair,
                drain,
                firstSuite.database,
                origin,
                customers.secondBinding.deployment.origin,
                customers.firstBookingContact.email,
                {
                  signer: customers.signer,
                  send: (request) =>
                    withPreviewFrontendSession(active, request, () =>
                      cache.POST(request)
                    ),
                },
                {
                  first: customers.firstProviders,
                  second: customers.secondProviders,
                }
              );
              expect(world.expiry.calls).toEqual([
                "tag:workspace-reservation-records",
              ]);
              expect(queues.waiting()).toBe(0);
              expect(grants.read()).toEqual({
                ...published,
                frontend: false,
                api: false,
              });

              return orderId;
            })
          );

          // The other PR saw none of this and still takes a paid booking.
          await verifySiblingUntouched({
            database: secondSuite.database,
            dotypos: customers.secondDotypos,
            tasks: siblingTasks,
          });
          const siblingBooking = await withFrontend(two, (frontend) =>
            payForOpenSpace(customers, "second", platform, frontend)
          );
          await verifyPaidBookingState({
            database: secondSuite.database,
            booking: siblingBooking.booking,
            authorAccountId: customers.secondCustomer.accountId,
            dotyposCustomerId: customers.firstBookingCustomerId,
            tableId: customers.secondDotypos.tableId,
            dotypos: customers.secondDotypos,
          });
          const otherQueues = providerQueues(customers, two.expected);
          expect(otherQueues.waiting()).toBe(2);
          const pending = await readBookingRecords(secondSuite.database);

          // The sibling still has a paid order in its queues. It cannot delay
          // this preview's drain, and its own publish grants must not change.
          for (const topic of previewQueueTopics) {
            expect(await retirePreviewQueue(options)).toEqual({
              state: "enqueue-revoked",
              topic,
            });
          }
          expect(grants.read()).toEqual({
            frontend: false,
            api: false,
            worker: true,
            publishers: allPublishers.map(() => false),
          });
          expect(await retirePreviewQueue(options)).toMatchObject({
            state: "observed",
            queues: "no-pending-tasks",
            queueGrants: "absent",
          });
          const replays = queues.replays();
          expect(replays.map((entry) => entry.publisher)).toEqual([
            "api",
            "api",
            "worker",
          ]);
          for (const retry of [...replays]) {
            expect((await retry.send()).status).toBe(403);
          }
          expect(queues.waiting()).toBe(0);
          const [confirmed, ...others] = (
            await readBookingRecords(firstSuite.database)
          ).reservations;
          expect(others).toEqual([]);
          expect(confirmed).toMatchObject({
            id: closedOrderId,
            reservation: "confirmed",
            payment: "paid",
            fulfillment: "fulfilled",
          });
          expect(siblingGrants.snapshot()).toEqual(siblingPolicies);
          expect(otherQueues.replays()).toHaveLength(2);
          for (const replay of otherQueues.replays()) {
            // The sibling can submit, but a repeated task name is a duplicate.
            expect((await replay.send()).status).toBe(409);
          }
          expect(otherQueues.waiting()).toBe(2);
          expect(await readBookingRecords(secondSuite.database)).toEqual(
            pending
          );
          await withFrontend(two, ({ session }) =>
            readQueuedBooking(
              customers,
              "second",
              session,
              siblingBooking.booking
            )
          );
          expect(
            (await readBookingRecords(firstSuite.database)).orders
          ).toHaveLength(1);

          // Closing wrote only this PR's policies, one for each grant step.
          const changes = writes.slice(initialWrites);
          for (const { url, number } of changes) {
            expect(number).toBe(expected.prNumber);
            expect(url.pathname.endsWith(":setIamPolicy")).toBe(true);
          }
          const own = pair.firstVersion.identity.version;
          const other = pair.secondVersion.identity.version;
          return {
            records: [own, own, other, other, other],
            writes: 2 + previewQueueTopics.length,
          };
        }),
      120_000
    );
  }
);
