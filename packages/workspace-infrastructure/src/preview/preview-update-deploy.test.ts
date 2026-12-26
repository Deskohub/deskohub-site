import { expect, test } from "bun:test";
import {
  previewClosedServiceLogicalIds,
  previewFoundationLogicalIds,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { applyPreviewServiceChange } from "./preview-update-deploy";

const { changing } = await import(
  new URL("./preview-update-deploy.test-utils.mjs", import.meta.url).href
);
const order = ["tasks-worker", "scheduler-worker", "api"] as const;

test("changes one service at a time under a real Alchemy lease with the old generation on its single PATCH", async () => {
  const { stage, proposal, hooks, requests, row, services } = await changing();
  let generations = stage.generations;
  const rows = [
    ...previewFoundationLogicalIds,
    ...previewClosedServiceLogicalIds,
  ];
  expect(rows).toHaveLength(24);
  expect(Object.keys(generations).sort()).toEqual(rows.toSorted());
  for (const role of order) {
    const id = previewServiceLogicalIds[role];
    const before = JSON.parse(row(id).text);
    const input = proposal(role, generations);
    const contract = services[role];
    let held: (() => Promise<boolean>) | undefined;
    hooks.authorize = async (owned: () => Promise<boolean>) => {
      expect(held).toBeUndefined();
      held = owned;
      expect(await owned()).toBe(true);
      const marker = JSON.parse(row(id).text);
      expect(marker.status).toBe("updating");
      expect(marker.old).toEqual(before);
      return true;
    };
    requests.length = 0;
    const changed = await applyPreviewServiceChange(input);
    expect(changed).toBeDefined();
    expect(await held?.()).toBe(false);
    expect(changed?.service).toEqual({
      ...input.service,
      generation: "2",
      etag: '"new-etag"',
    });
    const updated = JSON.parse(row(id).text);
    expect(updated.status).toBe("updated");
    expect(updated.old).toBeUndefined();
    expect(updated.attr.generation).toBe("2");
    expect(updated.attr.uid).toBe(input.service.uid);
    expect(updated.attr.serviceAccountUniqueId).toBe(input.runtimeUniqueId);
    expect(updated.props.template.revision).toBe(
      contract.body.template.revision
    );
    const sent = requests.filter(
      (item: { method: string }) => item.method === "PATCH"
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].url.href).toBe(
      `${contract.readUrl}?updateMask=labels,traffic,template`
    );
    expect(sent[0].body).toEqual({
      name: updated.attr.name,
      etag: input.service.etag,
      labels: contract.body.labels,
      traffic: contract.body.traffic,
      template: contract.body.template,
    });
    for (const { url, method } of requests) {
      if (url.host !== "storage.googleapis.com")
        expect(["GET", "PATCH"]).toContain(method);
      if (url.host === "run.googleapis.com")
        expect(contract.readUrl).toBe(url.origin + url.pathname);
    }
    expect(row(id).generation).not.toEqual(generations[id]);
    expect(changed?.generations).toEqual({
      ...generations,
      [id]: row(id).generation,
    });
    generations = changed?.generations;
  }
}, 90000);

test("the plan needs the exact settled service and nothing else to change before recording an update", async () => {
  const { independentChanges } = await import(
    new URL("./preview-update-deploy.test-utils.mjs", import.meta.url).href
  );
  const fresh = await independentChanges();
  for (const kind of [
    "wrong-service",
    "order",
    "extra",
    "missing",
    "uid",
    "generation",
    "created",
    "runtime",
    "managed",
    "unhealthy",
    "no-destroy",
    "dependent",
    "binding",
    "adoption",
    "interrupted",
    "repair",
    "props",
    "sibling",
    "status",
    "sibling-status",
    "sibling-edge",
    "sibling-adoption",
    "sibling-protected",
  ]) {
    const { input, proposal, row, setRow, mutations, id, requests, hooks } =
      fresh();
    let asked = false;
    hooks.authorize = () => {
      asked = true;
      return true;
    };
    const args = kind === "order" ? proposal("scheduler-worker") : input;
    const other = previewServiceLogicalIds.api;
    const good = JSON.parse(row(id).text);
    if (kind === "wrong-service") args.service = proposal("api").service;
    if (kind === "extra")
      args.generations = { ...args.generations, other: "1" };
    if (kind === "missing")
      args.generations = { ...args.generations, [other]: undefined };
    if (kind === "uid") good.attr.uid = proposal("api").service.uid;
    if (kind === "generation") good.attr.generation = "999";
    if (kind === "created") good.attr.createTime = "1999-01-03T11:22:30.000Z";
    if (kind === "runtime") good.attr.serviceAccountUniqueId = "1234567";
    if (kind === "managed") good.attr.managedServiceAccount = true;
    if (kind === "unhealthy") good.attr.reconciling = true;
    if (kind === "no-destroy") delete good.removalPolicy;
    if (kind === "dependent") good.downstream.push("foreign");
    if (kind === "binding") good.bindings = [{}];
    if (kind === "adoption") good.adopting = true;
    if (kind === "interrupted") good.status = "updating";
    if (kind === "repair") good.propsIncomplete = true;
    if (kind === "props") good.props.location = "us-central1";
    if (kind === "sibling")
      setRow((data: { props: { labels: object } }) => {
        data.props.labels = {};
      }, other);
    if (kind === "status") good.status = "updated";
    if (kind === "sibling-status")
      setRow((data: { status: string }) => {
        data.status = "updated";
      }, other);
    if (kind === "sibling-edge")
      setRow((data: { downstream: string[] }) => {
        data.downstream.push("foreign");
      }, other);
    if (kind === "sibling-adoption")
      setRow((data: { adoptionBlocked?: boolean }) => {
        data.adoptionBlocked = false;
      }, other);
    if (kind === "sibling-protected")
      setRow((data: { removalPolicy: string }) => {
        data.removalPolicy = "retain";
      }, other);
    row(id).text = JSON.stringify(good);
    expect([kind, await applyPreviewServiceChange(args)]).toEqual([
      kind,
      undefined,
    ]);
    expect([kind, asked, mutations().length]).toEqual([kind, false, 0]);
    expect(
      requests.some(
        (r: { url: URL }) => r.url.host !== "storage.googleapis.com"
      )
    ).toBe(false);
  }
}, 90000);

test("drift and lost or non-literal permission keep the original service and never create a missing one", async () => {
  const { independentChanges } = await import(
    new URL("./preview-update-deploy.test-utils.mjs", import.meta.url).href
  );
  const fresh = await independentChanges();
  for (const kind of [
    "stale",
    "missing",
    "deny",
    "truthy",
    "throw",
    "late-policy",
    "late-uid",
    "late-etag",
    "moved-row",
    "lost-lease",
    "missing-again",
    "foreign-runtime",
    "runtime-moved",
    "bad-redirect",
  ]) {
    const {
      input,
      hooks,
      current,
      service,
      requests,
      status,
      attempted,
      id,
      row,
    } = fresh();
    let asked = 0;
    hooks.authorize = async (owns: () => Promise<boolean>) => {
      expect(await owns()).toBe(true);
      asked++;
      if (kind === "deny") return false;
      if (kind === "truthy") return "true";
      if (kind === "throw") throw new Error("declined");
      if (kind === "late-policy") service.invokerIamDisabled = true;
      if (kind === "late-uid")
        service.uid = "11111111-bbbb-4444-8111-111111111111";
      if (kind === "late-etag") service.etag = '"moved"';
      if (kind === "moved-row") row(id).generation = "987654";
      if (kind === "lost-lease")
        current.mock.storage.objects.delete(
          `${current.run.prefix}__lease__.json`
        );
      return true;
    };
    if (kind === "stale") input.service.etag = '"stale"';
    if (kind === "foreign-runtime") input.runtimeUniqueId = "12345";
    hooks.during = (url: URL, init: RequestInit) => {
      if (
        url.host === "iam.googleapis.com" &&
        kind === "runtime-moved" &&
        asked === 1
      )
        return Response.json({});
      if (url.host !== "run.googleapis.com" || init.method !== "GET") return;
      if (kind === "missing" || (kind === "missing-again" && asked === 1))
        return Response.json(
          { error: { code: 404, status: "NOT_FOUND", message: "Not found" } },
          { status: 404 }
        );
      if (kind === "bad-redirect") return new Response(null, { status: 307 });
    };
    expect([kind, await applyPreviewServiceChange(input)]).toEqual([
      kind,
      undefined,
    ]);
    expect([kind, attempted()]).toEqual([kind, 0]);
    expect(asked).toBeLessThanOrEqual(1);
    expect(
      requests.filter(
        (r: { url: URL; method: string }) =>
          r.url.host !== "storage.googleapis.com" && r.method !== "GET"
      )
    ).toHaveLength(0);
    expect(["updating", "created"]).toContain(status());
  }
}, 90000);

test("a lost or refused PATCH, bad operation or drifted readback leaves the update unresolved, with no replay", async () => {
  const { independentChanges } = await import(
    new URL("./preview-update-deploy.test-utils.mjs", import.meta.url).href
  );
  const fresh = await independentChanges();
  for (const kind of [
    "missing",
    "etag",
    "conflict",
    "lost",
    "forbidden",
    "redirect",
    "operation",
    "identity",
    "generation",
    "drift",
    "row-moved",
  ]) {
    const { input, status, attempted, hooks, row, id } = fresh();
    hooks.during = (_url: URL, init: RequestInit) => {
      if (init.method !== "PATCH") return;
      const code = {
        missing: 404,
        etag: 412,
        conflict: 409,
        forbidden: 403,
        redirect: 302,
      }[kind];
      if (code) return new Response(null, { status: code });
    };
    hooks.patched = (
      _: { readUrl: string },
      service: { generation: string; uid: string; etag: string }
    ) => {
      if (kind === "lost") throw new Error("lost");
      if (kind === "operation") return Response.json({ done: true });
      if (kind === "generation") service.generation = "3";
      if (kind === "drift") service.etag = input.service.etag;
      if (kind === "identity")
        service.uid = "11111111-bbbb-4444-8111-111111111111";
      if (kind === "row-moved") row(id).generation = "987654";
    };
    expect([kind, await applyPreviewServiceChange(input)]).toEqual([
      kind,
      undefined,
    ]);
    expect([kind, attempted(), status()]).toEqual([kind, 1, "updating"]);
    expect(await applyPreviewServiceChange(input)).toBeUndefined();
    expect(attempted()).toBe(1);
  }
}, 90000);

test("polls only the PATCH operation and rejects a conflicting response before committing", async () => {
  const { independentChanges } = await import(
    new URL("./preview-update-deploy.test-utils.mjs", import.meta.url).href
  );
  const fresh = await independentChanges();
  for (const kind of ["valid", "foreign", "wrong-generation", "transport"]) {
    const { input, requests, hooks, attempted, status } = fresh();
    let pending:
      | {
          name: string;
          done: boolean;
          response: { name: string; generation: string };
        }
      | undefined;
    hooks.patched = (
      _contract: { readUrl: string },
      _service: { uid: string },
      reply: NonNullable<typeof pending>
    ) => {
      pending = reply;
      const { done: _done, response: _response, ...operation } = reply;
      return Response.json(operation);
    };
    hooks.during = (url: URL, init: RequestInit) => {
      if (!pending || !url.pathname.includes("/operations/")) return;
      expect(init.method).toBe("GET");
      expect(url.href).toBe(`https://run.googleapis.com/v2/${pending.name}`);
      if (kind === "transport") throw new Error("poll failed");
      if (kind === "foreign")
        return Response.json({ ...pending, name: `${pending.name}-other` });
      if (kind === "wrong-generation")
        return Response.json({
          ...pending,
          response: { ...pending.response, generation: "1" },
        });
      return Response.json(pending);
    };
    const result = await applyPreviewServiceChange(input);
    expect([kind, result !== undefined, attempted()]).toEqual([
      kind,
      kind === "valid",
      1,
    ]);
    expect(status()).toBe(kind === "valid" ? "updated" : "updating");
    expect(
      requests.filter((r: { url: URL }) =>
        r.url.pathname.includes("/operations/")
      )
    ).toHaveLength(1);
  }
}, 90000);

test("the runtime and original service are checked before the fresh decision under the update lease", async () => {
  const { independentChanges } = await import(
    new URL("./preview-update-deploy.test-utils.mjs", import.meta.url).href
  );
  const fresh = await independentChanges();
  for (const kind of ["missing", "refuse", "truthy", "throw", "lease"]) {
    const { input, hooks, attempted, requests, status, current } = fresh();
    let earlier: (() => Promise<boolean>) | undefined;
    let last: (() => Promise<boolean>) | undefined;
    let atStart = 0;
    let observed: unknown;
    hooks.authorize = async (owns: () => Promise<boolean>) => {
      earlier = owns;
      atStart = requests.length;
      return owns();
    };
    if (kind === "missing") delete input.recheck;
    hooks.recheck = async (owned: () => Promise<boolean>) => {
      last = owned;
      const urls = requests
        .slice(atStart)
        .filter(
          ({ url }: { url: URL }) => url.hostname !== "storage.googleapis.com"
        );
      observed = {
        earlier: await earlier?.(),
        current: await owned(),
        reads: urls.map(({ url }: { url: URL }) => url.hostname),
      };
      if (kind === "lease") {
        current.mock.storage.objects.delete(
          `${current.run.prefix}__lease__.json`
        );
        return true;
      }
      if (kind === "throw") throw new Error("declined");
      return kind === "truthy" ? 1 : false;
    };
    expect(await applyPreviewServiceChange(input), kind).toBeUndefined();
    expect(attempted(), kind).toBe(0);
    if (kind === "missing") {
      expect(observed).toBeUndefined();
      expect(requests).toEqual([]);
    } else {
      expect(observed).toEqual({
        earlier: false,
        current: true,
        reads: ["iam.googleapis.com", "run.googleapis.com"],
      });
      expect(await last?.()).toBe(false);
      expect(status()).toBe("updating");
    }
  }
}, 60000);
