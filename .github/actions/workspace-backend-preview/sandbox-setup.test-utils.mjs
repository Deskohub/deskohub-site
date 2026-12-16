// Simulated owner setup shared by the controller checks and Alchemy deploy tests.
import assert from "node:assert/strict";
import { previewStateBucketCreation } from "./preview-state-bucket.mjs";

export const projectId = "deskohub-workspace-sandbox";
export const projectNumber = "759037106024";
const project = { name: "projects/" + projectNumber, projectId, state: "ACTIVE" };
export const bucket = {
  kind: "storage#bucket", projectNumber, id: "deskohub-workspace-sandbox-preview-environments-state",
  locationType: "region", ...previewStateBucketCreation().body,
};
export const base = "/storage/v1/b/" + bucket.name;

export const setupResponse = (url, method) => {
  const { host, pathname } = url;
  if (host === "cloudresourcemanager.googleapis.com" && pathname === "/v3/" + project.name) {
    assert.equal(method, "GET");
    return Response.json(project);
  }
  if (host === "storage.googleapis.com") {
    if (pathname === base && url.searchParams.get("projection") === "noAcl") {
      assert.equal(method, "GET");
      return Response.json(bucket);
    }
    if (pathname === base + "/iam") {
      assert.equal(method, "GET");
      return Response.json({ etag: "CAESAA==", version: 1 });
    }
  }
};
