import { describe, expect, it } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { botScreenedSignInPaths } from "@deskohub/workspace-backend/features/account/auth/bot-screened-sign-in";
import { botIdProtectedRoutes } from "./protected-routes";

const bookingFormPages = join(
  import.meta.dir,
  "../../app/[locale]/(site)/(minimal-header)/reservation"
);

describe("botIdProtectedRoutes", () => {
  it("covers every booking form page", () => {
    // Each static page directly under /reservation is a booking form that
    // submits through the BotID-verified prepare-pay-state action.
    const bookingFormPaths = readdirSync(bookingFormPages, {
      withFileTypes: true,
    })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          readdirSync(join(bookingFormPages, entry.name)).includes("page.tsx")
      )
      .map((entry) => `/*/reservation/${entry.name}`);
    const protectedPaths = botIdProtectedRoutes.map(({ path }) => path);

    expect(bookingFormPaths.length).toBeGreaterThan(0);
    expect(protectedPaths).toEqual(expect.arrayContaining(bookingFormPaths));
  });

  it("sends the challenge with every sign-in the auth guard screens", () => {
    expect(botIdProtectedRoutes).toEqual(
      expect.arrayContaining(
        botScreenedSignInPaths.map((path) => ({
          path: `/api/auth${path}`,
          method: "POST",
        }))
      )
    );
  });
});
