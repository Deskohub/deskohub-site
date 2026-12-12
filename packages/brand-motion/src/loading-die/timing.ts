/** How the die moves: a full tumble, an early turn, or a roll beside text. */
export type LoadingDieMotion = "tumble" | "quickFlip" | "inPlace";

/** Playback rate and loop length of the loading die documents. */
export interface LoadingDieTiming {
  readonly framesPerSecond: number;
  readonly frameCount: number;
}

export const loadingDieTiming: LoadingDieTiming = {
  framesPerSecond: 60,
  frameCount: 96,
};
