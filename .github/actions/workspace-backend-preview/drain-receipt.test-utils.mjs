// A synthetic, versioned, soft-deleting Cloud Storage bucket for drain
// receipt tests. Every value is a stub; nothing here reaches a real bucket or
// the network.
import assert from "node:assert/strict";
import {
  desiredPreviewEnvironment,
  previewEnvironmentState,
  previewSandboxProjectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { recordedRequests } from "../../../packages/workspace-infrastructure/src/preview/request-history.test-utils.mjs";
import { repositoryId } from "./target.mjs";

export const accessToken = "stub-access-token";
export const bucket = previewEnvironmentState.bucket;
export const storageBase = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
export const listBase = `${storageBase}/o`;
export const uploadBase = `https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o`;
export const sha = (char) => char.repeat(40);
export const digest = (char) => char.repeat(64);

export const desiredFor = (prNumber = 42, headSha = sha("a")) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: prNumber,
    head_sha: headSha,
    head_ref: `feat/pr-${prNumber}`,
  });

/** A canonical receipt for `desired`, fields in canonical order. */
export const receiptFor = (desired, overrides = {}) => ({
  schema: "workspace-preview-drain/v1",
  repository_id: String(repositoryId),
  pr_number: desired.resources.pr_number,
  environment_id: desired.environment_id,
  head_sha: desired.version.head_sha,
  approval_digest: digest("1"),
  build_generation: "1690000000000001",
  evidence_digest: digest("2"),
  workflow_id: "321",
  run_id: "9001",
  run_attempt: "1",
  controller_sha: sha("c"),
  observed_at: "2026-12-16T10:11:12.345Z",
  ...overrides,
});

export const encode = (value, space) => new TextEncoder().encode(JSON.stringify(value, null, space));

export const json = (status, body, headers = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/**
 * One bucket with versioning and soft delete. Each key keeps its live
 * generation and bytes, its noncurrent generations and its soft-deleted
 * ones. Hooks replace one answer (`bucket`, `list`, `metadata`, `media`,
 * `upload`) or change the bucket after an upload (`afterUpload`).
 *
 * Pass `recordCalls: false` to avoid retaining read requests while still
 * recording every upload observation for `uploads()`. Accessing `calls`
 * then throws so an unrecorded history cannot pass as zero calls.
 */
export const world = ({ objects = {}, hooks = {}, recordCalls = true } = {}) => {
  let next = 1700000000000001n;
  const state = new Map();
  const at = (key) => {
    if (!state.has(key)) state.set(key, { live: undefined, noncurrent: [], softDeleted: [] });
    return state.get(key);
  };
  for (const [key, history] of Object.entries(objects)) Object.assign(at(key), history);
  const write = (key, bytes = new Uint8Array([0x7b, 0x7d])) => {
    const entry = at(key);
    if (entry.live) entry.noncurrent.push(entry.live);
    entry.live = { generation: String(next++), bytes: new Uint8Array(bytes) };
    return entry.live.generation;
  };
  const calls = [];
  const request = async (url, init) => {
    const parsed = new URL(url);
    const call = { url: parsed, init, bytes: init.body && new Uint8Array(init.body) };
    if (recordCalls || parsed.href.startsWith(uploadBase)) calls.push(call);
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    assert.ok(init.signal instanceof AbortSignal);
    const { searchParams } = parsed;
    const path = `${parsed.origin}${parsed.pathname}`;
    if (path === uploadBase) {
      assert.equal(init.method, "POST");
      const replaced = await hooks.upload?.(call, { write, at });
      if (replaced) return replaced;
      const key = searchParams.get("name");
      const live = at(key).live?.generation ?? "0";
      if (live !== searchParams.get("ifGenerationMatch")) return json(412, { error: { message: "provider detail" } });
      const generation = write(key, call.bytes);
      await hooks.afterUpload?.({ key, generation, write, at });
      return json(200, { bucket, name: key, generation });
    }
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    if (path === storageBase) {
      return (await hooks.bucket?.()) ?? json(200, { name: bucket, projectNumber: previewSandboxProjectNumber });
    }
    if (path === listBase) {
      const flag = searchParams.has("versions") ? "versions" : "softDeleted";
      const replaced = await hooks.list?.(flag, call, { write, at });
      if (replaced) return replaced;
      const items = [];
      for (const [name, entry] of state) {
        if (!name.startsWith(searchParams.get("prefix"))) continue;
        const generations =
          flag === "versions"
            ? [...entry.noncurrent.map(({ generation }) => generation), ...(entry.live ? [entry.live.generation] : [])]
            : entry.softDeleted;
        for (const generation of generations) items.push({ bucket, name, generation });
      }
      return json(200, items.length ? { items } : {});
    }
    if (path.startsWith(`${listBase}/`)) {
      const key = decodeURIComponent(path.slice(listBase.length + 1));
      const entry = at(key);
      if (searchParams.get("alt") === "media") {
        const replaced = await hooks.media?.(call, entry, { write, at });
        if (replaced) return replaced;
        if (!entry.live) return json(404, { error: { code: 404 } });
        if (searchParams.get("ifGenerationMatch") !== entry.live.generation) return json(412, { error: { code: 412 } });
        return new Response(entry.live.bytes, {
          status: 200,
          headers: { "content-type": "application/json", "x-goog-generation": entry.live.generation },
        });
      }
      const replaced = await hooks.metadata?.(call, entry, { write, at });
      if (replaced) return replaced;
      if (!entry.live) return json(404, { error: { code: 404 } });
      return json(200, { bucket, name: key, generation: entry.live.generation,
        timeCreated: "2026-12-16T10:11:12.529Z" });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const uploads = () => calls.filter(({ url }) => url.href.startsWith(uploadBase));
  return {
    request,
    get calls() {
      return recordedRequests(recordCalls ? calls : undefined);
    },
    at,
    write,
    uploads,
  };
};

// Synthetic immutable journals whose observation time comes from the
// controller clock. Keep each upload time stable on subsequent reads.
export function timedRecordWorld({ recordCalls = true } = {}) {
  const creation = new Map();
  return world({
    recordCalls,
    hooks: {
      afterUpload({ key }) { creation.set(key, new Date().toISOString()); },
      metadata({ url }, entry) {
        const name = decodeURIComponent(url.pathname.split("/o/")[1]);
        if (entry.live && creation.has(name)) return Response.json({
          name, bucket, generation: entry.live.generation, timeCreated: creation.get(name),
        });
      },
    },
  });
}
