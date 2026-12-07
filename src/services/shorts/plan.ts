/**
 * Pure helpers that turn a transcript and an AI edit into a render plan:
 * which parts of the clip to keep, captions on the new timeline, and an ASS subtitle file
 * (hook, captions, price bar, end card) that ffmpeg burns in. No I/O here, so it is easy to test.
 */
import type { Word } from '../llm-gateway';

export interface Range {
  from: number;
  to: number;
}

export interface Caption {
  start: number;
  end: number;
  text: string;
}

export const WIDTH = 1080;
export const HEIGHT = 1920;

const round = (n: number) => Math.round(n * 100) / 100;

/** Clamps to the clip, sorts, merges overlaps, drops tiny pieces and caps the total length. */
export function cleanRanges(input: Range[], duration: number | undefined, maxSeconds: number): Range[] {
  const limit = duration ?? Infinity;
  const sorted = input
    .map((r) => ({ from: Math.max(0, r.from), to: Math.min(limit, r.to) }))
    .filter((r) => Number.isFinite(r.from) && Number.isFinite(r.to) && r.to - r.from >= 1)
    .sort((a, b) => a.from - b.from);
  const merged: Range[] = [];
  for (const r of sorted) {
    const last = merged.at(-1);
    if (last && r.from <= last.to + 0.3) last.to = Math.max(last.to, r.to);
    else merged.push({ ...r });
  }
  const out: Range[] = [];
  let total = 0;
  for (const r of merged) {
    const len = Math.min(r.to - r.from, maxSeconds - total);
    if (len < 1) break;
    out.push({ from: round(r.from), to: round(r.from + len) });
    total += len;
  }
  return out;
}

/** Moves cut points to word boundaries so nobody is cut off mid-word. */
export function snapToWords(ranges: Range[], words: Word[]): Range[] {
  if (!words.length) return ranges;
  return ranges.map((r) => {
    const first = words.find((w) => w.end > r.from + 0.05);
    const last = [...words].reverse().find((w) => w.start < r.to - 0.05);
    const from = first && first.start >= r.from - 0.6 && first.start < r.to ? Math.max(0, first.start - 0.1) : r.from;
    const to = last && last.end <= r.to + 0.6 && last.end > from ? last.end + 0.15 : r.to;
    return { from: round(from), to: round(to) };
  });
}

export const totalLength = (ranges: Range[]): number => round(ranges.reduce((n, r) => n + (r.to - r.from), 0));

/** A word on the output timeline; `part` is the kept range it came from (captions never span a cut). */
export interface TimedWord extends Word {
  part?: number;
}

/** Words that fall inside the kept ranges, moved onto the output timeline. */
export function remapWords(words: Word[], ranges: Range[]): TimedWord[] {
  const out: TimedWord[] = [];
  let offset = 0;
  ranges.forEach((r, part) => {
    for (const w of words) {
      const mid = (w.start + w.end) / 2;
      if (mid < r.from || mid >= r.to) continue;
      out.push({ word: w.word, start: round(offset + Math.max(0, w.start - r.from)), end: round(offset + Math.min(r.to, w.end) - r.from), part });
    }
    offset += r.to - r.from;
  });
  return out;
}

/** Groups words into short caption lines (a few words each), the way reels are captioned. */
export function chunkCaptions(words: TimedWord[], o: { maxWords?: number; maxChars?: number; maxGap?: number; maxSeconds?: number } = {}): Caption[] {
  const maxWords = o.maxWords ?? 4;
  const maxChars = o.maxChars ?? 26;
  const maxGap = o.maxGap ?? 0.7;
  const maxSeconds = o.maxSeconds ?? 2.6;
  const chunks: TimedWord[][] = [];
  let cur: TimedWord[] = [];
  for (const w of words) {
    const prev = cur.at(-1);
    const chars = cur.reduce((n, x) => n + x.word.length + 1, 0) + w.word.length;
    const newPart = prev !== undefined && prev.part !== w.part;
    if (cur.length && (newPart || cur.length >= maxWords || chars > maxChars || w.start - prev!.end > maxGap || w.end - cur[0]!.start > maxSeconds)) {
      chunks.push(cur);
      cur = [];
    }
    cur.push(w);
  }
  if (cur.length) chunks.push(cur);

  const caps = chunks.map((c) => ({ start: c[0]!.start, end: c.at(-1)!.end, text: c.map((w) => w.word).join(' ') }));
  for (let i = 0; i < caps.length; i++) {
    const next = caps[i + 1];
    const c = caps[i]!;
    c.end = Math.max(c.end, c.start + 0.8); // readable for at least 0.8 s
    if (next) c.end = Math.min(c.end, next.start);
    c.start = round(c.start);
    c.end = round(c.end);
  }
  return caps.filter((c) => c.end > c.start);
}

export function assTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

/** Text safe for an ASS Dialogue line: no override blocks, no emoji (the fonts have none). */
export function assText(text: string): string {
  return text
    .replace(/\p{Extended_Pictographic}|️/gu, '')
    .replace(/[{}\\]/g, '')
    .replace(/\r?\n/g, '\\N')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface AssInput {
  hook: string;
  captions: Caption[];
  /** Price and place, shown the whole time. */
  info: string;
  /** Shown over the last 3 seconds when the length is known. */
  endCard?: string;
  total?: number;
  font?: string;
}

export function buildAss(i: AssInput): string {
  const font = i.font ?? 'Noto Sans Devanagari';
  const style = (name: string, size: number, primary: string, outline: string, back: string, borderStyle: number, outlineW: number, align: number, marginV: number) =>
    `Style: ${name},${font},${size},${primary},&H000000FF,${outline},${back},-1,0,0,0,100,100,0,0,${borderStyle},${outlineW},0,${align},70,70,${marginV},1`;
  const lines: string[] = [];
  const dialogue = (start: number, end: number, styleName: string, text: string) => {
    const t = assText(text);
    if (t && end > start) lines.push(`Dialogue: 0,${assTime(start)},${assTime(end)},${styleName},,0,0,0,,${t}`);
  };

  const hookEnd = Math.min(2.8, i.total ?? 2.8);
  dialogue(0, hookEnd, 'Hook', i.hook);
  for (const c of i.captions) dialogue(c.start, c.end, 'Caption', c.text);
  dialogue(0, i.total ?? 600, 'Info', i.info);
  if (i.endCard && i.total && i.total > 6) dialogue(i.total - 3, i.total, 'End', i.endCard);

  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${WIDTH}`,
    `PlayResY: ${HEIGHT}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    style('Hook', 84, '&H00FFFFFF', '&H00202A8B', '&H00202A8B', 3, 22, 8, 230),
    style('Caption', 72, '&H00FFFFFF', '&H00000000', '&H80000000', 1, 6, 2, 560),
    style('Info', 54, '&H00FFFFFF', '&H60000000', '&H60000000', 3, 18, 2, 170),
    style('End', 68, '&H00FFFFFF', '&H00202A8B', '&H00202A8B', 3, 26, 5, 0),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...lines,
    '',
  ].join('\n');
}
