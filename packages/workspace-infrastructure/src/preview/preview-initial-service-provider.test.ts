import { expect, test } from "bun:test";
import {
  desiredPreviewEnvironment,
  previewAccountLogicalIds,
  previewSandboxProject,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { previewAction } from "./preview-environment.test-utils";
import { previewInitialServiceProvider } from "./preview-initial-service-provider";
import type { PreviewInitialService } from "./preview-initial-services";
import {
  initialServiceBindings,
  initialServicesFor,
  syntheticDoneOperation,
  syntheticReadyService,
  syntheticRunningOperation,
} from "./preview-initial-services.test-utils";

const { accountFor } = await previewAction("account.test-utils");
const prNumber = 1878;
const bindings = initialServiceBindings(prNumber);
const desired = desiredPreviewEnvironment(bindings.approval);
const accounts = {
  api: accountFor(desired, "api", 51),
  worker: accountFor(desired, "worker", 52),
};
const foundation = {
  [previewAccountLogicalIds.api]: accounts.api.uniqueId,
  [previewAccountLogicalIds.worker]: accounts.worker.uniqueId,
};
const services = await initialServicesFor(prNumber);
const siblingServices = await initialServicesFor(prNumber + 1);
const [api, tasks, scheduler] = services;
const [sibling] = siblingServices;
if (!api || !tasks || !scheduler || !sibling)
  throw new Error("Missing synthetic service");
const token = "synthetic-preview-controller";
const headers = { authorization: `Bearer ${token}` };
const get = (url: string) => new Request(url, { headers });
const post = (
  target: PreviewInitialService,
  body: Omit<PreviewInitialService["body"], "invokerIamDisabled"> & {
    readonly invokerIamDisabled: boolean;
  } = target.body
) =>
  new Request(target.createUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
const absent = () =>
  Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });
const readPolicy = (target: PreviewInitialService) =>
  get(`${target.readUrl}:getIamPolicy?options.requestedPolicyVersion=3`);
const operation = (service: PreviewInitialService) =>
  get(
    `https://run.googleapis.com/v2/${syntheticRunningOperation(service).name}`
  );

const controller = async (allowed = true) => {
  const calls: string[] = [];
  const asked: string[] = [];
  const replies: Response[] = [];
  const provider = await Effect.runPromise(
    previewInitialServiceProvider({
      bindings,
      prNumber,
      accessToken: Redacted.make(token),
      foundation,
      authorize: async (id) => {
        asked.push(id);
        return allowed;
      },
      request: async (url, init) => {
        calls.push(`${init.method} ${url}`);
        const response = replies.shift();
        if (!response) throw new Error("Unplanned request");
        return response;
      },
    })
  );
  if (!provider) throw new Error("No service provider");
  const send = (request: Request, reply?: Response) => {
    if (reply) replies.push(reply);
    return provider.fetch(request);
  };
  const denied = async (request: Request, reply?: Response) => {
    const before = calls.length;
    expect(
      await send(request, reply).then(
        () => false,
        (e: Error) => e.message
      )
    ).toBe("Preview services request refused");
    expect(calls).toHaveLength(before + (reply ? 1 : 0));
    expect(provider.confirmed()).toBeUndefined();
    await expect(send(get(api.readUrl))).rejects.toThrow(
      "Preview services request refused"
    );
    expect(calls).toHaveLength(before + (reply ? 1 : 0));
  };
  const prepare = async (service: PreviewInitialService) => {
    expect((await send(get(service.readUrl), absent())).status).toBe(404);
    const account = service.role === "api" ? accounts.api : accounts.worker;
    expect(
      (await send(get(service.runtimeAccount.readUrl), Response.json(account)))
        .status
    ).toBe(200);
    expect((await send(get(service.readUrl), absent())).status).toBe(404);
  };
  return { send, prepare, asked, calls, denied };
};

test("a completed operation in the create response can go straight to readback, once", async () => {
  const mock = await controller();
  await mock.prepare(api);
  await mock.send(post(api), Response.json(syntheticDoneOperation(api)));
  const response = await mock.send(
    get(api.readUrl),
    Response.json(syntheticReadyService(api))
  );
  expect(response.status).toBe(200);
  expect(mock.asked).toEqual([api.logicalId]);
  expect(mock.calls).toEqual([
    `GET ${api.readUrl}`,
    `GET ${api.runtimeAccount.readUrl}`,
    `GET ${api.readUrl}`,
    `POST ${api.createUrl}`,
    `GET ${api.readUrl}`,
  ]);
  await mock.denied(get(api.readUrl));
});

for (const method of ["DELETE", "PATCH", "PUT"]) {
  test(`no ${method} request is sent`, async () => {
    const mock = await controller();
    await mock.denied(new Request(api.readUrl, { method, headers }));
  });
}

test("no foreign resources, unverified policies, missing runtime checks or early creates", async () => {
  const frontend =
    "https://iam.googleapis.com/v1/projects/" +
    previewSandboxProject +
    "/serviceAccounts/" +
    desired.resources.service_accounts["frontend-invoker"];
  for (const request of [
    get(sibling.readUrl),
    post(sibling),
    readPolicy(api),
    post(api),
    new Request(`${frontend}:getIamPolicy?options.requestedPolicyVersion=3`, {
      method: "POST",
      headers,
    }),
    get(`${api.readUrl}?alt=json`),
    get(api.readUrl.replace(previewSandboxProject, "another-project")),
    get(api.readUrl.replace("run.googleapis.com", "example.invalid")),
    new Request(api.readUrl),
    get(`${api.readUrl}#other`),
  ]) {
    const mock = await controller();
    await mock.denied(request);
    expect(mock.asked).toBeEmpty();
  }
  for (const request of [post(api), get(api.readUrl)]) {
    const mock = await controller();
    await mock.send(get(api.readUrl), absent());
    await mock.denied(request);
    expect(mock.asked).toBeEmpty();
  }
});

test("each worker needs its own lookup of the shared runtime account", async () => {
  const mock = await controller();
  await mock.prepare(tasks);
  await mock.send(get(scheduler.readUrl), absent());
  await mock.denied(get(scheduler.readUrl));
});

test("a runtime answer must identify the earlier account at its unique ID", async () => {
  const mock = await controller();
  await mock.denied(
    get(api.runtimeAccount.readUrl),
    Response.json({ ...accounts.api, uniqueId: accounts.worker.uniqueId })
  );
});

test("each absence must be a genuine provider not-found", async () => {
  for (const response of [
    Response.json({}, { status: 404 }),
    Response.json(syntheticReadyService(api)),
    Response.json({}, { status: 502 }),
  ]) {
    const mock = await controller();
    await mock.send(get(api.readUrl), absent());
    await mock.send(
      get(api.runtimeAccount.readUrl),
      Response.json(accounts.api)
    );
    await mock.denied(get(api.readUrl), response);
  }
});

test("the approved body and authorization are both required before a create", async () => {
  const mock = await controller();
  await mock.prepare(api);
  await mock.denied(post(api, { ...api.body, invokerIamDisabled: true }));
  expect(mock.asked).toBeEmpty();
  const refused = await controller(false);
  await refused.prepare(api);
  await refused.denied(post(api));
  expect(refused.asked).toEqual([api.logicalId]);
});

test("an early read, repeated create, grant or another operation cannot follow an unsettled create", async () => {
  for (const request of [
    get(api.readUrl),
    post(api),
    readPolicy(api),
    operation(tasks),
    operation(sibling),
  ]) {
    const mock = await controller();
    await mock.prepare(api);
    await mock.send(post(api), Response.json(syntheticRunningOperation(api)));
    await mock.denied(request);
  }
});

test("a poll must identify the original operation and its exact service", async () => {
  const done = syntheticDoneOperation(api);
  for (const invalid of [
    { ...done, name: syntheticRunningOperation(tasks).name },
    { ...done, metadata: syntheticRunningOperation(tasks).metadata },
    { ...done, error: { code: 6 } },
  ]) {
    const mock = await controller();
    await mock.prepare(api);
    await mock.send(post(api), Response.json(syntheticRunningOperation(api)));
    await mock.denied(operation(api), Response.json(invalid));
  }
});

test("one operation URL cannot be used for two different services", async () => {
  const mock = await controller();
  await mock.prepare(api);
  await mock.prepare(tasks);
  const first = syntheticRunningOperation(api);
  await mock.send(post(api), Response.json(first));
  await mock.denied(
    post(tasks),
    Response.json({ ...syntheticRunningOperation(tasks), name: first.name })
  );
});

test("a create cannot be confirmed using another service's UID", async () => {
  const mock = await controller();
  const first = syntheticReadyService(api);
  await mock.prepare(api);
  await mock.send(post(api), Response.json(syntheticDoneOperation(api)));
  await mock.send(get(api.readUrl), Response.json(first));
  await mock.prepare(tasks);
  await mock.send(post(tasks), Response.json(syntheticDoneOperation(tasks)));
  await mock.denied(
    get(tasks.readUrl),
    Response.json({ ...syntheticReadyService(tasks), uid: first.uid })
  );
});

test("a completed operation without a matching ready readback cannot authorize an invoker", async () => {
  const mock = await controller();
  await mock.prepare(api);
  await mock.send(post(api), Response.json(syntheticRunningOperation(api)));
  await mock.send(operation(api), Response.json(syntheticDoneOperation(api)));
  await mock.denied(readPolicy(api));
});
