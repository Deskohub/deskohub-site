// Protected main only. The isolated build supplies only the upload identifiers.
// The controller supplies the checked Crane installation and all authority.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageClaimedArtifact } from "./artifact-stage.mjs";
import { publishPreviewBuild } from "./build-publication.mjs";
import { pushClaimedImage, trustedCrane } from "./claimed-image.mjs";

const refuse = (reason) => ({ state: "refused", reason });

async function publish(options) {
  const { crane, credentials, upload } = options;
  const snapshot = structuredClone(upload);
  const githubToken = credentials?.GH_TOKEN;
  let directory;
  let result;
  try {
    result = await publishPreviewBuild({
      ...options,
      stageArtifact: async ({ claim, generation }) => {
        // Reject an unavailable tool before downloading or reserving. The
        // transfer repeats the file checks immediately before using it.
        if (!(await trustedCrane(crane))) return undefined;
        directory = await mkdtemp(join(await realpath(tmpdir()), "preview-upload-"));
        return stageClaimedArtifact({ claim, generation, upload: snapshot, githubToken, directory });
      },
      pushImage: (input) => pushClaimedImage({ ...input, crane }),
    });
  } finally {
    if (directory) {
      try {
        await rm(directory, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        // Publication may have completed. Never turn cleanup into a retry.
        result = { state: "cleanup-failed", publication: result };
      }
    }
  }
  return result;
}

export const publishUploadedImage = (options) =>
  publish(options).catch(() => refuse("publication-unconfirmed"));
