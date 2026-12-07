import { DotyposService } from "@deskohub/dotypos";
import { Effect, Layer } from "effect";
import { connection } from "next/server";
import { Suspense } from "react";
import { WorkspaceDotyposRuntimeConfigLayer } from "@/shared/backend/config/dotypos.config";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { DotyposTablesPreview } from "./dotypos-tables-preview";

const DotyposLive = Layer.provide(
  DotyposService.Live,
  WorkspaceDotyposRuntimeConfigLayer
);

const loadTables = Effect.fn("dotyposTables.load")(function* () {
  const dotypos = yield* DotyposService;
  return yield* dotypos.getTables();
});

export default function DotyposTablesPreviewPage() {
  return (
    <Suspense fallback={null}>
      <DotyposTablesPreviewContent />
    </Suspense>
  );
}

async function DotyposTablesPreviewContent() {
  await connection();
  const tables = await loadTables().pipe(
    Effect.tapError((error) =>
      Effect.logError("Workspace Dotypos table preview load failed", error)
    ),
    Effect.provide(DotyposLive),
    runWorkspaceEffect("dotypos.tables-preview.load")
  );

  return (
    <main className="min-h-dvh bg-page-warm px-4 py-10 text-navy-blue">
      <div className="mx-auto max-w-7xl">
        <div className="mb-6">
          <p className="font-extrabold text-site-accent-ink text-xs uppercase tracking-[0.16em]">
            Testing-only preview
          </p>
          <h1 className="mt-2 font-black text-4xl tracking-tight">
            Dotypos table map
          </h1>
          <p className="mt-2 text-ink-secondary">
            Loaded {tables.length} tables from the workspace Dotypos service.
          </p>
        </div>

        <DotyposTablesPreview tables={tables} />
      </div>
    </main>
  );
}
