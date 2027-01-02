import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { m } from "@/features/i18n";
import { setBoardgameTestEnv } from "@/shared/testing/boardgame-test-env";

setBoardgameTestEnv();
mock.module("server-only", () => ({}));
// A visitor without scripts has no locale cookie; the site's default is Czech.
mock.module("next/headers", () => ({
  cookies: mock(async () => ({ get: () => undefined })),
  headers: mock(async () => new Headers()),
}));

type ResendMessage = { readonly replyTo?: string; readonly subject: string };
const sent: ResendMessage[] = [];
let refused = false;
// Mocked at the vendor, because other test files share the email layer.
mock.module("resend", () => ({
  Resend: class {
    emails = {
      send: async (message: ResendMessage) => {
        if (refused) {
          return {
            data: null,
            error: { name: "validation_error", message: "Invalid request" },
          };
        }
        sent.push(message);
        return { data: { id: "synthetic-delivery" }, error: null };
      },
    };
  },
}));

const previousSettings = {
  EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
  EMAIL_API_KEY: process.env.EMAIL_API_KEY,
};
afterAll(() => {
  for (const [name, value] of Object.entries(previousSettings)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

let submitContactFormNatively: typeof import("./contact")["submitContactFormNatively"];
beforeAll(async () => {
  ({ submitContactFormNatively } = await import("./contact"));
});

const values = {
  name: "Test Person",
  email: "person@example.test",
  phone: "",
  message: "A made-up message.",
};
const formOf = (entries: Record<string, string>) => {
  const form = new FormData();
  for (const [name, value] of Object.entries(entries)) form.set(name, value);
  return form;
};
const submit = (entries: Record<string, string>) =>
  submitContactFormNatively({ status: "idle" }, formOf(entries));

beforeEach(() => {
  sent.length = 0;
  refused = false;
  process.env.EMAIL_PROVIDER = "resend";
  process.env.EMAIL_API_KEY = "re_test";
});

describe("submitContactFormNatively", () => {
  test("delivers the message and confirms it in the page's language", async () => {
    expect(await submit({ ...values, locale: "en-US" })).toEqual({
      status: "sent",
    });

    expect(sent.map(({ replyTo, subject }) => ({ replyTo, subject }))).toEqual([
      {
        replyTo: values.email,
        subject: m["contact.email.businessSubject"](
          { name: values.name },
          { locale: "cs-CZ" }
        ),
      },
      {
        replyTo: undefined,
        subject: m["contact.email.confirmationSubject"](undefined, {
          locale: "en-US",
        }),
      },
    ]);
  });

  test("returns what was typed and why it can't be sent", async () => {
    const typed = { ...values, message: "short" };

    expect(await submit({ ...typed, locale: "en-US" })).toEqual({
      status: "invalid",
      values: typed,
      errors: {
        message: {
          type: "server",
          message: m["contact.validation.message.minimum"](
            { min: 10 },
            { locale: "en-US" }
          ),
        },
      },
    });
    expect(sent).toEqual([]);
  });

  test("returns what was typed when the message can't be delivered", async () => {
    refused = true;

    expect(await submit({ ...values, locale: "en-US" })).toEqual({
      status: "failed",
      values,
    });
  });
});
