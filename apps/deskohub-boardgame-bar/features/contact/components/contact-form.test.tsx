import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as React from "react";
import type { NativeContactState } from "@/features/contact/actions/contact";
import { renderOnLocaleRoute } from "@/features/gallery/components/gallery-render.test-utils";
import { m } from "@/features/i18n";
import { setBoardgameTestEnv } from "@/shared/testing/boardgame-test-env";

setBoardgameTestEnv();

let state: NativeContactState = { status: "idle" };
const serverAction = Object.assign(async () => state, {
  $$FORM_ACTION: () => ({
    name: "$ACTION_ID",
    action: "",
    method: "POST",
    encType: "multipart/form-data",
    data: null,
  }),
});
mock.module("react", () => ({
  ...React,
  useActionState: () => [state, serverAction, false],
}));
mock.module("@/features/contact/actions/contact", () => ({
  submitContactForm: async () => ({}),
  submitContactFormNatively: serverAction,
}));

let ContactForm: typeof import("./contact-form").ContactForm;

beforeAll(async () => {
  ({ ContactForm } = await import("./contact-form"));
});
beforeEach(() => {
  state = { status: "idle" };
});

const values = {
  name: "Test Person",
  email: "person@example.test",
  phone: "",
  message: "short",
};
const render = () =>
  renderOnLocaleRoute(<ContactForm initialValues={{ name: "Prefilled" }} />);

describe("ContactForm without scripts", () => {
  test("posts to the server with the page's language", () => {
    const html = render();

    expect(html).toMatch(/<form[^>]*method="POST"/);
    expect(html).toMatch(/<input type="hidden" name="locale" value="[^"]+"/);
    expect(html).toContain('value="Prefilled"');
  });

  test("shows what was typed beside what is wrong with it", () => {
    state = {
      status: "invalid",
      values,
      errors: { message: { type: "server", message: "Too short." } },
    };
    const html = render();

    expect(html).toContain('value="Test Person"');
    expect(html).toContain(">short</textarea>");
    expect(html).toContain("Too short.");
  });

  test("says that the message was sent and empties the form", () => {
    state = { status: "sent" };
    const html = render();

    expect(html).toMatch(/<p[^>]*role="status"/);
    expect(html).not.toContain("Prefilled");
    expect(html).not.toContain(Bun.escapeHTML(m["contact.submitFailed"]()));
  });

  test("keeps what was typed when sending failed", () => {
    state = { status: "failed", values };
    const html = render();

    expect(html).toMatch(/<p[^>]*role="alert"/);
    expect(html).toContain('value="Test Person"');
  });
});
