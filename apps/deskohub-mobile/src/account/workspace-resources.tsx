import { publicHandoffs } from "@deskohub/workspace-ports";
import { useState } from "react";
import type { AppLocale } from "../i18n/app-locale";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { openWorkspacePage } from "../routing/open-workspace-page";
import { Button } from "../ui/controls";
import { ListGroup, ListRow } from "../ui/list";
import { Notice } from "../ui/notice";

const resource = (path: `/${string}`) => (locale: AppLocale) =>
  openWorkspacePage(path, locale);
const { resources } = publicHandoffs;
export const resourceLinks = {
  privacy: resource(resources.privacy.path),
  contact: resource(resources.contact.path),
  gallery: resource(resources.gallery.path),
  android: resource(resources.android.path),
};
export function WorkspaceResources() {
  const locale = useAppLocale();
  const [failed, setFailed] = useState(false);
  const labels: Record<
    keyof typeof resourceLinks,
    typeof m.account_contact_us
  > = {
    privacy: m.legal_documents_heading,
    contact: m.account_contact_us,
    gallery: m.account_workspace_gallery,
    android: m.account_workspace_android,
  };
  const row = (name: keyof typeof resourceLinks) => (
    <ListRow
      key={name}
      label={labels[name]({}, { locale })}
      onPress={() => {
        setFailed(false);
        return resourceLinks[name](locale).catch(() => setFailed(true));
      }}
    />
  );
  return (
    <>
      <ListGroup>
        {row("contact")}
        {row("gallery")}
        {row("android")}
        {row("privacy")}
      </ListGroup>
      {failed && (
        <Notice
          tone="error"
          message={m.assistants_help_open_failed({}, { locale })}
        />
      )}
    </>
  );
}

/** Public information must also be reachable before a session exists. */
export function SignInResources() {
  const locale = useAppLocale();
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <Button
        variant="quiet"
        label={m.account_workspace_about({}, { locale })}
        onPress={() => setExpanded((value) => !value)}
      />
      {expanded && <WorkspaceResources />}
    </>
  );
}
