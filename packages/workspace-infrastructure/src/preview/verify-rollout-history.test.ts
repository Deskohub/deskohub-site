import { expect, test } from "bun:test";
import { previewAction } from "./preview-environment.test-utils";

const { handoffPreviewApproval, verifyPreviewChange } = await previewAction(
  "preview-change-handoff"
);
const { previewChangeKey } = await previewAction("preview-change-journal");
const { drainedForChange, handoffFixture } = await import(
  new URL("./preview-change-handoff.test-utils.mjs", import.meta.url).href
);

test("the handoff starts and remains usable only with one matching image and revision history", async () => {
  const current = await drainedForChange();
  const { previous } = current;
  const old = previewChangeKey(
    previous.environment_id,
    previous.version.head_sha
  );
  for (const kind of [
    "history",
    "images",
    "revisions",
    "late-history",
    "late-images",
    "late-revisions",
  ]) {
    const { options, hooks, journals, changes, readOnly } =
      handoffFixture(current);
    const late = kind.startsWith("late");
    if (late)
      expect((await handoffPreviewApproval(options)).state).toBe(
        "change-approved"
      );
    let requested = false;
    if (kind.endsWith("history")) journals.at(old).softDeleted.push("799");
    hooks.during = (url: URL) => {
      const images =
        kind.endsWith("images") && url.pathname.endsWith("/dockerImages");
      const revisions =
        kind.endsWith("revisions") &&
        url.pathname.endsWith("/services/-/revisions");
      if (images || revisions) {
        requested = true;
        return new Response(null, { status: 403 });
      }
    };
    const result = late
      ? await verifyPreviewChange(readOnly)
      : await handoffPreviewApproval(options);
    expect([kind, result.state]).toEqual([kind, "unknown"]);
    if (!kind.endsWith("history")) expect(requested).toBe(true);
    expect(changes).toEqual(late ? ["journal", "ledger"] : []);
  }
}, 90000);
