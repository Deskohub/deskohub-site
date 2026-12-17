// A synthetic sandbox of one closed, drained preview that later pushes
// updated in place: every role moved to the incoming head, every historical
// revision retained, then its delivery retired one step at a time. Every
// value is a stub; nothing here reaches Google.
import {
  previewDeliveryStep, previewDeliverySteps, previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { putServiceRow } from "./cloud-run.test-utils.mjs";
import { changedSandbox, expectedFor, headOf } from "./changed-services.test-utils.mjs";
import { accountsFor, emptyEtags, grantedEtag, stepIndex } from "./delivery-services.test-utils.mjs";

export const workers = ["tasks-worker", "scheduler-worker"];

/** The heads of `generation` successive pushes: `generation - 1` earlier ones and the incoming one. */
export const headsAt = (generation) => {
  const chars = "123456789".slice(0, generation);
  return { history: [...chars.slice(0, -1)].map((char) => headOf(char)), incoming: headOf(chars.at(-1)) };
};

/**
 * An updated drained preview of PR `pr` at `afterStep`. Extends
 * `changedSandbox` with every role moved: `advance(step)` completes one
 * more delivery step, `expected()` the update's expectation without
 * `through`, `accounts(afterStep)` the foundation accounts that remain.
 */
export const updatedSandbox = ({ pr = 17, history = headsAt(2).history, incoming = headsAt(2).incoming, afterStep = null } = {}) => {
  const world = changedSandbox({ pr, history, incoming, through: "api" });
  const { desired, state, resources, live } = world;
  const putRow = (role) => {
    const { row } = putServiceRow(state, desired, previewServiceLogicalIds[role], {
      service: live[role].service, revision: live[role].revisions.at(-1),
    }, { serviceId: desired.resources.services[role], location: desired.resources.region, invokerIamDisabled: false });
    row.status = "updated";
    return row;
  };
  // Alchemy removes the row, then writes each parent again without it.
  world.advance = (stepId) => {
    const step = previewDeliveryStep(stepId);
    for (const { logicalId } of step.rows) state.objects.delete(world.rowKey(logicalId));
    if (step.kind === "grant" && workers.includes(step.target)) {
      const { policy } = live[step.target];
      delete policy.bindings;
      policy.etag = emptyEtags[step.target];
      putRow(step.target);
    }
    if (step.kind === "service") world.removeService(step.target);
  };
  world.removeService = (role) => {
    const { service, revisions } = live[role];
    resources.delete(service.name);
    for (const revision of revisions) resources.delete(revision.name);
    resources.delete(`${service.name}:getIamPolicy`);
  };
  world.putRow = putRow;
  world.expected = () => {
    const { through: _through, ...expected } = expectedFor(desired, { history, incoming, through: "api" });
    return expected;
  };
  world.accounts = (step = afterStep) => accountsFor(desired, step);
  for (const step of previewDeliverySteps.slice(0, stepIndex(afterStep) + 1)) world.advance(step.id);
  return world;
};

export { emptyEtags, grantedEtag, headOf };
