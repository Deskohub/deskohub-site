import { GoogleIdentityKeys } from "@deskohub/google-oidc";
import { ConfigProvider, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { workspaceHttpRouterOptions } from "./http-server";

const audience = "https://scheduler-worker.workspace.test";
const invoker = "scheduler-invoker";

/** A production scheduler worker's invoker settings. */
export const schedulerEnvironment = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  WORKSPACE_SCHEDULER_AUDIENCE: audience,
  WORKSPACE_SCHEDULER_INVOKER_EMAIL: invoker,
};

const signer = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"]
);

const base64Url = (bytes: Uint8Array) =>
  Buffer.from(bytes).toString("base64url");

const tokenFor = async (claims: Record<string, unknown>) => {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) =>
    base64Url(new TextEncoder().encode(JSON.stringify(value)));
  const signingInput = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: "https://accounts.google.com",
    aud: audience,
    email: invoker,
    email_verified: true,
    iat: now,
    exp: now + 3600,
    ...claims,
  })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signer.privateKey,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
};

const servers: { dispose: () => Promise<void> }[] = [];

/** Disposes every handler `serve` started. */
export const disposeServers = async () => {
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
};

/** Serves `routes` with `environment` as config and the test Google key. */
export const serve = <
  R extends HttpRouter.HttpRouter | HttpRouter.Request<"Error", unknown>,
>(
  routes: Layer.Layer<never, unknown, R>,
  environment: Record<string, string>
) => {
  const server = HttpRouter.toWebHandler(
    routes.pipe(
      Layer.provide(
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromEnvRecord(environment)),
          Layer.succeed(GoogleIdentityKeys, async () => signer.publicKey)
        )
      )
    ),
    workspaceHttpRouterOptions
  );
  servers.push(server);
  return server.handler;
};

/** Calls `handler` on `path`. */
export const call = (
  path: string,
  handler: (request: Request) => Promise<Response>,
  init: RequestInit = {}
) => handler(new Request(`http://localhost${path}`, init));

/** Headers carrying a scheduler-invoker token with `claims`. */
export const bearer = async (claims: Record<string, unknown> = {}) => ({
  authorization: `Bearer ${await tokenFor(claims)}`,
});

const tasksAudience = "https://tasks-worker.workspace.test";
const tasksInvoker = "tasks-invoker";

/** A production tasks worker's invoker settings. */
export const tasksEnvironment = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  WORKSPACE_TASKS_AUDIENCE: tasksAudience,
  WORKSPACE_TASKS_INVOKER_EMAIL: tasksInvoker,
};

/** Headers carrying a tasks-invoker token with `claims`. */
export const tasksBearer = (claims: Record<string, unknown> = {}) =>
  bearer({ aud: tasksAudience, email: tasksInvoker, ...claims });
