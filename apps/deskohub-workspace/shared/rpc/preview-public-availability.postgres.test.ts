import { describe, expect, test } from "bun:test";
import * as booking from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { checkAvailabilityResultSchema } from "@deskohub/workspace-domain/features/agent-tools/check-availability.schema";
import { discoveryTools } from "@deskohub/workspace-ports";
import { Effect, Option, Schema } from "effect";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";
import { withPublicMcpClient } from "./preview-mcp-client.test-utils";

/** Each empty open-space table can also be booked in full. */
const publicBookingSites = () => {
  const capacities = [4, 8].values();
  return {
    ...booking,
    seedPreviewDotyposFixture: (
      input: Parameters<typeof booking.seedPreviewDotyposFixture>[0]
    ) => {
      const inventory = booking.seedPreviewDotyposFixture(input);
      const seats = capacities.next().value;
      if (!seats) throw new Error("Missing synthetic room size");
      return {
        ...inventory,
        service: {
          ...inventory.service,
          getTables: () =>
            inventory.service.getTables().pipe(
              Effect.map((tables) =>
                tables.map((table) => ({
                  ...table,
                  tags: [...(table.tags ?? []), "reservation:table"],
                  seats: String(seats),
                }))
              )
            ),
        },
      };
    },
  };
};

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Public availability on installed previews",
  () => {
    test("the API refuses to open a closed table calendar on a visitor's instruction", async () => {
      await withInstalledCustomers(
        publicBookingSites(),
        async ({ one, two, firstCustomer, secondCustomer, withFrontend }) => {
          const { RequestCaller, withWorkspaceRpcClient } = await import(
            "./workspace-rpc-client.server"
          );
          const { reservationReadsBackend } = await import(
            "./workspace-backend-preview.server"
          );
          const { parseTableSlotsQuery } = await import(
            "@/features/reservation/workspace-availability"
          );
          const date = Temporal.Now.plainDateISO("Europe/Prague")
            .add({ days: 10 })
            .toString();
          const { loadInstalledPage } = await import(
            "./preview-checkout-page.test-utils"
          );
          const { preloadTeamTableSeatCapacities } = await import(
            "@/features/team-table/backend/team-table-capacity-preload.server"
          );
          const { loadSharedTables } = await import(
            "@/features/reservation/backend/availability-inventory-cache.server"
          );

          const { loadFaqOccupancyStats } = await import(
            "@/features/faq/backend/faq-occupancy.server"
          );
          const { GET } = await import(
            "@/app/api/workspace/availability/route"
          );
          const { appAccount } = await import(
            "./preview-frontend-application.test-utils"
          );
          const visit = (site: typeof one, seats: number, requested: boolean) =>
            withFrontend(site, ({ routes, origin }) =>
              Effect.gen(function* () {
                const guest = routes.web("");
                const inventory = yield* loadInstalledPage(
                  guest,
                  "en-US",
                  loadSharedTables
                );
                expect(inventory.map((table) => table.seats)).toEqual([
                  String(seats),
                ]);
                const sizes = yield* loadInstalledPage(guest, "en-US", () =>
                  preloadTeamTableSeatCapacities("publicAvailability.preload")
                );
                expect(sizes).toEqual([seats]);
                const occupancy = yield* loadInstalledPage(
                  guest,
                  "en-US",
                  loadFaqOccupancyStats
                );
                expect(occupancy).toEqual({
                  averageReservationsPerDay: 0,
                  coworkSeatCapacity: seats,
                });
                const answer = yield* loadInstalledPage(guest, "en-US", () => {
                  const url = new URL("/api/workspace/availability", origin);
                  url.search = new URLSearchParams({
                    kind: "table",
                    mode: "table-slots",
                    date,
                    seats: String(seats),
                  }).toString();
                  return GET(new Request(url));
                });
                if (site === one) {
                  expect(answer.status).toBe(200);
                  expect(answer.headers.get("cache-control")).toBe(
                    "private, no-store"
                  );
                  const body = yield* Effect.promise(() => answer.json());
                  expect(body).toMatchObject({
                    date,
                    seats,
                    availableStarts: expect.arrayContaining(["12:00"]),
                  });
                } else {
                  expect(answer.status).toBe(404);
                }
                const discovered = yield* withPublicMcpClient(
                  origin,
                  routes.mcp,
                  (client, signal) =>
                    client.callTool(
                      {
                        name: discoveryTools.availability,
                        arguments: {
                          family: "table",
                          date,
                          seats,
                          locale: "en-US",
                        },
                      },
                      { signal }
                    )
                );
                if (site === one) {
                  expect(discovered.isError).toBeFalsy();
                  const offer = Schema.decodeUnknownSync(
                    checkAvailabilityResultSchema
                  )(discovered.structuredContent);
                  expect(offer).toMatchObject({
                    family: "table",
                    available: true,
                    table: {
                      date,
                      seats,
                      availableStarts: expect.arrayContaining(["12:00"]),
                    },
                  });
                  expect(new URL(offer.reservation_url).origin).toBe(origin);
                } else {
                  expect(discovered.isError).toBe(true);
                  expect(discovered.structuredContent).toMatchObject({
                    error: { code: "unsupported_family" },
                  });
                  expect(discovered.structuredContent).not.toHaveProperty(
                    "reservation_url"
                  );
                  expect(discovered.structuredContent).not.toHaveProperty(
                    "table"
                  );
                }
                const anonymous = appAccount(routes.app, origin);
                const app = (site === one ? firstCustomer : secondCustomer).app(
                  routes.app,
                  origin
                );
                for (const client of ["native", "pwa"] as const) {
                  expect(
                    yield* Effect.flip(anonymous.tableCalendar(client, seats))
                  ).toMatchObject({ _tag: "CustomerSessionRequired" });
                  const calendar = app.tableCalendar(client, seats);
                  const slots = app.tableSlots(client, date, seats);
                  if (site === one) {
                    const month = yield* calendar;
                    expect(month.seats).toBe(seats);
                    expect(month.unavailableDates).not.toContain(date);
                    expect(yield* slots).toMatchObject({
                      date,
                      seats,
                      availableStarts: expect.arrayContaining(["12:00"]),
                    });
                  } else {
                    expect(yield* Effect.flip(calendar)).toMatchObject({
                      _tag: "CustomerTeamTableUnavailable",
                    });
                    expect(yield* Effect.flip(slots)).toMatchObject({
                      _tag: "CustomerTeamTableUnavailable",
                    });
                  }
                }
                return yield* Effect.promise(() =>
                  guest.request(
                    Effect.gen(function* () {
                      const { preview } = yield* reservationReadsBackend;
                      const query = Option.getOrThrow(
                        parseTableSlotsQuery(
                          new URLSearchParams({
                            kind: "table",
                            mode: "table-slots",
                            date,
                            seats: String(seats),
                          })
                        )
                      );
                      return yield* withWorkspaceRpcClient(
                        RequestCaller.public("en-US"),
                        preview,
                        (client) =>
                          client.tableSlots({
                            query,
                            coworkPasses: false,
                            teamTable: requested,
                          })
                      );
                    }).pipe(
                      Effect.catchTag(
                        "ReservationAvailabilityQueryRejected",
                        (e) => Effect.succeed(e.reason)
                      )
                    ),
                    "GET"
                  )
                );
              })
            );
          expect(await visit(one, 4, false)).toMatchObject({
            date,
            seats: 4,
            availableStarts: expect.arrayContaining(["12:00"]),
          });
          expect(await visit(two, 8, true)).toBe("team-table-closed");
        },
        {
          first: { team_table_page: true },
          second: { team_table_page: false },
          website: { team_table_page: false },
        }
      );
    }, 120_000);
  }
);
