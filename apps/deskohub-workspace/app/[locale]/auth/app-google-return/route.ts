/**
 * A redirect from Google into /app/ can open Android's installed app and
 * strand the browser session. End that navigation here, outside App Links,
 * then reload the same document at the app's sign-in route. The app checks
 * the pending attempt before consuming a return.
 */
const returnPage = `<!doctype html>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<script>
  const errors = new URLSearchParams(location.search).getAll("error");
  const cancelled = errors.length === 1 && ["access_denied", "consent_required"].includes(errors[0]);
  const result = errors.length === 0 ? "" : cancelled ? "&error=access_denied" : "&error=failed";
  history.replaceState(null, "", "/app/sign-in?google=return" + result);
  location.reload();
</script>`;

export function GET() {
  return new Response(returnPage, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
