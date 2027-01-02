import { afterEach, describe, expect, test } from "bun:test";
import { areCampaignExecutionControlsAvailable } from "./installed-campaign-controls.server";
import {
  createInstalledPreviewScope,
  withManualPreviewEnv,
} from "./installed-campaign-controls.test-utils";

const previewScope = createInstalledPreviewScope();

describe("areCampaignExecutionControlsAvailable", () => {
  afterEach(async () => {
    await previewScope.dispose();
  });

  test("returns true on ordinary hosts and manual preview environments", async () => {
    expect(areCampaignExecutionControlsAvailable()).toBe(true);
    expect(
      await withManualPreviewEnv(async () =>
        areCampaignExecutionControlsAvailable()
      )
    ).toBe(true);
  });

  test("returns false across active, closed, and stale installed preview scopes and recovers for subsequent ordinary requests", async () => {
    const preview = await previewScope.open();

    const active = await preview.run("/en-US/admin/email-campaigns", async () =>
      areCampaignExecutionControlsAvailable()
    );
    expect(active).toBe(false);

    const stale = await preview.runInStaleContinuation(
      "/en-US/admin/email-campaigns",
      async () => areCampaignExecutionControlsAvailable()
    );
    expect(stale).toBe(false);

    const closed = await preview.runAfterClose(
      "/en-US/admin/email-campaigns",
      async () => areCampaignExecutionControlsAvailable()
    );
    expect(closed).toBe(false);

    // Request-time derivation: an ordinary request afterwards is unaffected.
    expect(areCampaignExecutionControlsAvailable()).toBe(true);
  });
});
