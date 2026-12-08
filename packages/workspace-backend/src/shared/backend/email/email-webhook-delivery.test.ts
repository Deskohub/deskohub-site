import { expect, test } from "bun:test";
import { EmailWebhookRefused } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import {
  emailWebhookRefusal,
  readEmailWebhookDelivery,
} from "./email-webhook-delivery";

const request = (headers: Record<string, string>, body = "{}") =>
  new Request("https://webhooks.workspace.test/webhooks/resend", {
    method: "POST",
    headers,
    body,
  });

test("reads the exact body and the provider's signature headers", async () => {
  const resend = await Effect.runPromise(
    readEmailWebhookDelivery(
      request(
        { "svix-id": "id", "svix-timestamp": "1", "svix-signature": "v1,s" },
        ' { "a": 1 }\n'
      ),
      "resend"
    )
  );
  const posthog = await Effect.runPromise(
    readEmailWebhookDelivery(
      request({ "webhook-id": "id", "svix-signature": "v1,s" }),
      "posthog"
    )
  );

  expect(resend).toEqual({
    body: ' { "a": 1 }\n',
    id: "id",
    timestamp: "1",
    signature: "v1,s",
  });
  expect(posthog).toEqual({
    body: "{}",
    id: "id",
    timestamp: null,
    signature: null,
  });
});

test("an unreadable body is null, for the receiver to refuse", async () => {
  const consumed = request({});
  await consumed.text();

  const delivery = await Effect.runPromise(
    readEmailWebhookDelivery(consumed, "resend")
  );

  expect(delivery.body).toBeNull();
});

test("a 500 refusal asks for a retry and a 400 or 401 rejects", () => {
  expect(
    emailWebhookRefusal(
      new EmailWebhookRefused({ status: 500, code: "secret_missing" })
    ).disposition
  ).toEqual({ kind: "retry", severity: "error" });
  expect(
    emailWebhookRefusal(
      new EmailWebhookRefused({ status: 401, code: "verification_failed" })
    ).disposition
  ).toEqual({ kind: "rejected", status: 401, severity: "error" });
  expect(
    emailWebhookRefusal(
      new EmailWebhookRefused({ status: 400, code: "payload_invalid" })
    ).disposition
  ).toEqual({ kind: "rejected", status: 400, severity: "error" });
});

test("a logs-only code stays out of the response", () => {
  expect(
    emailWebhookRefusal(
      new EmailWebhookRefused({
        status: 500,
        code: "secret_invalid",
        logsOnly: true,
      })
    ).codeVisibility
  ).toBe("logs-only");
  expect(
    emailWebhookRefusal(
      new EmailWebhookRefused({ status: 500, code: "body_unreadable" })
    ).codeVisibility
  ).toBeUndefined();
});
