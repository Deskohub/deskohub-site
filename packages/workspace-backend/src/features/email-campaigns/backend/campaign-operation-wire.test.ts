import { expect, test } from "bun:test";
import { OperationNotFound } from "@deskohub/workspace-admin-api";
import { Effect } from "effect";
import {
  campaignOperationErrorFromJson,
  campaignOperationErrorToJson,
  campaignOperationOutputFromJson,
  campaignOperationOutputToJson,
  decodeCampaignOperationCall,
  encodedCampaignOperationInput,
} from "./campaign-operation-wire";

const run = {
  runId: "run-1",
  campaignId: "campaign-1",
  versionNumber: 2,
  customerId: "customer-1",
  customerName: null,
  customerEmail: null,
  customerProfileStatus: "not-found",
  triggerKind: "schedule",
  triggerAt: "2026-11-30T10:00:00Z",
  state: "ended",
  phase: null,
  stepId: "send-1",
  dueAt: null,
  outcome: null,
  outcomeReason: null,
  sendId: null,
  startedAt: "2026-11-30T10:00:00Z",
  endedAt: null,
  customerLifecycle: "deleted",
};

test("carries a run's customer lifecycle, which the admin API leaves out", async () => {
  const page = { runs: [run], nextCursor: null };
  const decoded = await Effect.runPromise(
    campaignOperationOutputFromJson("listAutomationRuns", page)
  );
  expect(decoded.runs[0]?.customerLifecycle).toBe("deleted");
  expect(
    await Effect.runPromise(
      campaignOperationOutputToJson("listAutomationRuns", decoded)
    )
  ).toEqual(page);
});

test("refuses an answer that doesn't match the operation's output", async () => {
  const exit = await Effect.runPromiseExit(
    campaignOperationOutputFromJson("listAutomationRuns", { runs: "none" })
  );
  expect(exit._tag).toBe("Failure");
});

test("carries a port failure without its cause", async () => {
  const error = new OperationNotFound({
    code: "campaign-not-found",
    message: "The campaign doesn't exist.",
    cause: new Error("synthetic domain failure"),
  });
  const encoded = await Effect.runPromise(campaignOperationErrorToJson(error));
  expect(encoded).toEqual({
    _tag: "OperationNotFound",
    code: "campaign-not-found",
    message: "The campaign doesn't exist.",
  });
  const decoded = await Effect.runPromise(
    campaignOperationErrorFromJson(encoded)
  );
  expect(decoded).toBeInstanceOf(OperationNotFound);
  expect(decoded.code).toBe("campaign-not-found");
});

test("refuses an operation outside the registry as invalid input", async () => {
  const exit = await Effect.runPromiseExit(
    decodeCampaignOperationCall({ operation: "dropTables", input: {} })
  );
  expect(exit).toMatchObject({
    _tag: "Failure",
    cause: { reasons: [{ error: { _tag: "OperationInputInvalid" } }] },
  });
});

test("refuses input without the operation's encoded shape", async () => {
  const exit = await Effect.runPromiseExit(
    encodedCampaignOperationInput({
      operation: "getCampaign",
      input: { campaignId: "campaign-1", extra: true },
    })
  );
  expect(exit).toMatchObject({
    _tag: "Failure",
    cause: { reasons: [{ error: { _tag: "OperationInputInvalid" } }] },
  });
});
