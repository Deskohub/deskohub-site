import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { ContactRpcs, layerCallerContextClient } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Result } from "effect";
import { RpcTest } from "effect/rpc";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { WorkspaceSessionAuthority } from "../account/auth/rpc-session";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { ContactService } from "./backend/contact.service";
import { contactRpcHandlersOver } from "./contact-rpc-handlers";

const submission = {
  name: "Synthetic Customer",
  email: testEmailAddress("contact-rpc"),
  message: "Synthetic contact message",
};

const submit = (delivery: Layer.Layer<ContactService>) =>
  Effect.runPromise(
    RpcTest.makeClient(ContactRpcs, { flatten: true }).pipe(
      Effect.flatMap((client) =>
        Effect.result(client("Contact.submit", submission))
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          contactRpcHandlersOver(delivery),
          CallerContextLive.pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(WorkspaceSessionAuthority, {
                  getSession: async () => null,
                }),
                Layer.mock(ReviewAccounts)({
                  isReviewAccount: () => Effect.succeed(false),
                })
              )
            )
          ),
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "de-DE",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        )
      )
    )
  );

test("delivers the submission in the caller's locale", async () => {
  const delivered: unknown[] = [];
  const result = await submit(
    Layer.mock(ContactService)({
      submit: (data, locale) =>
        Effect.sync(() => {
          delivered.push({ data, locale });
          return { ...data, locale, submittedAt: "2026-12-02T08:00:00Z" };
        }),
    })
  );
  expect(result).toEqual(Result.succeed(undefined));
  expect(delivered).toEqual([{ data: submission, locale: "de-DE" }]);
});

test("reads a delivery failure as the submission being unavailable", async () => {
  const result = await submit(
    Layer.mock(ContactService)({
      submit: () => Effect.die(new Error("Synthetic email outage")),
    })
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ContactSubmissionUnavailable" },
  });
});
