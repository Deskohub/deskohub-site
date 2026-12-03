import "./shared/polyfills/temporal-installed";

import { initBotId } from "botid/client/core";
import { getClientEnv } from "./client-env";
import { isEntryPackGiftSignInHash } from "./features/passes/entry-pack-gift-sign-in";
import {
  isEntryPackGiftSignInDocument,
  prepareEntryPackGiftSignInDocument,
} from "./features/passes/entry-pack-gift-sign-in.browser";
import { initializeWorkspaceBotId } from "./shared/bot-protection/bot-protection.policy.js";
import { botIdProtectedRoutes } from "./shared/bot-protection/protected-routes";

prepareEntryPackGiftSignInDocument();
initializeWorkspaceBotId(getClientEnv().NEXT_PUBLIC_VERCEL_ENV, () => {
  if (
    isEntryPackGiftSignInDocument() &&
    isEntryPackGiftSignInHash(window.location.hash)
  )
    return;
  initBotId({ protect: [...botIdProtectedRoutes] });
});
