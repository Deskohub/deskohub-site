import { expect, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { AdminPassDetail } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { makeRecordingWorkspaceDatabase } from "../../../db/recording-database.test-utils";
import { AdministrationCustomerDirectory } from "../../administration/customer-directory.service";
import { CoworkPassesReleaseGate } from "../backend/cowork-passes-release-gate";
import { readAdminPassWithActions, readPassActions } from "./pass-action-data";

const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000001");
const requestId = "00000000-0000-4000-8000-000000000002";

const read = async (
  released: boolean,
  { provider = "nexi", pending = false } = {}
) => {
  const database = await makeRecordingWorkspaceDatabase();
  database.setRows([
    [
      [
        passId,
        "entry-pack",
        "active",
        5,
        "2026-11-01",
        "2027-02-01",
        "synthetic-holder",
        3,
        "paid",
        null,
        provider,
        100_000,
        "CZK",
        2,
        null,
        null,
        "not_required",
      ],
    ],
    [["2026-11-10", "consumed"]],
    [
      [
        requestId,
        "2026-11-12 08:00:00+00",
        "Synthetic reason",
        "validity",
        pending ? null : "2026-11-12 08:01:00+00",
        null,
        {
          rollingBack: false,
          attempted: ["2026-11-20"],
          transferred: [],
          conflicts: ["2026-11-20"],
        },
      ],
    ],
    [],
  ]);
  const actions = await Effect.runPromise(
    TestClock.setTime(Date.parse("2026-11-15T10:00:00Z")).pipe(
      Effect.andThen(readPassActions(passId)),
      Effect.provide(
        Layer.mergeAll(
          database.layer,
          CoworkPassesReleaseGate.fromDecision(released),
          TestClock.layer()
        )
      )
    )
  );
  return { actions, statements: database.statements };
};

test("reads nothing while pass administration is closed", async () => {
  const { actions, statements } = await read(false);
  expect(actions).toEqual(Option.none());
  expect(statements).toEqual([]);
});

test("offers what the pass allows and names a change without its accounts", async () => {
  const { actions, statements } = await read(true);
  const offered = Option.getOrThrow(actions);
  expect(offered.adjustment).toMatchObject({
    passId,
    holderVersion: 3,
    validityRange: { earliest: "2026-11-15", latest: null },
    refundable: true,
    refundLimit: 100_000,
    cancellationRefund: 80_000,
    refusals: { validity: null, reassign: "first-use", cancel: null },
  });
  expect(offered.audit).toEqual([
    {
      requestId,
      requestedAt: "2026-11-12T08:00:00Z",
      reason: "Synthetic reason",
      change: "validity",
      status: "completed",
      conflicts: [plainDateStringSchema.make("2026-11-20")],
      undecided: [],
      givenAway: [],
      cancelled: [],
      passed: [],
    },
  ]);
  const { actions: transported } = AdminPassDetail.fields;
  expect(
    Schema.decodeUnknownSync(Schema.Struct({ actions: transported }))({
      actions: JSON.parse(JSON.stringify(offered)),
    })
  ).toEqual({ actions: offered });
  expect(statements.map(({ sql }) => sql).join()).not.toContain("actor_");
});

test("offers no refund of a simulated payment and no change over a pending one", async () => {
  expect(
    Option.getOrThrow((await read(true, { provider: "mock" })).actions)
      .adjustment
  ).toMatchObject({ refundable: false, refundLimit: 0, cancellationRefund: 0 });

  const pending = Option.getOrThrow(
    (await read(true, { pending: true })).actions
  );
  expect(pending.adjustment).toBeNull();
  expect(pending.audit[0]?.status).toBe("pending");
});

test("reads no actions of a pass that doesn't exist", async () => {
  const database = await makeRecordingWorkspaceDatabase();
  database.setRows([[]]);
  expect(
    await Effect.runPromise(
      readAdminPassWithActions(passId).pipe(
        Effect.provide(
          Layer.mergeAll(
            database.layer,
            CoworkPassesReleaseGate.fromDecision(true),
            Layer.mock(AdministrationCustomerDirectory)({}),
            Layer.mock(DotyposService)({})
          )
        )
      )
    )
  ).toEqual(Option.none());
  expect(database.statements).toHaveLength(1);
});
