"use server";

import { entryPackGiftSignIn } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-gift-sign-in";
import { Effect, Layer, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { getAccountSectionPath } from "@/features/account/routes";
import { entryPackGiftInvitationWithTransport } from "@/features/passes/backend/passes-transport.server";
import { entryPackGiftSignInSecretPattern } from "@/features/passes/entry-pack-gift-sign-in";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";

const continueGiftSignIn = defineWorkspaceAction(
  {
    operation: "account.sign-in.entry-pack-gift",
    logInput: false,
    schema: Schema.toStandardSchemaV1(
      Schema.Struct({
        secret: Schema.String.check(
          Schema.isPattern(entryPackGiftSignInSecretPattern)
        ),
      })
    ),
  },
  Effect.fnUntraced(
    function* ({ secret }, { locale }) {
      const invitation = yield* entryPackGiftInvitationWithTransport({
        locale,
        secret,
      });
      if (!invitation) return undefined;

      const authentication = yield* CustomerAuthentication;
      const signIn = entryPackGiftSignIn(
        invitation,
        yield* authentication.currentUser
      );
      if (!signIn) return undefined;

      const { orderId, email, alreadySignedIn } = signIn;
      const query = new URLSearchParams({ pass: orderId });
      return {
        email,
        returnTo: `${getAccountSectionPath(locale, "passes")}?${query}`,
        alreadySignedIn,
      };
    },
    (effect) =>
      effect.pipe(
        Effect.provide(
          Layer.mergeAll(
            CustomerAuthentication.Default,
            WorkspaceDatabase.Default,
            SealedStateKeys.Default
          )
        )
      )
  )
);

export async function continueEntryPackGiftSignIn(input: {
  readonly secret: string;
}) {
  return continueGiftSignIn(input);
}
