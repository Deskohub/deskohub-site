import type { CSSProperties } from "react";

export type VariableStyle<T extends string> = CSSProperties & {
  [K in T as `--${K}`]: Required<CSSProperties>[keyof CSSProperties];
};
