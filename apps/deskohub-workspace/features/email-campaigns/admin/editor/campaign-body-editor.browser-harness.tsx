import { campaignLocaleSchema } from "@deskohub/workspace-domain/features/email-campaigns/campaign-content";
import { Schema } from "effect";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { RouteLocaleProvider } from "@/features/i18n/route-locale";
import { Button } from "@/shared/components/ui/button";
import { CampaignBodyNode } from "../../body/campaign-body-document";
import { CampaignBodyEditor } from "./campaign-body-editor";

const mountPoint = document.getElementById("editor-root");
if (!mountPoint) throw new Error("The editor harness root is missing.");
const locale = Schema.decodeUnknownSync(campaignLocaleSchema)(
  mountPoint.dataset.locale
);
const decodeBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(CampaignBodyNode)
);

function ImageEditorHarness({
  initialBody,
}: {
  initialBody: CampaignBodyNode;
}) {
  const [value, setValue] = useState(initialBody);
  const [generation, setGeneration] = useState(0);
  return (
    <RouteLocaleProvider locale={locale}>
      <main className="mx-auto max-w-5xl p-4">
        <h1 className="mb-4 text-2xl">
          {locale === "cs-CZ" ? "Ukázka e-mailu" : "Email example"}
        </h1>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            localStorage.setItem("campaign-body", JSON.stringify(value));
          }}
        >
          <CampaignBodyEditor
            contentLocale={locale}
            key={generation}
            label="Body"
            onChange={setValue}
            value={value}
          />
          <Button type="submit">Save fixture</Button>
          <Button
            onClick={() => {
              setValue(decodeBody(localStorage.getItem("campaign-body")));
              setGeneration((current) => current + 1);
            }}
            type="button"
          >
            Reopen fixture
          </Button>
          <output className="hidden" data-testid="document">
            {JSON.stringify(value)}
          </output>
        </form>
        <iframe className="mt-4 h-150 w-full border" title="Email preview" />
      </main>
    </RouteLocaleProvider>
  );
}

createRoot(mountPoint).render(
  <ImageEditorHarness initialBody={decodeBody(mountPoint.dataset.document)} />
);
