import { describe, expect, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { customerMcpServerUrl } from "@/features/account/customer-agent-routes";
import {
  getAgentBookingInstruction,
  getChatGptQuestionUrl,
} from "./agent-booking-assistants";

describe("agent booking assistants", () => {
  test("every locale's instruction names the customer MCP server", () => {
    for (const locale of supportedLocales) {
      expect(getAgentBookingInstruction(locale)).toContain(
        customerMcpServerUrl
      );
    }
  });

  test("every locale's ChatGPT link opens a chat that names our site, not the MCP server", () => {
    for (const locale of supportedLocales) {
      const url = new URL(getChatGptQuestionUrl(locale));
      expect(url.origin).toBe("https://chatgpt.com");
      const question = url.searchParams.get("q");
      expect(question).toContain(new URL(customerMcpServerUrl).origin);
      expect(question).not.toContain(customerMcpServerUrl);
    }
  });
});
