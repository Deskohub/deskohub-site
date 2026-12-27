// The hostname of an immutable Workspace deployment. Branch aliases and other
// projects never match, so only a match may receive the bypass secret.
export const immutableWorkspaceDeploymentHost =
  /^deskohub-workspace(?:-site)?-[a-z0-9]{9}-[a-z0-9-]+\.vercel\.app$/;
