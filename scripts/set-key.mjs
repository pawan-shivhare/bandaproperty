#!/usr/bin/env node
// Saves an API key into .dev.vars (gitignored) with a masked prompt.
// Usage: npm run set-key            (asks which key, default NVIDIA_API_KEY)
//        npm run set-key -- GROQ_API_KEY
// The key is never printed, logged or committed. Restart `npm run dev` afterwards.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { stdin, stdout } from 'node:process';

const FILE = new URL('../.dev.vars', import.meta.url);
const name = (process.argv[2] || 'NVIDIA_API_KEY').trim();
if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
  console.error(`Not a valid variable name: ${name}`);
  process.exit(1);
}

function askMasked(question) {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY) return reject(new Error('Run this in a terminal (needs a TTY for the masked prompt).'));
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length) {
            value = value.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          value += ch;
          stdout.write('*');
        }
      }
    };
    stdin.on('data', onData);
  });
}

const value = (await askMasked(`Paste ${name} (hidden): `)).trim();
if (!value) {
  console.error('Nothing entered, .dev.vars not changed.');
  process.exit(1);
}

const lines = existsSync(FILE) ? readFileSync(FILE, 'utf8').split(/\r?\n/) : [];
const line = `${name}=${value}`;
const at = lines.findIndex((l) => l.startsWith(`${name}=`));
if (at >= 0) lines[at] = line;
else {
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  lines.push(line);
}
writeFileSync(FILE, lines.join('\n') + '\n');
console.log(`Saved ${name} to .dev.vars (${value.length} chars). Restart npm run dev to use it.`);
