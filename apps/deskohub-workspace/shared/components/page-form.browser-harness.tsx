import { Suspense, useEffect, useState } from "react";
import { hydrateRoot } from "react-dom/client";
import { Controller, useForm } from "react-hook-form";
import { PageForm } from "./page-form";
import { Input } from "./ui/input";

/** The forms hydrate in a Suspense boundary, as they do on most pages. */
export const EarlyEntryPage = () => (
  <Suspense>
    <EarlyEntryForms />
  </Suspense>
);

/** One form per way a field can hold its text. */
function EarlyEntryForms() {
  const form = useForm({ defaultValues: { registered: "", controlled: "" } });
  const [local, setLocal] = useState("");
  const [isReady, setIsReady] = useState(false);
  useEffect(() => setIsReady(true), []);

  return (
    <main data-ready={isReady}>
      <PageForm form={form}>
        <Input aria-label="registered" {...form.register("registered")} />
        <Controller
          control={form.control}
          name="controlled"
          render={({ field }) => <Input aria-label="controlled" {...field} />}
        />
        <output>{JSON.stringify(form.watch())}</output>
      </PageForm>
      <PageForm
        earlyFields={["local"]}
        onEarlyEntries={(entries) =>
          setLocal(String(entries.get("local") ?? local))
        }
      >
        <Input
          aria-label="local"
          name="local"
          onChange={(event) => setLocal(event.target.value)}
          value={local}
        />
        <output>{JSON.stringify({ local })}</output>
      </PageForm>
    </main>
  );
}

// The test renders the same forms to server HTML, where there is no page.
const mountPoint = globalThis.document?.getElementById("page-form-root");
if (mountPoint) hydrateRoot(mountPoint, <EarlyEntryPage />);
