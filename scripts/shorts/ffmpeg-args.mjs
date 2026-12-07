// Builds the ffmpeg command for a short. Pure (no I/O), so it is unit-tested.
// Cuts the kept ranges, joins them, fits the clip into 1080x1920 over a blurred copy of itself
// (landscape and portrait both work) and burns in the subtitles (hook, captions, price bar, end card).

export const WIDTH = 1080;
export const HEIGHT = 1920;
export const FPS = 30;

/** Clamps ranges to the real clip length (ffprobe), dropping anything under half a second. */
export function clampRanges(keep, duration) {
  if (!Number.isFinite(duration) || duration <= 0) return keep;
  return keep.map((r) => ({ from: r.from, to: Math.min(r.to, duration) })).filter((r) => r.to - r.from >= 0.5);
}

/**
 * @param {{ input: string, output: string, assPath: string, keep: {from:number,to:number}[], hasAudio: boolean }} o
 * @returns {string[]} arguments for ffmpeg
 */
export function buildFfmpegArgs(o) {
  if (!o.keep.length) throw new Error('nothing to keep');
  const f = [];
  o.keep.forEach((r, i) => {
    f.push(`[0:v]trim=start=${r.from}:end=${r.to},setpts=PTS-STARTPTS[v${i}]`);
    f.push(o.hasAudio ? `[0:a]atrim=start=${r.from}:end=${r.to},asetpts=PTS-STARTPTS[a${i}]` : `[1:a]atrim=start=0:end=${(r.to - r.from).toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`);
  });
  const n = o.keep.length;
  f.push(`${o.keep.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${n}:v=1:a=1[vc][ac]`);
  f.push('[vc]split[bg][fg]');
  f.push(`[bg]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${WIDTH}:${HEIGHT},boxblur=24:2,setsar=1[bgb]`);
  f.push(`[fg]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease,setsar=1[fgs]`);
  f.push(`[bgb][fgs]overlay=(W-w)/2:(H-h)/2,fps=${FPS},ass=${escapeFilterValue(o.assPath)},format=yuv420p[vout]`);

  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', o.input,
    ...(o.hasAudio ? [] : ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo']),
    '-filter_complex', f.join(';'),
    '-map', '[vout]', '-map', '[ac]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
    '-movflags', '+faststart',
    o.output,
  ];
}

/** The subtitle path goes into the filtergraph as-is, so only plain paths are allowed (temp dirs are). */
export function escapeFilterValue(value) {
  if (!/^[\w./-]+$/.test(value)) throw new Error(`unsafe path for the subtitles filter: ${value}`);
  return value;
}
