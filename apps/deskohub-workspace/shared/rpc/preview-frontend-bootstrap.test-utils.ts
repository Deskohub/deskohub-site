import { crc32c } from "@deskohub/workspace-cloud-run/crc32c";
import { previewDeploymentRecordName } from "@deskohub/workspace-cloud-run/preview-deployment-record";
import { previewFrontendPrincipal } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  decodePreviewEnvironmentBinding,
  type PreviewStartupInput,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  previewFrontendOrigin,
  previewProbePath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect, Predicate } from "effect";
import { frontendWorld } from "./preview-frontend-session.test-utils";

export interface InstalledRecordInstallation {
  readonly identity: {
    readonly version: string;
    readonly principal: string;
  };
  readonly runtime: {
    readonly frontend: () => Uint8Array;
  };
}

interface SyntheticRecordHarness {
  readonly reads: string[];
  readonly exchange: (subject: string) => Effect.Effect<Response>;
  readonly requestRecord: typeof globalThis.fetch;
}

const versionNamePattern =
  /^projects\/[^/]+\/secrets\/[^/]+\/versions\/[1-9][0-9]*$/;
const principalPattern =
  /^principal:\/\/iam\.googleapis\.com\/projects\/[^/]+\/locations\/global\/workloadIdentityPools\/[^/]+\/subject\/[^/]+$/;

const makeRecordTransport = (
  resolve: (
    name: string
  ) =>
    | { readonly principal: string; readonly read: () => Uint8Array }
    | undefined
): SyntheticRecordHarness => {
  const issued = new Map<string, string>();
  const reads: string[] = [];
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
      const version = resolve(name);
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
      let bytes: Uint8Array;
      try {
        bytes = version.read();
      } catch {
        return new Response(null, { status: 403 });
      }
      if (!(bytes instanceof Uint8Array))
        return new Response(null, { status: 403 });
      return Response.json({
        name,
        payload: {
          data: Buffer.from(bytes).toString("base64"),
          dataCrc32c: String(crc32c(bytes)),
        },
      });
    },
    { preconnect: () => {} }
  );
  return { reads, exchange, requestRecord };
};

export const recordsFor = (...bindings: Uint8Array[]) => {
  const versions = new Map<string, { principal: string; bytes: Uint8Array }>();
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
  const transport = makeRecordTransport((name) => {
    const version = versions.get(name);
    return (
      version && {
        principal: version.principal,
        read: () => version.bytes,
      }
    );
  });
  return { ...transport, versions };
};

/**
 * Connect `previewFrontendBootstrap` to live `runtimeRecordSandbox`
 * installations. Registers solely from each installation's `identity.version`
 * and `identity.principal` and calls its gated `runtime.frontend()` only at
 * actual access time for the matching name and principal, never caching bytes
 * across live policy changes and never reading ungated `runtime.record`.
 */
export const installedRecordsFor = (
  ...installations: readonly InstalledRecordInstallation[]
) => {
  const entries = new Map<
    string,
    {
      readonly principal: string;
      readonly installation: InstalledRecordInstallation;
    }
  >();
  for (const installation of installations) {
    const version = installation?.identity?.version;
    const principal = installation?.identity?.principal;
    if (
      !Predicate.isString(version) ||
      !versionNamePattern.test(version) ||
      !Predicate.isString(principal) ||
      !principalPattern.test(principal) ||
      !Predicate.isFunction(installation?.runtime?.frontend) ||
      entries.has(version)
    ) {
      throw new Error("invalid synthetic installation");
    }
    entries.set(version, { principal, installation });
  }
  const versions: ReadonlyMap<string, { readonly principal: string }> = new Map(
    [...entries].map(([name, { principal }]) => [
      name,
      Object.freeze({ principal }),
    ])
  );
  const transport = makeRecordTransport((name) => {
    const entry = entries.get(name);
    return (
      entry && {
        principal: entry.principal,
        read: () => entry.installation.runtime.frontend(),
      }
    );
  });
  return { ...transport, versions };
};

export const bootWorld = <
  R extends SyntheticRecordHarness = ReturnType<typeof recordsFor>,
>(
  expected: PreviewProofTarget,
  records: R,
  subject = expected.deploymentId,
  settings?: Pick<PreviewStartupInput, "env" | "databaseUrl">
) => {
  const world = frontendWorld(expected, () => records.exchange(subject));
  const { env, databaseUrl } = settings ?? world.input;
  const vercelUrl = settings?.env.VERCEL_URL;
  const origin = Predicate.isString(vercelUrl)
    ? previewFrontendOrigin(vercelUrl)
    : undefined;
  const probe = origin
    ? () => new Request(`${origin}${previewProbePath}`)
    : world.probe;
  const input = {
    env: { ...env, VERCEL_GIT_PULL_REQUEST_ID: String(expected.prNumber) },
    databaseUrl,
  };
  const dependencies = {
    ...world.dependencies,
    requestRecord: records.requestRecord,
  };
  return { ...world, probe, input, dependencies, records };
};
