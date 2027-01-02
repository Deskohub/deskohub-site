import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { customerMcpServerUrl } from "@/features/account/customer-agent-routes";
import { locales, m } from "@/features/i18n";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { getAiAssistantsGuide } from "../ai-assistants-guide";
import { AiAssistantsPage } from "./ai-assistants-page";

beforeAll(() => {
  registerWorkspaceComponentTestEnv();
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterWorkspaceComponentTestEnv();
});

describe.each(locales)("AiAssistantsPage in %s", (locale) => {
  const guide = getAiAssistantsGuide(locale);

  test("renders the title and one linkable section per guide section", () => {
    const view = render(<AiAssistantsPage locale={locale} />);

    expect(
      view.getByRole("heading", { level: 1, name: guide.title })
    ).toBeTruthy();
    const sections = view.container.querySelectorAll("section[id]");
    expect([...sections].map((section) => section.id)).toEqual(
      guide.sections.map((section) => section.id)
    );
    for (const section of guide.sections) {
      const region = view.getByRole("region", { name: section.heading });
      expect(region.id).toBe(section.id);
    }
  });

  test("fills every link tag and leaves no template syntax in the text", () => {
    const view = render(<AiAssistantsPage locale={locale} />);
    const text = view.container.textContent ?? "";

    expect(text).not.toMatch(/<\/?\w+>|\{\w+\}/);
    const hrefs = within(view.container)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(hrefs.toSorted()).toEqual(Object.values(guide.links).toSorted());
    for (const href of hrefs) {
      expect(
        href?.startsWith(`/${locale}/`) ||
          href?.startsWith("mailto:") ||
          href?.startsWith("https://")
      ).toBe(true);
    }
  });

  test("shows the MCP server URL once and copies it with one press", async () => {
    const writeText = mock(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const view = render(<AiAssistantsPage locale={locale} />);

    expect(
      [...view.container.querySelectorAll("code")].map(
        (code) => code.textContent
      )
    ).toEqual([customerMcpServerUrl]);
    fireEvent.click(
      view.getByRole("button", {
        name: m.agentBookingCopyMcpServerUrl({}, { locale }),
      })
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(customerMcpServerUrl)
    );
  });
});
