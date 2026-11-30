import { describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { verifyResendWebhook } from "./resend-webhook";

const secretBytes = randomBytes(24);
const webhookSecret = `whsec_${secretBytes.toString("base64")}`;
const payload = JSON.stringify({ type: "email.delivered", data: {} });

const sign = (id: string, timestamp: string, body: string) =>
  `v1,${createHmac("sha256", secretBytes).update(`${id}.${timestamp}.${body}`).digest("base64")}`;

const signedHeaders = () => {
  const id = "msg_test";
  const timestamp = String(Math.floor(Date.now() / 1000));
  return { id, timestamp, signature: sign(id, timestamp, payload) };
};

describe("verifyResendWebhook", () => {
  test("returns the parsed event for a valid signature", () => {
    expect(
      verifyResendWebhook({
        apiKey: "re_test",
        webhookSecret,
        payload,
        headers: signedHeaders(),
      })
    ).toEqual(JSON.parse(payload));
  });

  test("throws for a tampered payload", () => {
    expect(() =>
      verifyResendWebhook({
        apiKey: "re_test",
        webhookSecret,
        payload: `${payload} `,
        headers: signedHeaders(),
      })
    ).toThrow();
  });
});
