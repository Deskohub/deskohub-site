import { cacheInvalidationPath } from "@deskohub/workspace-cloud-run/preview-cache-callback";
import {
  previewGenerationHeader,
  previewProbePath,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect } from "effect";
import {
  generationOf,
  makeGoogleSigner,
  originOf,
  previewTarget,
  recordingExpiry,
  workerEmailOf,
} from "./preview-cache-receiver.test-utils";
import {
  fakeGoogle,
  identityInputFor,
  idTokenFor,
} from "./preview-frontend-identity.test-utils";
import {
  apiCallerOf,
  servePreviewApi,
} from "./preview-frontend-startup.test-utils";

export const own = previewTarget();
export const sibling = previewTarget({
  prNumber: 1879,
  headRef: "feat/1879-sibling",
  deploymentId: "dpl_SyntheticSibling1879",
});
export const updated = previewTarget({
  commitSha: "d".repeat(40),
  deploymentId: "dpl_SyntheticNext1878",
});

const localSigner = await makeGoogleSigner();

export const frontendWorld = (
  expected: PreviewProofTarget = own,
  exchange?: () => Effect.Effect<Response>
) => {
  const api = servePreviewApi(expected);
  const expiry = recordingExpiry();
  const identity = apiCallerOf(expected);
  const generation = generationOf(expected);
  const stages: string[] = [];
  const envelopes: {
    method: string;
    url: string;
    bound: boolean;
    privateRequest: boolean;
    authorized: boolean;
  }[] = [];
  const target = originOf(expected) + previewProbePath;
  let issued: string | undefined;
  let issue = 0;
  const provider = {
    enabled: true,
    answer: (request: Request) => api.api.handler(request),
  };

  const { client: httpClient } = fakeGoogle((phase) => {
    stages.push(phase === "sts" ? "exchange" : "identity");
    if (!provider.enabled)
      return Effect.succeed(new Response(null, { status: 403 }));
    if (phase === "sts") return exchange?.();
    issued = idTokenFor(++issue, expected.deploymentId);
    return Effect.succeed(Response.json({ token: issued }));
  });
  const sendApi = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const probe = request.method === "GET";
      const authorized =
        !!issued && request.headers.get("authorization") === `Bearer ${issued}`;
      const bound =
        request.url ===
          identity.origin + (probe ? previewProbePath : previewRpcPath) &&
        request.headers.get(previewGenerationHeader) === generation;
      const privateRequest =
        init?.credentials === "omit" &&
        init.cache === "no-store" &&
        init.redirect === "error" &&
        !request.headers.has("x-ambient") &&
        !request.headers.has("cookie");
      stages.push(probe ? "probe" : "rpc");
      envelopes.push({
        method: request.method,
        url: request.url,
        bound,
        privateRequest,
        authorized,
      });
      if (!authorized || !bound || !privateRequest)
        return new Response(null, { status: 403 });
      return provider.answer(request);
    },
    { preconnect: () => {} }
  );
  const dependencies = {
    sendApi,
    httpClient,
    getSubjectToken: () => {
      stages.push("subject");
      return Promise.resolve("synthetic-external");
    },
    googleIdentityKeys: localSigner.keys,
    expireTag: expiry.expireTag,
    expirePath: expiry.expirePath,
  };
  return {
    input: identityInputFor(expected),
    callback: async (worker = expected) => {
      const audience = originOf(expected);
      const token = await localSigner.sign({
        email: workerEmailOf(worker),
        audience,
      });
      return new Request(audience + cacheInvalidationPath, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          [previewGenerationHeader]: generation,
        },
        body: JSON.stringify({ tags: ["workspace-availability-tables"] }),
      });
    },
    dependencies,
    api,
    provider,
    envelopes,
    stages,
    expiry,
    probe: () => new Request(target),
    issued: () => issue,
    dispose: api.dispose,
  };
};
