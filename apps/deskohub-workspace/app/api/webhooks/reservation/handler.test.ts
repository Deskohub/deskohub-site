import { expect, mock, test } from "bun:test";
import { createReservationWebhook } from "./handler";

const secret = "synthetic-webhook-secret";
const send = (query: string, body = '[{"reservationid":123}]') =>
  new Request(`https://workspace.example/api/webhooks/reservation${query}`, {
    method: "POST",
    body,
  });

test.each(["", "?secret=incorrect"])(
  "rejects unauthorized callbacks (%s)",
  async (query) => {
    const schedule = mock();
    expect(
      (await createReservationWebhook(secret, schedule)(send(query))).status
    ).toBe(401);
    expect(schedule).not.toHaveBeenCalled();
  }
);

test("accepts a list and schedules each exact ID once", async () => {
  const schedule = mock();
  const post = createReservationWebhook(secret, schedule);
  const response = await post(
    send(
      `?secret=${secret}`,
      '[{"reservationid":9223372036854775807,"status":10},{"reservationid":123},{"reservationid":123}]'
    )
  );
  expect(response.status).toBe(202);
  expect(schedule).toHaveBeenCalledWith(
    new Set(["9223372036854775807", "123"])
  );
});

test("rejects an invalid list before scheduling", async () => {
  const schedule = mock();
  const response = await createReservationWebhook(
    secret,
    schedule
  )(send(`?secret=${secret}`, '[{"reservationid":123},{}]'));
  expect(response.status).toBe(400);
  expect(schedule).not.toHaveBeenCalled();
});
