export declare function verifyReplacementAccess(input: {
  readonly prNumber: number;
  readonly deploymentId: string;
  readonly phase: "services" | "frontend";
  readonly request: (url: string, init: RequestInit) => Promise<Response>;
  readonly accessToken: string;
  readonly createTime: string;
  readonly etag: string;
  readonly policyEtag: string;
}): Promise<boolean>;
