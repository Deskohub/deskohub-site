export declare function deploymentVersionScope(input: {
  readonly prNumber: number;
  readonly headRef: string;
  readonly deploymentId: string;
}): Readonly<{
  url: string;
  verify: (metadata: unknown) =>
    | Readonly<{ version: "1"; createTime: string; etag: string }>
    | undefined;
}> | undefined;
