#!/usr/bin/env node
// Renders one short and uploads it back to the Worker. Needs Node 18+ and ffmpeg/ffprobe.
//
//   On GitHub Actions: started by the render-short workflow (reads the job from the event payload).
//   By hand (codespace/laptop): node scripts/shorts/render.mjs '<job url>' '<token>'
//     (the Worker logs this exact command when no GitHub token is configured)
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFfmpegArgs, clampRanges } from './ffmpeg-args.mjs';

function readJobPointer() {
  if (process.argv[2] && process.argv[3]) return { jobUrl: process.argv[2], token: process.argv[3] };
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath) {
    const payload = JSON.parse(readFileSync(eventPath, 'utf8')).client_payload ?? {};
    if (payload.job_url && payload.token) return { jobUrl: payload.job_url, token: payload.token };
  }
  throw new Error('usage: node scripts/shorts/render.mjs <job url> <token>');
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`${cmd} could not start: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status}): ${(r.stderr || '').slice(-1500)}`);
  return r.stdout;
}

function probe(file) {
  const info = JSON.parse(run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', file]));
  return {
    hasAudio: (info.streams ?? []).some((s) => s.codec_type === 'audio'),
    duration: Number(info.format?.duration ?? NaN),
  };
}

/**
 * PUT with retries on network errors only. A pooled keep-alive connection is often closed by the
 * server while ffmpeg runs, and fetch does not retry a request with a body by itself.
 */
async function upload(url, headers, body) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, { method: 'PUT', headers, body }); // fetch sets Content-Length
    } catch (err) {
      if (attempt >= 3) throw err;
      console.log(`upload attempt ${attempt} failed (${err.cause?.code ?? err.message}), retrying`);
      await new Promise((ok) => setTimeout(ok, 2000 * attempt));
    }
  }
}

async function main() {
  const { jobUrl, token } = readJobPointer();
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${token}`);
  if (!/^https?:\/\//.test(jobUrl)) throw new Error('job url must be http(s)');
  const auth = { authorization: `Bearer ${token}` };

  const jobRes = await fetch(jobUrl, { headers: auth });
  if (!jobRes.ok) throw new Error(`job fetch ${jobRes.status} (expired or already rendered?)`);
  const job = await jobRes.json();
  let failUrl = job.failUrl;

  try {
    const dir = mkdtempSync(join(tmpdir(), `short-${job.id}-`));
    const input = join(dir, 'source.mp4');
    const assPath = join(dir, 'subs.ass');
    const output = join(dir, 'short.mp4');

    const src = await fetch(job.sourceUrl);
    if (!src.ok) throw new Error(`source download ${src.status}`);
    writeFileSync(input, Buffer.from(await src.arrayBuffer()));
    writeFileSync(assPath, job.ass, 'utf8');

    const { hasAudio, duration } = probe(input);
    const keep = clampRanges(job.keep, duration);
    console.log(`short ${job.id}: source ${duration.toFixed(1)} s, audio ${hasAudio}, keeping ${keep.map((r) => `${r.from}-${r.to}`).join(', ')}`);
    run('ffmpeg', buildFfmpegArgs({ input, output, assPath, keep, hasAudio }));

    const size = statSync(output).size;
    console.log(`rendered ${(size / 1024 / 1024).toFixed(1)} MB, uploading`);
    const up = await upload(job.resultUrl, { ...auth, 'content-type': 'video/mp4' }, readFileSync(output));
    if (!up.ok) {
      failUrl = null; // the Worker rejected the upload itself; reporting would fail the same way
      throw new Error(`upload ${up.status}: ${(await up.text()).slice(0, 200)}`);
    }
    console.log('done');
  } catch (err) {
    const message = `${err.message ?? err}${err.cause ? ` (${err.cause.message ?? err.cause})` : ''}`;
    if (failUrl) await fetch(failUrl, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ error: message.slice(0, 300) }) }).catch(() => {});
    throw err;
  }
}

main().catch((err) => {
  console.error(err.message ?? err, err.cause ? `(${err.cause.message ?? err.cause})` : '');
  process.exit(1);
});
