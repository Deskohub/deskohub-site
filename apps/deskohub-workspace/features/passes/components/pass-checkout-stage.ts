export const passCheckoutStages = ["choose", "details", "pay"] as const;

export type PassCheckoutStage = (typeof passCheckoutStages)[number];

export type PassCheckoutAddress = {
  readonly step?: string | string[];
  readonly order?: string | string[];
};

/**
 * The step an address most likely opens. The form has the last word: an order
 * can have moved on since the address was made. `showOpenedStageScript` sends
 * this source to the browser, so it can't use anything outside itself.
 */
export const readPassCheckoutStage = ({
  step,
  order,
}: PassCheckoutAddress): PassCheckoutStage => {
  if (step === "pay" && order !== undefined) return "pay";
  return step === "details" || order !== undefined ? "details" : "choose";
};

/**
 * A prerendered page can't know its query, so it holds the placeholder of
 * every step. This shows the one the address opens, before the first paint.
 */
export const showOpenedStageScript = `{
  const stage = (${readPassCheckoutStage})(Object.fromEntries(new URLSearchParams(location.search)));
  for (const element of document.querySelectorAll("[data-pass-stage]")) element.hidden = element.dataset.passStage !== stage;
}`;
