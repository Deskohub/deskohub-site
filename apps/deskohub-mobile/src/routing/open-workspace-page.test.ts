import { expect, mock, test } from "bun:test";

const open = mock(async (_url: string, _options: unknown) => ({
  type: "opened",
}));
mock.module("../auth/auth-client", () => ({
  apiOrigin: "https://preview.example",
}));
mock.module("./open-site-page", () => ({ openSitePage: open }));
const { openWorkspacePage } = await import("./open-workspace-page");

test("opens localized public pages and preserves the locale on a renewal return", async () => {
  await openWorkspacePage("/gallery", "sk-SK");
  expect(open).toHaveBeenLastCalledWith(
    "https://preview.example/sk-SK/gallery",
    { failIfBlocked: true }
  );
  await openWorkspacePage("/cs-CZ/passes/unlimited?renew=example");
  expect(open).toHaveBeenLastCalledWith(
    "https://preview.example/cs-CZ/passes/unlimited?renew=example",
    { failIfBlocked: true }
  );
});
test("rejects a return to a different origin before launching the browser", async () => {
  open.mockClear();
  await expect(openWorkspacePage("//elsewhere.example")).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
});
