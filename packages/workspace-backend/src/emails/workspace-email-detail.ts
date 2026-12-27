export interface WorkspaceEmailDetail {
  readonly href?: string;
  readonly label: string;
  readonly value: string;
  /** Further values, each on its own line below `value`. */
  readonly lines?: readonly string[];
  /** A muted remark below the values. */
  readonly note?: string;
}
