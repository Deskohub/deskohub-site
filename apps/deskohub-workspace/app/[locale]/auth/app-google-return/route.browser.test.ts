import { expect, test } from "bun:test";
import { chromium } from "@playwright/test";
import { GET } from "./route";

test("the Google return reloads the app in the same tab with only the outcome", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const origin = "https://workspace.example.test";
    const callback = `${origin}/cs-CZ/auth/app-google-return`;
    const signIn = `${origin}/app/sign-in?google=return`;
    const response = GET();
    const body = await response.text();
    await page.route(`${origin}/**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: route.request().url().startsWith(callback) ? body : "App loaded",
      })
    );
    for (const [query, result] of [
      ["", ""],
      [
        "?error=access_denied&error_description=ignored",
        "&error=access_denied",
      ],
      ["?error=unknown&returnTo=/other", "&error=failed"],
      ["?error=access_denied&error=unknown", "&error=failed"],
    ] as const) {
      await page.goto(callback + query, { waitUntil: "commit" });
      await page.getByText("App loaded").waitFor();
      expect(page.url()).toBe(signIn + result);
    }
  } finally {
    await browser.close();
  }
});
