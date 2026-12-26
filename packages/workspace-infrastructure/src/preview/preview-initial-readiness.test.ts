import { expect, test } from "bun:test";
import { previewServiceLogicalIds } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import * as Effect from "effect/Effect";
import {
  previewAction as action,
  resolve,
  serviceOutputsFor,
} from "./preview-environment.test-utils";
import { previewInitialProbeBinding } from "./preview-environment-target";
import { serveFrontend } from "./preview-frontend.test-utils";
import { registerInitialPreviewServices } from "./preview-provision";
import {
  asJson,
  emptyObservation,
  head,
  initialPin as pinFor,
  prepareCreate as prepareRollout,
} from "./preview-provision.test-utils";
import { probeInitialPreview } from "./preview-readiness";

const { branchFor, deploymentFor } = await action("rollout-plan.test-utils");
const { writerFingerprint: writerFor } = await action(
  "provider-inventory.test-utils"
);

const prepareCreate = (pr: number) =>
  prepareRollout(pr, emptyObservation(pr, writerFor(pr)));
const initialPin = (pr: number) => pinFor(pr, writerFor(pr));

type Prepared = Awaited<ReturnType<typeof prepareCreate>>;

// The PR's frontend and its draining API at the registered first revision.
// They are configured from the deployment's own environment and the
// registered service, never from the controller's binding.
const serve = async (pr: number, prepared: Prepared) => {
  const resources = await registerInitialPreviewServices(
    asJson(prepared),
    asJson(initialPin(pr))
  );
  if (!resources) throw new Error("Expected a registration");
  const api = await resolve(
    resources[previewServiceLogicalIds.api]?.Props,
    serviceOutputsFor(pr)
  );
  const frontend = serveFrontend(
    pr,
    head,
    {
      service: api.serviceId,
      name: api.template.revision,
      containers: api.template.containers,
    },
    deploymentFor(pr)
  );
  const requests: { url: string; headers: Headers; method?: string }[] = [];
  const send = (url: string, init: RequestInit) => {
    requests.push({
      url,
      headers: new Headers(init.headers),
      method: init.method,
    });
    return frontend.sendFrontend(url, init);
  };
  return {
    generation: frontend.generation,
    origin: frontend.origin,
    url: frontend.url,
    requests,
    send,
    dispose: frontend.dispose,
  };
};

const unexpected = () => {
  throw new Error("Unexpected request");
};

// Every value crosses as JSON, so malformed ones reach the probe unchanged.
const probe = <Candidate, Pin, Origin>(
  prepared: Candidate,
  database: Pin,
  origin: Origin,
  send: (url: string, init: RequestInit) => Promise<Response>
) =>
  probeInitialPreview(asJson(prepared), asJson(database), asJson(origin), send);

const withPreviews = async (
  run: (
    own: { prepared: Prepared } & Awaited<ReturnType<typeof serve>>,
    sibling: { prepared: Prepared } & Awaited<ReturnType<typeof serve>>
  ) => Promise<void>
) => {
  const [own, sibling] = await Promise.all(
    [1878, 1879].map(async (pr) => {
      const prepared = await prepareCreate(pr);
      return { prepared, ...(await serve(pr, prepared)) };
    })
  );
  if (!own || !sibling) throw new Error("Missing previews");
  try {
    await run(own, sibling);
  } finally {
    await Promise.all([own.dispose(), sibling.dispose()]);
  }
};

test("same-head first rollouts each prove only their own generation through the frontend and API", async () => {
  await withPreviews(async (own, sibling) => {
    expect(own.prepared.rollout.head_sha).toBe(
      sibling.prepared.rollout.head_sha
    );
    expect(
      await Promise.all([
        probe(own.prepared, initialPin(1878), own.origin, own.send),
        probe(sibling.prepared, initialPin(1879), sibling.origin, sibling.send),
      ])
    ).toEqual([own.generation, sibling.generation]);
    expect(own.generation).not.toBe(sibling.generation);
    for (const entry of [own, sibling]) {
      expect(entry.requests.map(({ url }) => url)).toEqual([entry.url]);
      // The frontend receives a bare GET: no generation, target or pin hints.
      const [request] = entry.requests;
      expect(request?.method).toBe("GET");
      expect([...(request?.headers.keys() ?? [])]).toEqual(["accept"]);
    }
  });
});

test("another PR's deployment, origin or generation never proves this first rollout", async () => {
  await withPreviews(async (own, sibling) => {
    const pin = initialPin(1878);
    // The sibling's real frontend and API answer at the sibling's origin.
    expect(await probe(own.prepared, pin, sibling.origin, sibling.send)).toBe(
      undefined
    );
    expect(sibling.requests).toEqual([]);
    // A transport that answers this origin from the sibling's deployment.
    expect(
      await probe(own.prepared, pin, own.origin, (_url, init) =>
        sibling.send(sibling.url, init)
      )
    ).toBeUndefined();
    expect(sibling.requests.map(({ url }) => url)).toEqual([sibling.url]);
    // A well-formed reply carrying the sibling's generation.
    const forged = await sibling.send(sibling.url, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    expect(forged.status).toBe(200);
    const body = await forged.text();
    expect(
      await probe(
        own.prepared,
        pin,
        own.origin,
        async () =>
          new Response(body, {
            headers: {
              "content-type": "application/json",
              [backendRevisionHeader]:
                forged.headers.get(backendRevisionHeader) ?? "",
              [cloudRunRevisionHeader]:
                forged.headers.get(cloudRunRevisionHeader) ?? "",
              [previewGenerationHeader]: sibling.generation,
            },
          })
      )
    ).toBeUndefined();
    expect(own.requests).toEqual([]);
    expect(await probe(own.prepared, pin, own.origin, own.send)).toBe(
      own.generation
    );
  });
});

test("only a complete create preparation at the initial pin binds a probe", async () => {
  await withPreviews(async (own, sibling) => {
    const { prepared } = own;
    const pin = initialPin(1878);
    const { rollout, approval } = prepared;
    const invalidPreparations = [
      { ...prepared, action: "update" },
      {
        ...prepared,
        action: "update",
        rollout: {
          ...rollout,
          services: rollout.services.map(
            ({ role, name }: { role: string; name: string }) => ({
              role,
              name,
              change: "update",
            })
          ),
          queues: [],
        },
        servingDatabase: { version: "1", endpoint: pin.endpoint },
      },
      // A reuse snapshot is never coerced from a create.
      {
        ...prepared,
        action: "reuse",
        rollout: { ...rollout, action: "reuse", services: [], queues: [] },
        database: pin,
        servingDatabase: { version: "1", endpoint: pin.endpoint },
        deploymentOrigin: own.origin,
      },
      { ...prepared, state: "planned" },
      { ...prepared, extra: true },
      { ...prepared, deploymentOrigin: own.origin },
      { ...prepared, approval: { ...approval, extra: "x" } },
      { ...prepared, approval: sibling.prepared.approval },
      { ...prepared, rollout: sibling.prepared.rollout },
      {
        ...prepared,
        rollout: { ...rollout, services: rollout.services.slice(1) },
      },
      {
        ...prepared,
        rollout: { ...rollout, queues: rollout.queues.toReversed() },
      },
      {
        ...prepared,
        rollout: { ...rollout, image_digest: `sha256:${"f".repeat(64)}` },
      },
      { ...prepared, rollout: { ...rollout, deployment_id: "dpl_other" } },
      { ...prepared, writerEndpoint: writerFor(1879) },
    ];
    const invalidPins = [
      undefined,
      {},
      initialPin(1879),
      { ...pin, version: "4" },
      { ...pin, version: "0" },
      { ...pin, version: 1 },
      { ...pin, endpoint: writerFor(1879) },
      { ...pin, secretId: initialPin(1879).secretId },
      { ...pin, neonBranchId: branchFor(1879) },
      { ...pin, neonProjectId: "other-project" },
      { ...pin, extra: true },
      {
        ...pin,
        databaseUrl:
          "postgresql://ep-pr-1878.eu-central-1.aws.neon.tech/neondb",
      },
    ];
    // The PR's real matching frontend would prove the generation: only the
    // binding can refuse, before any request.
    for (const candidate of invalidPreparations) {
      expect(await probe(candidate, pin, own.origin, own.send)).toBe(undefined);
    }
    for (const candidate of invalidPins) {
      expect(await probe(prepared, candidate, own.origin, own.send)).toBe(
        undefined
      );
    }
    expect(own.requests).toEqual([]);
    expect(await probe(prepared, pin, own.origin, own.send)).toBe(
      own.generation
    );
  });
});

test("a malformed or unsafe origin is refused before any request", async () => {
  await withPreviews(async (own) => {
    const pin = initialPin(1878);
    for (const origin of [
      undefined,
      1878,
      "",
      own.url,
      `${own.origin}/`,
      `${own.origin}?x=1`,
      `${own.origin}#x`,
      `${own.origin}:443`,
      own.origin.replace("https://", "http://"),
      own.origin.toUpperCase(),
      "https://workspace-git-feat-pr-1878.vercel.app",
      "https://workspace-pr1878.vercel.app.evil.example",
      "https://user@workspace-pr1878.vercel.app",
      "https://evil.example",
      ` ${own.origin}`,
    ]) {
      expect(await probe(own.prepared, pin, origin, own.send)).toBe(undefined);
      // The binding refuses on its own, not only the exchange.
      const bound = await Effect.runPromiseExit(
        previewInitialProbeBinding(asJson(own.prepared), pin, asJson(origin))
      );
      expect(bound._tag).toBe("Failure");
    }
    expect(own.requests).toEqual([]);
    const binding = await Effect.runPromise(
      previewInitialProbeBinding(asJson(own.prepared), pin, own.origin)
    );
    expect(binding).toEqual({
      deploymentOrigin: own.origin,
      expected: {
        prNumber: 1878,
        headRef: "feat/pr-1878",
        commitSha: head,
        deploymentId: deploymentFor(1878),
        neonBranchId: branchFor(1878),
        databaseEndpoint: writerFor(1878),
      },
    });
  });
});

test("transport and protocol failures resolve to no generation", async () => {
  await withPreviews(async (own) => {
    const pin = initialPin(1878);
    for (const send of [
      unexpected,
      () => Promise.reject(new Error("private provider details")),
      async () => new Response(null, { status: 503 }),
      async () => new Response("{}", { status: 500 }),
      async () =>
        new Response("not json", {
          headers: { "content-type": "application/json" },
        }),
      async () => Response.json({ generation: own.generation }),
      async () => Response.redirect(own.url, 302),
    ]) {
      expect(await probe(own.prepared, pin, own.origin, send)).toBeUndefined();
    }
    expect(own.requests).toEqual([]);
  });
});
