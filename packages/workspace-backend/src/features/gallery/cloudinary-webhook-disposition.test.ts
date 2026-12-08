import { expect, test } from "bun:test";
import {
  CloudinaryWebhookAuthError,
  CloudinaryWebhookValidationError,
} from "@deskohub/cloudinary";
import { Effect } from "effect";
import { reportWebhookRefusal } from "../../shared/backend/webhook-disposition";
import {
  cloudinaryWebhookDisposition,
  cloudinaryWebhookRefusal,
} from "./cloudinary-webhook-disposition";

const respond = async (
  error: CloudinaryWebhookAuthError | CloudinaryWebhookValidationError
) => {
  const { status, body } = await Effect.runPromise(
    reportWebhookRefusal(cloudinaryWebhookRefusal(error))
  );
  return { status, body: JSON.stringify(body) };
};

test("answers an unauthenticated delivery with 401 and the verifier's message", async () => {
  await expect(
    respond(new CloudinaryWebhookAuthError({ message: "Missing signature" }))
  ).resolves.toEqual({
    status: 401,
    body: '{"error":"Unauthorized","message":"Missing signature"}',
  });
  expect(cloudinaryWebhookDisposition.CloudinaryWebhookAuthError.severity).toBe(
    "warning"
  );
});

test("answers an invalid payload with 400 and keeps the payload out of logs", async () => {
  const error = new CloudinaryWebhookValidationError({
    message: "Invalid JSON",
    payload: "cloudinary-payload-sentinel",
    cause: new Error("cloudinary-cause-sentinel"),
  });

  const { status, body } = await respond(error);

  expect(status).toBe(400);
  expect(body).toBe('{"error":"Invalid payload","message":"Invalid JSON"}');
  const refusal = cloudinaryWebhookRefusal(error);
  expect(refusal.cause).toBeUndefined();
  expect(refusal.details).toBeUndefined();
  expect(
    cloudinaryWebhookDisposition.CloudinaryWebhookValidationError.severity
  ).toBe("warning");
});
