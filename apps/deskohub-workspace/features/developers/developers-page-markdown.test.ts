import { expect, test } from "bun:test";
import { Effect } from "effect";
import { locales, m } from "@/features/i18n";
import { serializeMarkdown } from "@/shared/markdown/markdown";
import { markdownPlainText } from "@/shared/markdown/markdown.test-utils";
import { developersPageMarkdown } from "./developers-page-markdown";

test.each(locales)(
  "renders the developer guide as Markdown in %s",
  (locale) => {
    const markdown = serializeMarkdown(
      Effect.runSync(developersPageMarkdown(locale))
    );

    expect(markdown).toStartWith(`# ${m.developersTitle({}, { locale })}\n`);
    const text = markdownPlainText(markdown);
    for (const value of [
      "https://workspace.deskohub.cz/api/mcp",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/api/mcp",
      "/.well-known/oauth-authorization-server/api/auth",
      "list_offerings",
      "check_availability",
      "get_quote",
      "show_booking",
      "start_reservation",
      "get_reservation_status",
      "list_my_reservations",
      "reservations:create",
      "reservations:read",
      "prepare_reservation",
      "/api/mcp/web",
      "/api/customer/*",
      "x-deskohub-client: workspace-customer-api",
      "GET /api/workspace/availability",
      "kind=table",
      "kind=meeting-room",
      "mode=table-slots&date=YYYY-MM-DD&seats=4",
      "mode=start-times&date=YYYY-MM-DD&duration=hour:1",
      "/api/v1/cli/*",
      "DHW_BASE",
      "dhw auth --name <device>",
    ]) {
      expect(text).toContain(value);
    }
    expect(markdown).toContain(
      "](https://workspace.deskohub.cz/ai-assistants)"
    );
  }
);
