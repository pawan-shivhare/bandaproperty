#!/usr/bin/env node
// Saves an API key into .dev.vars (gitignored) from a hidden prompt.
// Usage: npm run set-key            (default NVIDIA_API_KEY)
//        npm run set-key -- GROQ_API_KEY
// The key is never printed, logged or committed. Restart `npm run dev` afterwards.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline';

const FILE = new URL('../.dev.vars', import.meta.url);
const name = (process.argv[2] || 'NVIDIA_API_KEY').trim();
if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
  console.error(`Not a valid variable name: ${name}`);
  process.exit(1);
}

// Line-mode readline with echo muted, so console paste (Ctrl+V or right-click) works on Windows.
function askHidden(question) {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY) return reject(new Error('Run this in a terminal (needs a TTY for the hidden prompt).'));
    const rl = createInterface({ input: stdin, output: stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = (s) => {
      if (!muted) stdout.write(s);
    };
    rl.question(question, (answer) => {
      rl.close();
      stdout.write('\n');
      resolve(answer);
    });
    muted = true;
  });
}

let value = (await askHidden(`Paste ${name} (hidden, paste ONCE, then Enter): `)).replace(/[\s\x00-\x1f\x7f]/g, '');
// Nothing echoes, so people paste again: keep one copy if the same key was pasted several times.
for (let n = 2; n <= 10; n++) {
  if (value.length % n) continue;
  const part = value.slice(0, value.length / n);
  if (part.repeat(n) === value) {
    value = part;
    break;
  }
}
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
const hint = name === 'NVIDIA_API_KEY' && !value.startsWith('nvapi-') ? ' Warning: NVIDIA keys usually start with nvapi-; check the paste.' : '';
console.log(`Saved ${name} to .dev.vars (${value.length} chars).${hint} Restart npm run dev to use it.`);
