import { describe, expect, test } from "bun:test";
import {
  type ActiveDeployment,
  selectSupersededDeployments,
} from "./cancel-superseded-vercel-deployments";

const active = (
  overrides: Partial<ActiveDeployment> & Pick<ActiveDeployment, "id">
): ActiveDeployment => ({
  projectId: "prj_workspace",
  name: "deskohub-workspace-site",
  created: 100,
  state: "QUEUED",
  target: null,
  ref: "feat/example",
  sha: "1".repeat(40),
  ...overrides,
});

describe("selectSupersededDeployments", () => {
  const headSha = "2".repeat(40);

  test("selects older-commit queued and building previews on the same branch", () => {
    const selected = selectSupersededDeployments(
      [
        active({ id: "old-queued", created: 10, state: "QUEUED" }),
        active({ id: "old-building", created: 20, state: "BUILDING" }),
        active({ id: "current", created: 30, sha: headSha }),
        active({ id: "other-branch", created: 15, ref: "feat/other" }),
        active({ id: "production", created: 15, target: "production" }),
        active({ id: "already-ready", created: 15, state: "READY" }),
      ],
      { branch: "feat/example", headSha }
    );

    expect(selected.map((item) => item.id)).toEqual([
      "old-queued",
      "old-building",
    ]);
  });

  test("cancels older duplicate deployments for the same head commit per project", () => {
    const selected = selectSupersededDeployments(
      [
        active({ id: "ws-older", projectId: "prj_ws", created: 10, sha: headSha }),
        active({ id: "ws-newer", projectId: "prj_ws", created: 20, sha: headSha }),
        active({ id: "portal-only", projectId: "prj_portal", created: 15, sha: headSha }),
      ],
      { branch: "feat/example", headSha }
    );

    expect(selected.map((item) => item.id)).toEqual(["ws-older"]);
  });

  test("ignores deployments without a commit sha", () => {
    const selected = selectSupersededDeployments(
      [active({ id: "no-sha", sha: undefined })],
      { branch: "feat/example", headSha }
    );

    expect(selected).toEqual([]);
  });
});
