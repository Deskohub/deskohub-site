import { expect, test } from "bun:test";
import {
  isManualPreviewServiceUrl,
  isTaggedPreviewWorkerOrigin,
  nightlyWorkerServices,
  previewBackendBranchTag,
  previewDatabaseEndpoint,
  previewRuntimeGeneration,
  previewServiceOrigin,
  previewServices,
  retiredPreviewApiService,
  taggedCloudRunOrigin,
} from "./preview-generation";

test("names workspace-api-pilot as the only manual preview API", () => {
  expect(previewServices.api).toBe("workspace-api-pilot");
  expect(previewServiceOrigin("api")).toBe(
    "https://workspace-api-pilot-759037106024.europe-west1.run.app"
  );
  expect(Object.values(previewServices)).not.toContain(
    retiredPreviewApiService
  );
});

test("refuses work for the retired preview API without routing to it", () => {
  const retired = `https://${retiredPreviewApiService}-759037106024.europe-west1.run.app`;
  for (const url of [
    retired,
    taggedCloudRunOrigin(retired, "g-0123456789abcdef"),
    `${retired}/rpc`,
  ]) {
    expect(isManualPreviewServiceUrl(url ?? "")).toBe(true);
  }
  expect(previewServiceOrigin("api")).not.toBe(retired);
  expect(
    isTaggedPreviewWorkerOrigin(
      taggedCloudRunOrigin(retired, "g-0123456789abcdef") ?? ""
    )
  ).toBe(false);
});

test("derives a deterministic tag and keeps the base service as the audience", () => {
  const origin = "https://workspace-api-pilot-123.europe-west1.run.app";
  const tag = previewBackendBranchTag("feature/generation");
  expect(tag).toMatch(/^b-[a-z0-9]{12}$/);
  expect(taggedCloudRunOrigin(origin, tag)).toBe(
    `https://${tag}---workspace-api-pilot-123.europe-west1.run.app`
  );
  expect(taggedCloudRunOrigin(`${origin}/rpc`, tag)).toBeUndefined();
  expect(
    taggedCloudRunOrigin(`https://user@${origin.slice(8)}`, tag)
  ).toBeUndefined();
  expect(
    taggedCloudRunOrigin("https://workspace-api-pilot.example.com", tag)
  ).toBeUndefined();
  expect(taggedCloudRunOrigin(origin, "../bad")).toBeUndefined();
  expect(
    taggedCloudRunOrigin(`https://${"a".repeat(53)}.run.app`, tag)
  ).toBeUndefined();
});

test("binds both Neon URL formats to one endpoint without credential material", () => {
  const domain = "c-2.eu-central-1.aws.neon.tech";
  const database = previewDatabaseEndpoint(
    `postgresql://direct:password@ep-test.${domain}/neondb`
  );
  expect(database).toMatch(/^[0-9a-f]{64}$/);
  expect(
    previewDatabaseEndpoint(
      `postgresql://pooled:another@ep-test-pooler.${domain}/neondb?sslmode=require`
    )
  ).toBe(database);
  expect(
    previewDatabaseEndpoint(`postgresql://ep-other.${domain}/neondb`)
  ).not.toBe(database);
  expect(
    previewDatabaseEndpoint("postgresql://localhost/neondb")
  ).toBeUndefined();
  for (const key of ["dbname", "host", "hostaddr", "options", "port"]) {
    expect(
      previewDatabaseEndpoint(
        `postgresql://ep-test.${domain}/neondb?${key}=other`
      )
    ).toBeUndefined();
  }
});

test("changes the generation for every immutable preview identity component", () => {
  const binding = {
    commitSha: "a".repeat(40),
    deploymentId: "dpl_abc",
    branchTag: previewBackendBranchTag("feature/a"),
    databaseEndpoint: "a".repeat(64),
  };
  const generation = previewRuntimeGeneration(binding);
  expect(previewRuntimeGeneration(binding)).toBe(generation);
  for (const changed of [
    { commitSha: "b".repeat(40) },
    { deploymentId: "dpl_def" },
    { branchTag: previewBackendBranchTag("feature/b") },
    { databaseEndpoint: "b".repeat(64) },
  ]) {
    expect(previewRuntimeGeneration({ ...binding, ...changed })).not.toBe(
      generation
    );
  }
});

test("recognizes only generation tags of the manual preview tasks worker", () => {
  const worker = previewServiceOrigin("tasks-worker");
  const tag = "g-0123456789abcdef";
  expect(
    isTaggedPreviewWorkerOrigin(taggedCloudRunOrigin(worker, tag) ?? "")
  ).toBe(true);
  for (const origin of [
    worker,
    taggedCloudRunOrigin(worker, "b-0123456789ab"),
    taggedCloudRunOrigin(worker, "g-0123456789abcde"),
    taggedCloudRunOrigin(previewServiceOrigin("scheduler-worker"), tag),
    taggedCloudRunOrigin(
      worker.replace(
        previewServices["tasks-worker"],
        nightlyWorkerServices["tasks-worker"]
      ),
      tag
    ),
    `${taggedCloudRunOrigin(worker, tag)}/`,
  ]) {
    expect(isTaggedPreviewWorkerOrigin(origin ?? "")).toBe(false);
  }
});

test("recognizes every manual preview service URL, tagged or not, and nothing else", () => {
  const tag = "g-0123456789abcdef";
  for (const role of ["api", "tasks-worker", "scheduler-worker"] as const) {
    const origin = previewServiceOrigin(role);
    for (const url of [
      origin,
      `${origin}/`,
      taggedCloudRunOrigin(origin, tag),
      taggedCloudRunOrigin(origin, "b-0123456789ab"),
      taggedCloudRunOrigin(origin, "g-0123456789abcde"),
      `${taggedCloudRunOrigin(origin, tag)}/api/queues/workspace/fio-account-poll`,
    ]) {
      expect(isManualPreviewServiceUrl(url ?? "")).toBe(true);
    }
  }
  const worker = previewServiceOrigin("tasks-worker");
  for (const url of [
    worker.replace(
      previewServices["tasks-worker"],
      nightlyWorkerServices["tasks-worker"]
    ),
    "https://workspace-tasks-preview-123456789012.europe-west1.run.app",
    "https://worker.example.test",
    "workspace-tasks-preview",
    "",
  ]) {
    expect(isManualPreviewServiceUrl(url)).toBe(false);
  }
});
