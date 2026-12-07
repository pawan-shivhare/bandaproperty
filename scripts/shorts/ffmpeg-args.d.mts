// Types for ffmpeg-args.mjs (plain JS so the GitHub runner needs no build step).
export interface Range {
  from: number;
  to: number;
}
export const WIDTH: number;
export const HEIGHT: number;
export const FPS: number;
export function clampRanges(keep: Range[], duration: number): Range[];
export function buildFfmpegArgs(o: { input: string; output: string; assPath: string; keep: Range[]; hasAudio: boolean }): string[];
export function escapeFilterValue(value: string): string;
