import { crc32c } from "@deskohub/workspace-cloud-run/crc32c";
import { previewDeploymentRecordName } from "@deskohub/workspace-cloud-run/preview-deployment-record";
import { previewFrontendPrincipal } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  decodePreviewEnvironmentBinding,
  type PreviewStartupInput,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect } from "effect";
import { frontendWorld } from "./preview-frontend-session.test-utils";

export const recordsFor = (...bindings: Uint8Array[]) => {
  const versions = new Map<string, { principal: string; bytes: Uint8Array }>();
  const issued = new Map<string, string>();
  const reads: string[] = [];
  for (const bytes of bindings) {
    const record = decodePreviewEnvironmentBinding(bytes);
    if (!record) throw new Error("invalid synthetic preview");
    const { prNumber, deploymentId } = record.expected;
    const name = previewDeploymentRecordName(prNumber, deploymentId);
    if (!name || versions.has(name)) throw new Error("invalid synthetic name");
    versions.set(name, {
      principal: previewFrontendPrincipal(deploymentId),
      bytes: bytes.slice(),
    });
  }
  const exchange = (subject: string) =>
    Effect.sync(() => {
      const token = `synthetic-federated-${issued.size + 1}`;
      issued.set(`Bearer ${token}`, previewFrontendPrincipal(subject));
      return Response.json({
        access_token: token,
        token_type: "Bearer",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        expires_in: 3600,
      });
    });
  const requestRecord = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(url, init);
      const path = new URL(req.url);
      const name = path.pathname.slice("/v1/".length, -":access".length);
      reads.push(name);
      const version = versions.get(name);
      if (
        req.method !== "GET" ||
        req.redirect !== "error" ||
        req.url !== `https://secretmanager.googleapis.com/v1/${name}:access` ||
        !version
      )
        return new Response(null, { status: 404 });
      const subject = issued.get(req.headers.get("authorization") ?? "");
      if (subject !== version.principal)
        return new Response(null, { status: 403 });
      return Response.json({
        name,
        payload: {
          data: Buffer.from(version.bytes).toString("base64"),
          dataCrc32c: String(crc32c(version.bytes)),
        },
      });
    },
    { preconnect: () => {} }
  );
  return { reads, exchange, requestRecord, versions };
};

export const bootWorld = (
  expected: PreviewProofTarget,
  records: ReturnType<typeof recordsFor>,
  subject = expected.deploymentId,
  settings?: PreviewStartupInput
) => {
  const world = frontendWorld(expected, () => records.exchange(subject));
  const { env, databaseUrl } = settings ?? world.input;
  const input = {
    env: { ...env, VERCEL_GIT_PULL_REQUEST_ID: String(expected.prNumber) },
    databaseUrl,
  };
  const dependencies = {
    ...world.dependencies,
    requestRecord: records.requestRecord,
  };
  return { ...world, input, dependencies, records };
};
