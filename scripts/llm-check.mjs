// Checks that every model in config/llm.json (default tasks and every profile) is reachable.
//   npm run llm:check            list each provider's models and mark what config uses
//   npm run llm:check -- --ping  also send a one-line test chat to every chat model
// Keys come from the environment or from .dev.vars, under each provider's keyEnv name.
import { existsSync, readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync('config/llm.json', 'utf8'));
const env = { ...process.env };
if (existsSync('.dev.vars')) {
  for (const line of readFileSync('.dev.vars', 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*"?([^"\n]*)"?\s*$/.exec(line);
    if (m && !env[m[1]]) env[m[1]] = m[2];
  }
}
const ping = process.argv.includes('--ping');

const used = new Map(); // "provider:model" → tasks (a profile's tasks as task@profile)
const mark = (routes, suffix) => {
  for (const [task, list] of Object.entries(routes)) {
    for (const id of list) used.set(id, [...(used.get(id) ?? []), `${task}${suffix}`]);
  }
};
mark(config.tasks, '');
for (const [name, routes] of Object.entries(config.profiles ?? {})) mark(routes, `@${name}`);

let problems = 0;
for (const [name, p] of Object.entries(config.providers)) {
  if (p.type !== 'openai-compatible') continue;
  const key = p.keyEnv ? env[p.keyEnv] : undefined;
  const auth = key ? { authorization: `Bearer ${key}` } : {};
  console.log(`\n${name} (${p.baseUrl})`);
  if (p.keyEnv && !key) {
    console.log(`  ✗ ${p.keyEnv} is not set`);
    problems++;
    continue;
  }
  let available = new Set();
  try {
    const res = await fetch(`${p.baseUrl}/models`, { headers: auth });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    available = new Set(((await res.json()).data ?? []).map((m) => m.id));
  } catch (err) {
    console.log(`  ✗ could not list models: ${err.message}`);
    problems++;
    continue;
  }
  for (const [id, tasks] of used) {
    if (!id.startsWith(`${name}:`)) continue;
    const model = id.slice(name.length + 1);
    const ok = available.has(model);
    if (!ok) problems++;
    let note = '';
    if (ok && ping && !tasks.some((t) => t.startsWith('transcribe'))) {
      const started = Date.now();
      try {
        const res = await fetch(`${p.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { ...auth, 'content-type': 'application/json' },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with the single word: ok' }], max_tokens: 200 }),
        });
        note = res.ok ? ` · ping ${Date.now() - started} ms` : ` · ping failed ${res.status}`;
        if (!res.ok) problems++;
      } catch (err) {
        note = ` · ping failed: ${err.message}`;
        problems++;
      }
    }
    console.log(`  ${ok ? '✓' : '✗ not available:'} ${model}  [${tasks.join(', ')}]${note}`);
  }
}
console.log(problems ? `\n${problems} problem(s). Edit config/llm.json to use models your keys can reach.` : '\nAll configured models are reachable.');
process.exit(problems ? 1 : 0);
