import { deploymentSecretWorld } from "./deployment-secret.test-utils.mjs";
import { accessToken, bucket } from "./secret-container.test-utils.mjs";

// A synthetic versioned state bucket holding one deployment's record-stack
// secret row: the original empty container, then the row Alchemy rewrites
// once the runtime readers are granted. Only a generation-pinned media GET
// for a stored version answers; everything else is logged and refused.
export function containerHistory({ pr = 17, deploymentId } = {}) {
  const empty = deploymentSecretWorld({ pr, deploymentId, phase: "empty" });
  const granted = deploymentSecretWorld({ pr, deploymentId: empty.input.deploymentId, phase: "services" });
  const versions = new Map();
  let next = 500;
  const put = (key, body) => {
    const generation = String(++next);
    if (!versions.has(key)) versions.set(key, new Map());
    versions.get(key).set(generation, structuredClone(body));
    return generation;
  };
  const original = put(empty.key, empty.row);
  const calls = [];
  const hooks = [];
  const storage = `https://storage.googleapis.com/storage/v1/b/${bucket}/o/`;
  let answer = (target) => {
    const url = new URL(target);
    const name = decodeURIComponent(url.href.slice(storage.length).split("?")[0]);
    const stored = url.href.startsWith(storage) && url.searchParams.get("alt") === "media" &&
      versions.get(name)?.get(url.searchParams.get("generation"));
    return stored
      ? Response.json(structuredClone(stored), { headers: { "x-goog-generation": url.searchParams.get("generation") } })
      : Response.json({ error: { code: 404, message: "No such object" } }, { status: 404 });
  };
  const request = async (target, init = {}) => {
    calls.push({ target: String(target), init });
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (init.method !== "GET" || init.body !== undefined) return Response.json({}, { status: 405 });
    const response = await answer(String(target), init);
    for (const hook of hooks) hook(String(target));
    return response;
  };
  return {
    desired: empty.desired,
    deploymentId: empty.input.deploymentId,
    key: empty.key,
    original,
    emptyRow: empty.row,
    grantedRow: granted.row,
    secret: empty.secret,
    versions,
    calls,
    hooks,
    put,
    respond: (handler) => { answer = handler; },
    request,
    input: {
      desired: empty.desired,
      deploymentId: empty.input.deploymentId,
      generation: original,
      createTime: empty.secret.createTime,
      etag: empty.secret.etag,
      accessToken,
      request,
    },
  };
}

/** The media URL of one generation of a key, as the reader must ask for it. */
export const mediaUrl = (key, generation) =>
  `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(key)}?alt=media&generation=${generation}`;
