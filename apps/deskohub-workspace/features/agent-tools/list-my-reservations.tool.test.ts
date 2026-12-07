import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { listMyReservationsTool } from "@deskohub/workspace-backend/features/agent-tools/list-my-reservations.tool";
import { Effect, Layer, Option } from "effect";
import type { CustomerAgentScope } from "@/features/account/agent-scopes";
import { testCustomerSession } from "@/features/account/backend/account-operations.test-utils";
import {
  type CustomerAgentGrant,
  customerAgentClientIdSchema,
} from "@/features/account/backend/auth/customer-agent-authorization.service";
import { CustomerReservationHistoryService } from "@/features/account/backend/customer-reservation-history.service";
import type { CustomerReservationHistory } from "@/features/account/contracts";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { dotyposCustomerIdSchema } from "@/features/reservation/dotypos-customer";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { inMemoryCustomerAgentCallServices } from "./agent-tools.test-utils";

const accountId = customerAccountIdSchema.make("account-1");
let linked: { readonly dotyposCustomerId: string } | null;

let history: CustomerReservationHistory;
const load = mock(() => Effect.sync(() => history));

const grant: CustomerAgentGrant = {
  accountId,
  clientId: customerAgentClientIdSchema.make(
    "https://assistant.example/client.json"
  ),
  scopes: new Set<CustomerAgentScope>(["reservations:read"]),
};

const list = () =>
  listMyReservationsTool
    .call({}, Option.some({ grant, accessToken: "token" }))
    .pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(CustomerReservationHistoryService, { load }),
          inMemoryCustomerAgentCallServices(({ accountId }) => ({
            currentAccount: {
              peek: Effect.sync(() => {
                const session = {
                  ...testCustomerSession,
                  accountId,
                  email: reservationCustomerEmailSchema.make(
                    testEmailAddress("list-my-reservations")
                  ),
                };
                return linked
                  ? ({
                      kind: "linked",
                      session,
                      reviewMarker: "absent",
                      account: {
                        accountId,
                        dotyposCustomerId: dotyposCustomerIdSchema.make(
                          linked.dotyposCustomerId
                        ),
                      },
                      autoLinked: false,
                    } as const)
                  : ({
                      kind: "unlinked",
                      session,
                      reviewMarker: "absent",
                    } as const);
              }),
            },
          }))
        )
      ),
      Effect.result,
      Effect.runPromise
    );

describe("list_my_reservations", () => {
  beforeEach(() => {
    load.mockClear();
    linked = { dotyposCustomerId: "60111" };
    history = {
      kind: "available",
      groups: {
        current: [
          {
            id: "order-1",
            workspaceReservationId:
              workspaceReservationIdSchema.make("order-1"),
            product: { kind: "cowork", tier: "open-space" },
            startsAt: "2099-07-01T06:00:00Z",
            endsAt: "2099-07-01T22:00:00Z",
            seats: 1,
            status: "confirmed",
          },
          {
            id: "dotypos-2",
            party: { kind: "booked-for", customerName: "Grace Hopper" },
            product: { kind: "meeting-room" },
            startsAt: "2099-07-02T08:00:00Z",
            endsAt: "2099-07-02T09:00:00Z",
            seats: null,
            status: "pending",
          },
        ],
        past: [
          {
            id: "dotypos-3",
            party: { kind: "booked-by", authorName: "Ada Lovelace" },
            product: { kind: "office" },
            startsAt: "2099-06-01T00:00:00Z",
            endsAt: "2099-06-02T00:00:00Z",
            seats: 2,
            status: "cancelled",
          },
        ],
        unavailable: [],
      },
    };
  });

  test("lists the account's reservations without anyone's names", async () => {
    const result = await list();

    // The tool never returns names, so it skips their uncached read.
    expect(load).toHaveBeenCalledWith(
      expect.objectContaining({ accountId, dotyposCustomerId: "60111" }),
      { includePartyNames: false }
    );
    expect(result._tag).toBe("Success");
    expect(result._tag === "Success" && result.success).toEqual({
      current: [
        {
          order_id: "order-1",
          family: "cowork",
          tier: "open-space",
          stay: "day",
          starts_at: "2099-07-01T06:00:00Z",
          ends_at: "2099-07-01T22:00:00Z",
          seats: 1,
          status: "confirmed",
          party: "own",
        },
        {
          family: "meeting-room",
          starts_at: "2099-07-02T08:00:00Z",
          ends_at: "2099-07-02T09:00:00Z",
          seats: null,
          status: "pending",
          party: "booked_for_other",
        },
      ],
      past: [
        {
          family: "office",
          starts_at: "2099-06-01T00:00:00Z",
          ends_at: "2099-06-02T00:00:00Z",
          seats: 2,
          status: "cancelled",
          party: "booked_by_other",
        },
      ],
      unavailable: [],
    });
  });

  test("tells an overnight Reserved Desk stay by its booked time", async () => {
    history = {
      kind: "available",
      groups: {
        current: [
          {
            id: "order-1",
            workspaceReservationId:
              workspaceReservationIdSchema.make("order-1"),
            product: { kind: "cowork", tier: "reserved-desk" },
            startsAt: "2099-07-01T10:00:00Z",
            endsAt: "2099-07-02T10:00:00Z",
            seats: 1,
            status: "confirmed",
          },
        ],
        past: [],
        unavailable: [
          {
            id: "dotypos-unreadable",
            product: { kind: "cowork", tier: "reserved-desk" },
            startsAt: "2099-07-01T10:00:00Z",
            endsAt: "not-a-date",
            seats: null,
            status: "requires-attention",
          },
        ],
      },
    };

    const result = await list();

    expect(result._tag === "Success" && result.success.current).toEqual([
      expect.objectContaining({ tier: "reserved-desk", stay: "overnight" }),
    ]);
    // An unreadable time tells no stay, and the rest of the list still answers.
    expect(result._tag === "Success" && result.success.unavailable).toEqual([
      expect.not.objectContaining({ stay: expect.anything() }),
    ]);
  });

  test("lists only authored reservations for an account without a linked profile", async () => {
    linked = null;

    await list();

    expect(load).toHaveBeenCalledWith(
      { accountId },
      { includePartyNames: false }
    );
  });

  test("reports reservations Dotypos can't serve as unavailable", async () => {
    history = { kind: "unavailable", reason: "provider-unavailable" };

    expect(await list()).toMatchObject({
      _tag: "Failure",
      failure: { details: { code: "reservations_unavailable" } },
    });
  });
});
