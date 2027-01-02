/** `Accept` headers of callers that keep the bare answer to an email link. */
export const programAcceptHeaders = [
  undefined,
  "*/*",
  "text/*",
  "text/*, */*;q=0.1",
  "application/json",
  "application/json, text/event-stream",
  "application/json,text/html;q=0.1",
  "application/json,text/html;q=0",
  "text/html;q=0,*/*",
  "text/markdown",
] as const;

/** `Accept` headers of people's browsers, which get a page. */
export const browserAcceptHeaders = [
  "text/html",
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
  "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
] as const;

export const acceptInit = (accept: string | undefined) => ({
  headers: new Headers(accept === undefined ? {} : { accept }),
});
