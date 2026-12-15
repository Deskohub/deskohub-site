import { previewEnvironmentState } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern, maxMetadataBytes, storageRequest } from "./build-record.mjs";
import { fail, isObject, parseJson, readBounded } from "./inventory-evidence.mjs";

const uploadApi = "https://storage.googleapis.com/upload/storage/v1";

/** Uploads verified JSON bytes over the live `generation`; resolves to the new generation. */
export const replaceStoredRecord = async (request, accessToken, scope, generation, bytes) => {
  if (scope.bucket !== previewEnvironmentState.bucket ||
      typeof generation !== "string" || !decimalPattern.test(generation)) fail("invalid-scope");
  const url = `${uploadApi}/b/${encodeURIComponent(scope.bucket)}/o?${new URLSearchParams({
    uploadType: "media",
    name: scope.key,
    ifGenerationMatch: generation,
    fields: "bucket,name,generation",
  })}`;
  const response = await storageRequest(request, accessToken, url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: bytes,
    reason: "write-unconfirmed",
  });
  if (response.status === 412) {
    // The precondition failed: this request changed nothing.
    await response.body?.cancel().catch(() => {});
    fail("write-conflict");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    fail("write-unconfirmed");
  }
  const metadata = parseJson(await readBounded(response, maxMetadataBytes, "write-unconfirmed"), "write-unconfirmed");
  if (
    !isObject(metadata) ||
    metadata.bucket !== scope.bucket ||
    metadata.name !== scope.key ||
    typeof metadata.generation !== "string" ||
    !decimalPattern.test(metadata.generation) ||
    metadata.generation === generation
  ) {
    fail("write-unconfirmed");
  }
  return metadata.generation;
};
