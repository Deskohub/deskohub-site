"use client";

import { showOpenedStageScript } from "./pass-checkout-stage";

/** In the page's HTML only: a script rendered in the browser never runs. */
export function PassCheckoutStageScript() {
  if (globalThis.window) return null;
  // biome-ignore lint/security/noDangerouslySetInnerHtml: a constant from source.
  return <script dangerouslySetInnerHTML={{ __html: showOpenedStageScript }} />;
}
