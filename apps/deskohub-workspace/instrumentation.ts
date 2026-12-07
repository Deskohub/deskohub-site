import "./shared/polyfills/temporal";

export async function register() {
  // Next inlines NEXT_RUNTIME, so the Edge bundle drops this import and the
  // Node.js APIs behind it. The Workspace serves nothing from the Edge runtime.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { registerNodeRuntime } = await import("./instrumentation-node");
    await registerNodeRuntime();
  }
}
