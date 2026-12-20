import { deploymentSecretWorld } from "./deployment-secret.test-utils.mjs";
import { readPreviewDeploymentSecret } from "./environment-secret.mjs";

// A synthetic record stage at the start of one removal step, with the
// evidence `readPreviewDeploymentSecret` returned before it. `mark()` then
// writes what Alchemy's apply writes before any provider delete: each
// retained parent once without the retired edges, then each retired row
// once as `deleting`. Nothing here reaches Google.
export const phaseBefore = { frontend: "frontend", services: "services", container: "empty" };
const retiredReaders = { frontend: ["frontend"], services: ["api", "worker"], container: [] };

export async function retiringRecordWorld({ remove, pr, deploymentId } = {}) {
  const sample = deploymentSecretWorld({ phase: phaseBefore[remove], pr, deploymentId });
  const { world, key, keys, names } = sample;
  // Alchemy records the removal policy every retired row must carry.
  for (const path of [key, ...Object.values(keys)]) {
    world.putObject(path, { ...world.objects.get(path).body, removalPolicy: "destroy" });
  }
  const evidence = await readPreviewDeploymentSecret(sample.input);
  if (!evidence) throw new Error("synthetic record does not read as settled");
  const hold = (token = "held") => world.putObject(sample.lease, { token, expiresAt: Date.now() + 60_000 });
  const rowAt = (path) => structuredClone(world.objects.get(path).body);
  const rewrite = (path, edit) => {
    const row = rowAt(path);
    edit(row);
    world.putObject(path, row);
  };
  const retiredKeys = remove === "container" ? [key] : retiredReaders[remove].map((reader) => keys[reader]);
  const retiredIds = remove === "container"
    ? [sample.row.logicalId]
    : retiredReaders[remove].map((reader) => names.logicalIds[reader]);
  const dropEdges = () => {
    const gone = new Set(retiredIds);
    for (const path of [key, ...Object.values(keys)]) {
      if (retiredKeys.includes(path)) continue;
      const { downstream } = world.objects.get(path).body;
      if (downstream.some((edge) => gone.has(edge))) {
        rewrite(path, (row) => { row.downstream = row.downstream.filter((edge) => !gone.has(edge)); });
      }
    }
  };
  const markRetired = () => {
    for (const path of retiredKeys) rewrite(path, (row) => { row.status = "deleting"; });
  };
  const mark = () => {
    dropEdges();
    markRetired();
  };
  const expected = () => Object.fromEntries(retiredKeys.map((path, index) => [retiredIds[index], world.objects.get(path)]));
  return {
    ...sample, remove, evidence, hold, rowAt, rewrite, retiredKeys, retiredIds, dropEdges, markRetired, mark, expected,
    reading: () => ({
      desired: sample.desired,
      deploymentId: sample.input.deploymentId,
      remove,
      secret: evidence,
      accessToken: sample.input.accessToken,
      request: sample.input.request,
    }),
  };
}
