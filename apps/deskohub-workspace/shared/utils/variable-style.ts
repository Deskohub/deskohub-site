import type { CSSProperties } from "react";

export type VariableStyle<T extends string> = CSSProperties & {
  [K in T as `--${K}`]: CSSProperties[keyof CSSProperties];
};
