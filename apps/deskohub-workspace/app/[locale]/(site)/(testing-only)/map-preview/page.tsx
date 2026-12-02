import { connection } from "next/server";
import { Suspense } from "react";
import { m } from "@/features/i18n";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { runStandaloneWorkspaceEffect } from "@/shared/backend/standalone-workspace-effect";
import { generateWorkspaceLocationMapImage } from "@/shared/backend/workspace-location-map";
import {
  workspaceFormattedAddress,
  workspaceGoogleDirectionsUrl,
  workspaceLocationMapImageOptions,
} from "@/shared/utils";

export default async function WorkspaceMapPreviewPage() {
  return (
    <Suspense fallback={null}>
      <WorkspaceMapPreviewContent />
    </Suspense>
  );
}

async function WorkspaceMapPreviewContent() {
  await connection();
  const locale = await getRequestLocale();
  const image = await generateWorkspaceLocationMapImage().pipe(
    runStandaloneWorkspaceEffect("workspaceLocationMap.preview")
  );
  const imageSrc = `data:image/jpeg;base64,${image.toString("base64")}`;

  return (
    <main className="min-h-dvh bg-page-warm px-4 py-10 text-navy-blue">
      <h1 className="sr-only">
        {m.checkoutEmailLocationHeading({}, { locale })}
      </h1>
      <div className="mx-auto max-w-150 rounded-site-panel border border-border-warm bg-page-warm shadow-2xl shadow-navy-blue/12">
        <div className="px-5 py-4.5">
          <div className="mb-1.75 font-extrabold text-site-accent-ink text-xs uppercase tracking-[0.16em]">
            {m.checkoutEmailLocationHeading({}, { locale })}
          </div>
          <a
            className="inline-block font-bold text-navy-blue text-md leading-[1.45] no-underline"
            href={workspaceGoogleDirectionsUrl}
            rel="noopener noreferrer"
            target="_blank"
          >
            {workspaceFormattedAddress}
          </a>
        </div>
        {/* biome-ignore lint/performance/noImgElement: This preview renders a request-generated data URI. */}
        <img
          alt={m.checkoutEmailLocationHeading({}, { locale })}
          src={imageSrc}
          className="block h-auto w-full border-0"
          height={workspaceLocationMapImageOptions.height}
          width={workspaceLocationMapImageOptions.width}
        />
        <div className="bg-page-warm px-5 pt-0 pb-5.5 text-center">
          <a
            className="relative z-1 -mt-6 inline-block rounded-full border border-navy-blue bg-navy-blue px-7 py-3.5 text-center font-extrabold text-page-warm text-callout leading-5 no-underline"
            href={workspaceGoogleDirectionsUrl}
            rel="noopener noreferrer"
            target="_blank"
          >
            {m.checkoutEmailLocationMapLink({}, { locale })}
          </a>
        </div>
      </div>
    </main>
  );
}
