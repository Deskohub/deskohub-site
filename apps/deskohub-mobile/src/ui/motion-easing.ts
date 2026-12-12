export const clampProgress = (value: number) => Math.max(0, Math.min(1, value));
export const smoothStep = (value: number) => {
  const progress = clampProgress(value);
  return progress * progress * (3 - 2 * progress);
};
