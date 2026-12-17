// Synthetic stage helpers shared by the preview retirement state tests: the
// PR's stage keys, `created` rows as Alchemy's Apply persists them, Alchemy's
// plan reads, and checks on the requests a store sent. No network.

import { expect } from "bun:test";
import {
  previewEnvironmentResources,
  previewEnvironmentState,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import type {
  DeletingResourceState,
  ResourceState,
  UpdatedResourceState,
} from "alchemy/State/ResourceState";
import { type StateService, StateStoreError } from "alchemy/State/State";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import {
  type SyntheticCall,
  syntheticToken,
} from "./preview-registry-state.test-utils";

export const prNumber = 1878;
export const bucket = previewEnvironmentState.bucket;
export const stack = previewEnvironmentState.stack;

export const stageOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  }).environment_id;
export const prefixOf = (pr = prNumber) => `${stack}/${stageOf(pr)}/`;
export const rowKeyOf = (logicalId: string, pr = prNumber) =>
  `${prefixOf(pr)}${logicalId}.json`;
export const leaseKey = `${prefixOf()}__lease__.json`;
export const stageRequest = { stack, stage: stageOf(prNumber) };
export const rowRequest = (logicalId: string) => ({
  ...stageRequest,
  fqn: logicalId,
});

/** A `created` row as Alchemy's Apply persists it. */
export const rowValue = (
  logicalId: string,
  downstream: ReadonlyArray<string>
): ResourceState => ({
  status: "created",
  namespace: undefined,
  fqn: logicalId,
  logicalId,
  instanceId: `synthetic-${logicalId}`,
  resourceType: "Synthetic.Preview",
  providerVersion: 0,
  downstream: [...downstream],
  bindings: [],
  props: { note: logicalId },
  attr: { note: logicalId },
  removalPolicy: "destroy",
  providerMode: "live",
});

export const finished = <A, E>(exit: Exit.Exit<A, E>) => {
  if (!Exit.isSuccess(exit)) {
    throw new Error(`Expected the run to finish: ${Cause.pretty(exit.cause)}`);
  }
  return exit.value;
};

export const failureOf = <A, E>(exit: Exit.Exit<A, E> | undefined) => {
  if (exit === undefined || !Exit.isFailure(exit)) {
    throw new Error("Expected a failure");
  }
  const error = Cause.findErrorOption(exit.cause);
  if (error._tag !== "Some" || !(error.value instanceof StateStoreError)) {
    throw new Error("Expected a state store failure");
  }
  return error.value;
};

/** Reads every receipt row, as Alchemy's plan does. */
export const planRows = (state: StateService, ids: ReadonlyArray<string>) =>
  Effect.forEach(ids, (id) => state.get(rowRequest(id)), {
    concurrency: "unbounded",
  }).pipe(
    Effect.map(
      (rows) =>
        new Map(
          rows.flatMap((row) =>
            row && row.kind !== "action" ? [[row.logicalId, row] as const] : []
          )
        )
    )
  );

export type Rows = ReadonlyMap<string, ResourceState>;

export const rowOf = (rows: Rows, id: string) => {
  const row = rows.get(id);
  if (!row) throw new Error(`missing row ${id}`);
  return row;
};

/** `row`, a `created` row, in another status and otherwise unchanged. */
export const withStatus = (
  row: ResourceState,
  status: "deleting" | "updated"
): ResourceState => {
  if (row.status !== "created") throw new Error("expected a created row");
  const { status: _, ...rest } = row;
  if (status === "updated") {
    const updated: UpdatedResourceState = { ...rest, status };
    return updated;
  }
  const deleting: DeletingResourceState = { ...rest, status };
  return deleting;
};

/** A value outside its declared type, as a corrupted caller could send it. */
export const untyped = <A>(json: string): A => JSON.parse(json);

export const rowUploads = (calls: ReadonlyArray<SyntheticCall>, id: string) =>
  calls
    .filter(
      (call) =>
        call.method === "POST" &&
        call.url.searchParams.get("name") === rowKeyOf(id)
    )
    .map((call) => call.url.searchParams.get("ifGenerationMatch"));

export const rowDeletes = (calls: ReadonlyArray<SyntheticCall>) =>
  calls.filter(
    (call) =>
      call.method === "DELETE" &&
      !decodeURIComponent(call.url.pathname).endsWith("__lease__.json")
  );

/** Every request stays inside the PR's stage, authorized and conditional. */
export const expectConfined = (
  calls: ReadonlyArray<SyntheticCall>,
  ids: ReadonlyArray<string>
) => {
  const objectPath = `/storage/v1/b/${bucket}/o`;
  const keys = [...ids.map((id) => rowKeyOf(id)), leaseKey];
  for (const { method, url, init } of calls) {
    expect(url.origin).toBe("https://storage.googleapis.com");
    expect(new Headers(init.headers).get("authorization")).toBe(
      `Bearer ${syntheticToken}`
    );
    expect(init.redirect).toBe("error");
    if (method === "GET" && url.pathname === objectPath) {
      expect(url.searchParams.get("prefix")).toBe(prefixOf());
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
