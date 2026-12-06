import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { customerMcpServerUrl } from "@/features/account/customer-agent-routes";
import { locales, m } from "@/features/i18n";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { DevelopersPage } from "./developers-page";

beforeAll(registerWorkspaceComponentTestEnv);
afterEach(cleanup);
afterAll(unregisterWorkspaceComponentTestEnv);

test.each(locales)("shows the developer interfaces in %s", (locale) => {
  const page = render(<DevelopersPage locale={locale} />);
  const title = page.getByRole("heading", { level: 1 }).textContent;

  for (const term of ["Deskohub Workspace", "API", "MCP", "dhw", "CLI"]) {
    expect(title).toContain(term);
  }
  expect(
    page.getAllByRole("heading", { level: 2 }).map((node) => node.textContent)
  ).toEqual([
    m.developersMcpHeading({}, { locale }),
    m.developersWebMcpHeading({}, { locale }),
    m.developersHttpHeading({}, { locale }),
    m.developersCliHeading({}, { locale }),
  ]);
  expect(page.getByText(customerMcpServerUrl).tagName).toBe("CODE");
  expect(page.getByText("dhw auth --name <device>").tagName).toBe("CODE");
  expect(
    page
      .getByRole("link", { name: m.developersAssistantsLink({}, { locale }) })
      .getAttribute("href")
  ).toBe(`/${locale}/ai-assistants`);
});

test.each([
  {
    outcome: "success",
    failure: false,
    message: m.agentBookingMcpServerUrlCopied,
  },
  { outcome: "failure", failure: true, message: m.agentBookingCopyFailed },
])(
  "announces clipboard $outcome in a status region",
  async ({ failure, message }) => {
    const writeText = mock(async (_url: string) => {
      if (failure) throw new Error("Clipboard permission denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const locale = "en-US";
    const page = render(<DevelopersPage locale={locale} />);
    const statuses = page.getAllByRole("status");
    const toast = document.querySelector("[data-toast]");
    expect(toast?.parentElement === document.body).toBe(true);
    expect(statuses.every((status) => status.textContent === "")).toBe(true);

    fireEvent.click(
      page.getByRole("button", {
        name: m.agentBookingCopyMcpServerUrl({}, { locale }),
      })
    );

    expect(writeText).toHaveBeenCalledWith(customerMcpServerUrl);
    await waitFor(() => {
      expect(statuses.map((status) => status.textContent)).toContain(
        message({}, { locale })
      );
      expect(document.querySelector("[data-toast]") === toast).toBe(true);
    });
  }
);
