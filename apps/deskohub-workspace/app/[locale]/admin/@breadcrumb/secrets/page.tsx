import { AdministrationBreadcrumb } from "@/features/administration/breadcrumb.server";

export default function SecretsBreadcrumb() {
  return <AdministrationBreadcrumb segments={["secrets"]} />;
}
