import { installedRecordsFor } from "./preview-frontend-bootstrap.test-utils";

const { firstPreviewPair, publishPreviewPair } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/first-preview-publication.test-utils.mjs",
    import.meta.url
  ).href
);
const { migrationSample } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/verify-preview-migration.test-utils.mjs",
    import.meta.url
  ).href
);

export async function installedPair() {
  const { original, sibling } = await publishPreviewPair(
    firstPreviewPair({ installed: true })
  );
  const mock = original.sandbox;
  const before = mock.writes.length;
  const first = migrationSample(
    original.publication.provisioned,
    original.pr,
    original.journal
  );
  const second = migrationSample(
    sibling.publication.provisioned,
    sibling.pr,
    sibling.journal
  );
  const firstVersion = first.run.record;
  const secondVersion = second.run.record;
  return {
    mock,
    before,
    first,
    second,
    firstVersion,
    secondVersion,
    records: installedRecordsFor(firstVersion, secondVersion),
    versions: [firstVersion.identity.version, secondVersion.identity.version],
    bindings: [
      firstVersion.runtime.frontend(),
      secondVersion.runtime.frontend(),
    ],
  };
}
