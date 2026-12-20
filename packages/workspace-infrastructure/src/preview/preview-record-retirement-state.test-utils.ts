// Synthetic record stage helpers for the record retirement state tests:
// the PR's record stack keys, `created` rows with the edges Alchemy
// persists for each plan, the store's lifecycle steps as Alchemy's Apply
// takes them, and checks on the requests a store sent. No network.

import { expect } from "bun:test";
import {
  previewEnvironmentState,
  previewRecordPlan,
  previewRecordRemoval,
  previewRecordStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { ResourceState } from "alchemy/State/ResourceState";
import type { StateService, StateStoreError } from "alchemy/State/State";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type { PreviewDeploymentRecord } from "./preview-deployment-secret";
import type { PreviewGrantRetirementChecks } from "./preview-grant-retirement-state";
import {
  makePreviewRecordRetirementState,
  type PreviewRecordRemovalStep,
  type PreviewRecordRetirementStateOptions,
} from "./preview-record-retirement-state";
import {
  type SyntheticCall,
  type SyntheticStorage,
  syntheticStorage,
  syntheticToken,
} from "./preview-registry-state.test-utils";
import {
  finished,
  prNumber,
  type Rows,
  rowOf,
  rowValue,
  stageOf,
  withStatus,
} from "./preview-retirement-state.test-utils";

export { prNumber };
export const bucket = previewEnvironmentState.bucket;
export const recordPrefixOf = (pr = prNumber) =>
  `${previewRecordStack}/${stageOf(pr)}/`;
export const recordKeyOf = (logicalId: string, pr = prNumber) =>
  `${recordPrefixOf(pr)}${logicalId}.json`;
export const recordLeaseKey = `${recordPrefixOf()}__lease__.json`;
export const recordStageRequest = {
  stack: previewRecordStack,
  stage: stageOf(prNumber),
};
export const recordRowRequest = (logicalId: string) => ({
  ...recordStageRequest,
  fqn: logicalId,
});

/** Every row of the plan of `deployments`, with the edges Alchemy persists. */
export const recordRows = (
  deployments: ReadonlyArray<PreviewDeploymentRecord>,
  pr = prNumber
) =>
  previewRecordPlan(pr, deployments).records.flatMap(({ dependents }) =>
    Object.entries(dependents).map(([id, edges]) => rowValue(id, edges))
  );

/** Seeds the record stage before a step; answers each row's generation. */
export const seedRecords = (
  storage: SyntheticStorage,
  deployments: ReadonlyArray<PreviewDeploymentRecord>,
  {
    pr = prNumber,
    rowAt = (row: ResourceState) => row,
  }: { pr?: number; rowAt?: (row: ResourceState) => ResourceState } = {}
): Record<string, string> =>
  Object.fromEntries(
    recordRows(deployments, pr).map((row) => [
      row.logicalId,
      storage.put(recordKeyOf(row.logicalId, pr), JSON.stringify(rowAt(row)))
        .generation,
    ])
  );

export type RecordStore = StateService & PreviewGrantRetirementChecks;

export const runRecords = <A>(
  storage: SyntheticStorage,
  body: (state: RecordStore) => Effect.Effect<A, StateStoreError>,
  options: Partial<PreviewRecordRetirementStateOptions>
) =>
  Effect.gen(function* () {
    const state = yield* makePreviewRecordRetirementState({
      prNumber,
      accessToken: Redacted.make(syntheticToken),
      request: storage.request,
      generations: {},
      deployments: [],
      remove: "container",
      ...options,
    });
    return yield* body(state);
  }).pipe(
    Effect.scoped,
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.runPromiseExit
  );

/** Reads every row of the stage, as Alchemy's plan does. */
export const planRecords = (state: StateService, ids: ReadonlyArray<string>) =>
  Effect.forEach(ids, (id) => state.get(recordRowRequest(id)), {
    concurrency: "unbounded",
  }).pipe(
    Effect.map(
      (rows): Rows =>
        new Map(
          rows.flatMap((row) =>
            row && row.kind !== "action" ? [[row.logicalId, row] as const] : []
          )
        )
    )
  );

/** Each retained row and the edges the step drops from it, in plan order. */
export const edgesDropped = (
  deployments: ReadonlyArray<PreviewDeploymentRecord>,
  remove: PreviewRecordRemovalStep
) => {
  const { before, retired } = previewRecordRemoval(
    prNumber,
    deployments,
    remove
  );
  return new Map(
    before.records.flatMap(({ dependents }) =>
      Object.entries(dependents).flatMap(([id, edges]) => {
        const dropped = edges.filter((edge) => retired.includes(edge));
        return retired.includes(id) || dropped.length === 0
          ? []
          : [[id, dropped] as const];
      })
    )
  );
};

/** Alchemy's noop commit of `parent` without `edges`. */
export const dropRecordEdges = (
  state: StateService,
  rows: Rows,
  parent: string,
  edges: ReadonlyArray<string>
) => {
  const row = rowOf(rows, parent);
  return state.set({
    ...recordRowRequest(parent),
    value: {
      ...row,
      downstream: row.downstream.filter((edge) => !edges.includes(edge)),
    },
  });
};

export const markRecordDeleting = (
  state: StateService,
  rows: Rows,
  id: string
) =>
  state.set({
    ...recordRowRequest(id),
    value: withStatus(rowOf(rows, id), "deleting"),
  });

/** Every parent commit of the step, then every marker, as Alchemy's Apply. */
export const applyRecordStep = (
  state: StateService,
  rows: Rows,
  deployments: ReadonlyArray<PreviewDeploymentRecord>,
  remove: PreviewRecordRemovalStep
) =>
  Effect.gen(function* () {
    for (const [parent, edges] of edgesDropped(deployments, remove)) {
      yield* dropRecordEdges(state, rows, parent, edges);
    }
    const { retired } = previewRecordRemoval(prNumber, deployments, remove);
    for (const id of retired) yield* markRecordDeleting(state, rows, id);
  });

/** Runs `body` once every row of the step's stage was planned. */
export const plannedRecords = <A>(
  deployments: ReadonlyArray<PreviewDeploymentRecord>,
  remove: PreviewRecordRemovalStep,
  body: (
    state: RecordStore,
    rows: Rows,
    storage: SyntheticStorage
  ) => Effect.Effect<A, StateStoreError>,
  {
    storage = syntheticStorage(bucket),
    rowAt,
  }: {
    storage?: SyntheticStorage;
    rowAt?: (row: ResourceState) => ResourceState;
  } = {}
) => {
  const receipt = seedRecords(storage, deployments, { rowAt });
  const ids = Object.keys(receipt);
  return runRecords(
    storage,
    (state) =>
      planRecords(state, ids).pipe(
        Effect.flatMap((rows) => body(state, rows, storage))
      ),
    { generations: receipt, deployments, remove }
  ).then((exit) => ({ value: finished(exit), storage, receipt }));
};

export const recordUploads = (
  calls: ReadonlyArray<SyntheticCall>,
  id: string
) =>
  calls
    .filter(
      (call) =>
        call.method === "POST" &&
        call.url.searchParams.get("name") === recordKeyOf(id)
    )
    .map((call) => call.url.searchParams.get("ifGenerationMatch"));

/** Every request stays inside the PR's record stage, authorized and conditional. */
export const expectRecordConfined = (
  calls: ReadonlyArray<SyntheticCall>,
  ids: ReadonlyArray<string>
) => {
  const objectPath = `/storage/v1/b/${bucket}/o`;
  const keys = [...ids.map((id) => recordKeyOf(id)), recordLeaseKey];
  for (const { method, url, init } of calls) {
    expect(url.origin).toBe("https://storage.googleapis.com");
    expect(new Headers(init.headers).get("authorization")).toBe(
      `Bearer ${syntheticToken}`
    );
    expect(init.redirect).toBe("error");
    if (method === "GET" && url.pathname === objectPath) {
      expect(url.searchParams.get("prefix")).toBe(recordPrefixOf());
      expect(url.searchParams.get("maxResults")).toBe(String(ids.length + 2));
    } else if (method === "POST") {
      expect(url.pathname).toBe(`/upload${objectPath}`);
      expect(keys).toContain(url.searchParams.get("name") ?? "");
      expect(url.searchParams.get("ifGenerationMatch")).toMatch(
        /^(0|[1-9][0-9]*)$/
      );
    } else {
      expect(["GET", "DELETE"]).toContain(method);
      const key = decodeURIComponent(url.pathname.slice(objectPath.length + 1));
      expect(keys).toContain(key);
      expect(
        url.searchParams.get(
          method === "DELETE" ? "ifGenerationMatch" : "generation"
        )
      ).toMatch(/^[1-9][0-9]*$/);
    }
  }
};
