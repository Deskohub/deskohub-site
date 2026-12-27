// The app's log line of the failed action, as the preview's log returns it.
export const failureLine = (
  answer: Record<string, unknown>,
  { cause = "PaymentProviderError", operation = "prepare-payment-retry" } = {}
) =>
  `timestamp=2026-11-02T10:00:01.000Z level=Error fiber=#1 message="Action failed" boundary=action operation=checkout.${operation} failureKind=failure error="${JSON.stringify(
    {
      _tag: "PaymentRetryUnavailableError",
      cause: { _tag: cause, cause: { _tag: "ExternalAPIError", ...answer } },
    }
  ).replaceAll('"', '\\"')}"`;

export const previewLogs = {
  baseUrl: "https://deskohub-workspace-site-synthetic.vercel.app",
  expectedHost: "deskohub-workspace-site-synthetic.vercel.app",
  vercelProjectId: "workspace-preview-project",
  vercelToken: "synthetic-token",
};

export const retryLogFetch = (message: string) =>
  Object.assign(
    async (input: URL | RequestInfo) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return Response.json(
        url.hostname === "api.vercel.com"
          ? {
              id: "dpl-synthetic",
              ownerId: "team-synthetic",
              projectId: previewLogs.vercelProjectId,
            }
          : {
              hasMoreRows: false,
              rows: [
                {
                  deploymentId: "dpl-synthetic",
                  logs: [{ message }],
                  requestId: "request-synthetic",
                  timestamp: "2026-11-02T10:00:01.000Z",
                },
              ],
            }
      );
    },
    { preconnect: () => {} }
  );
