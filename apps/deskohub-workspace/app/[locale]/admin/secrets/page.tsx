import { Suspense } from "react";
import { AdministrationPage } from "@/features/administration/components";
import { SecretTable } from "@/features/secrets/admin/secret-table";
import { loadSecrets } from "@/features/secrets/admin/secrets.server";
import {
  SecretsLoading,
  SecretsPageHeader,
} from "@/features/secrets/admin/secrets-page-header";

export default function SecretsPage() {
  return (
    <AdministrationPage>
      <SecretsPageHeader />
      <Suspense fallback={<SecretsLoading />}>
        <SecretsContent />
      </Suspense>
    </AdministrationPage>
  );
}

async function SecretsContent() {
  return <SecretTable secrets={await loadSecrets()} />;
}
