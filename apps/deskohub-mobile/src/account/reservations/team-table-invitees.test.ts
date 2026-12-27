import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CustomerReservationInviteeId,
  CustomerReservationOrderId,
  type CustomerTeamTableStatus,
} from "@deskohub/workspace-customer-api";
import { Effect } from "effect";
import {
  fakeCustomerDataLayer,
  makeFakeDevice,
} from "../../customer-api/testing/fake-customer-data";
import { FakeWorkspace } from "../../customer-api/testing/fake-workspace";
import { sampleOrderIds } from "../../customer-api/testing/sample-fixtures";
import { readOrderStatus } from "./order-status-state";
import {
  addTeamTableInvitee,
  teamTableInviteeAdditionEndsAt,
} from "./team-table-invitees";

const order: CustomerTeamTableStatus = {
  orderId: CustomerReservationOrderId.make("team-table-invitees-order"),
  kind: "table",
  status: "fulfilled",
  paymentStatus: "paid",
  fulfillmentStatus: "fulfilled",
  startsAt: "2026-11-30T09:00:00Z",
  endsAt: "2026-11-30T10:00:00Z",
  product: { kind: "table", seats: 2, durationMinutes: 60 },
  people: {
    contactAttends: false,
    resendable: true,
    invitees: [
      {
        id: CustomerReservationInviteeId.make("team-table-invitee"),
        email: testEmailAddress("invitee"),
        invitationSentAt: null,
      },
    ],
  },
};

test("the status allows adding guests until the booked end if a seat remains", () => {
  expect(teamTableInviteeAdditionEndsAt(order)).toBe(
    Date.parse("2026-11-30T10:00:00Z")
  );
  expect(
    teamTableInviteeAdditionEndsAt({
      ...order,
      people: { ...order.people!, contactAttends: true },
    })
  ).toBeUndefined();
});

test("invitee addition requires live confirmation and a paid reservation", () => {
  expect(
    teamTableInviteeAdditionEndsAt({
      ...order,
      people: { ...order.people!, resendable: false },
    })
  ).toBeUndefined();
  expect(
    teamTableInviteeAdditionEndsAt({
      ...order,
      status: "pending",
      paymentStatus: "pending",
    })
  ).toBeUndefined();
});

test("the server's end decides, whatever the app can tell from the booking", () => {
  // Staff moved the end off a quarter hour, so the status names no product.
  const { product: _product, ...shortened } = order;
  expect(
    teamTableInviteeAdditionEndsAt({
      ...shortened,
      inviteeAdditionEndsAt: "2026-11-30T13:20:00Z",
    })
  ).toBe(Date.parse("2026-11-30T13:20:00Z"));
  expect(
    teamTableInviteeAdditionEndsAt({ ...order, inviteeAdditionEndsAt: null })
  ).toBeUndefined();
});

describe("an unclear answer to adding an invitee", () => {
  const email = testEmailAddress("new-guest");
  const addWith = (
    prepare: (workspace: FakeWorkspace) => void
  ): Promise<string> => {
    const workspace = FakeWorkspace.forKind("linked");
    prepare(workspace);
    return addTeamTableInvitee(
      sampleOrderIds.teamTable,
      "en-US",
      ` ${email.toUpperCase()} `
    ).pipe(
      Effect.provide(
        fakeCustomerDataLayer({ workspace, device: makeFakeDevice() })
      ),
      Effect.runPromise
    );
  };

  test.each([
    "unavailable-once-applied",
    "transport-failure",
    "unreadable-answer",
  ] as const)(
    "counts as added once the booking holds them (%s)",
    async (outcome) => {
      expect(
        await addWith((workspace) => workspace.fail("addInvitees", outcome))
      ).toBe("added");
    }
  );

  test("says they aren't added while the booking doesn't hold them", async () => {
    expect(
      await addWith((workspace) =>
        workspace.fail("addInvitees", "service-unavailable")
      )
    ).toBe("not-added");
  });

  test("stays unknown when the booking can't be read", async () => {
    expect(
      await addWith((workspace) => {
        workspace.fail("addInvitees", "unavailable-once-applied");
        workspace.fail("getStatus", "service-unavailable", 3);
      })
    ).toBe("unknown");
  });

  test("stays unknown when the booking is read without its people", async () => {
    expect(
      await addWith((workspace) => {
        workspace.fail("addInvitees", "service-unavailable");
        const listed = workspace.data.orders.get(sampleOrderIds.teamTable);
        if (listed?.teamTable === undefined)
          throw new Error("Expected the sample Team Table");
        const { people: _people, ...teamTable } = listed.teamTable;
        workspace.data = {
          ...workspace.data,
          orders: new Map(workspace.data.orders).set(sampleOrderIds.teamTable, {
            ...listed,
            teamTable,
          }),
        };
      })
    ).toBe("unknown");
  });
});

test("the dedicated Team Table status reflects one successful invite and typed rejections", async () => {
  const workspace = FakeWorkspace.forKind("linked");
  const id = sampleOrderIds.teamTable;
  const newEmail = testEmailAddress("new-guest");
  const add = (email: string) => addTeamTableInvitee(id, "en-US", email);
  const result = await Effect.gen(function* () {
    const before = yield* readOrderStatus(id);
    const invalid = yield* add("invalid");
    const duplicate = yield* add(
      testEmailAddress("team.table.guest").toUpperCase()
    );
    const added = yield* add(newEmail);
    const after = yield* readOrderStatus(id, "table");
    const full = yield* add(testEmailAddress("another"));
    return { before, invalid, duplicate, added, after, full };
  }).pipe(
    Effect.provide(
      fakeCustomerDataLayer({ workspace, device: makeFakeDevice() })
    ),
    Effect.runPromise
  );
  expect(result.before.kind).toBe("table");
  expect(result.invalid).toBe("invalid-email");
  expect(result.duplicate).toBe("duplicate");
  expect(result.added).toBe("added");
  expect(result.after.people?.invitees.map(({ email }) => email)).toContain(
    newEmail
  );
  expect(result.full).toBe("capacity");
  expect(
    workspace.calls.filter(
      (call) => call === "getReservationStatus" || call === "getStatus"
    )
  ).toEqual(["getReservationStatus", "getStatus", "getStatus"]);
});

test("a legacy status error other than not-found does not fall back", async () => {
  const workspace = FakeWorkspace.forKind("linked");
  workspace.fail("getReservationStatus", "rate-limited");
  const result = await readOrderStatus(sampleOrderIds.fulfilled).pipe(
    Effect.provide(
      fakeCustomerDataLayer({ workspace, device: makeFakeDevice() })
    ),
    Effect.result,
    Effect.runPromise
  );
  expect(result._tag).toBe("Failure");
  expect(workspace.calls).toEqual(["getReservationStatus"]);
});
