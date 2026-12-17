import {
  previewSandboxProject,
  previewSandboxProjectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { fail } from "./inventory-evidence.mjs";
import { sandboxMetadata } from "./sandbox-metadata.mjs";

export const sandboxRunRegion = "europe-west1";
// Cloud Run resource IDs: lowercase DNS labels of at most 63 characters.
export const uidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Cloud Run documents an opaque fingerprint. Accept printable ASCII only.
export const resourceEtagPattern = /^[\x21-\x7e]{1,256}$/;

const resourceId = "[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?";
const scope = `projects/(?:${previewSandboxProject}|${previewSandboxProjectNumber})/locations/${sandboxRunRegion}`;
const servicePattern = new RegExp(`^${scope}/services/(${resourceId})$`);
const revisionPattern = new RegExp(`^${scope}/services/(${resourceId})/revisions/(${resourceId})$`);

/** The item's IDs, or undefined when it is not a resource of the region. */
const idsOf = {
  services: (name) => {
    const match = typeof name === "string" ? servicePattern.exec(name) : null;
    return match ? [match[1]] : undefined;
  },
  revisions: (name) => {
    const match = typeof name === "string" ? revisionPattern.exec(name) : null;
    return match ? [match[1], match[2]] : undefined;
  },
};

// A project number and ID spell the same resource. Both label and
// image scans must reject repeated resources even across page boundaries.
export async function* regionalRunResources({ collection, request, accessToken, images = false }) {
  const seen = new Set();
  for await (const item of sandboxMetadata({ request, accessToken, collection, images })) {
    const ids = idsOf[collection](item.name);
    const key = ids?.join("/");
    if (!ids || seen.has(key)) fail("run-resource-invalid");
    seen.add(key);
    yield { item, ids };
  }
}
