import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const statements = Number(process.env.REVIEW_STATEMENTS ?? 16000);
const delay = Number(process.env.REVIEW_DELAY_MS ?? 900);
const selectedProfile = process.env.REVIEW_PROFILE;
const runs = Number(process.argv[2] ?? 5);
const revisions = process.argv.slice(3);
if (revisions.length === 0) revisions.push('base', 'main', 'head');

const root = new URL('./overlap-input/', import.meta.url);
await mkdir(root, { recursive: true });
const heavy = Array.from({ length: statements }, (_, i) =>
  `globalThis.consume({id:${i},value:${JSON.stringify(`entry ${i} ${'abcdefghi'.repeat(8)}`)},enabled:globalThis.enabled&&${i} % 2 === 0});`,
).join('\n');
await writeFile(new URL('heavy.js', root), heavy);
await writeFile(new URL('late.js', root), 'globalThis.consume({ id: -1 });\n');

const variants = new Map();
for (const revision of revisions) {
  const { rolldown } = await import(new URL(`./${revision}/packages/rolldown/dist/index.mjs`, import.meta.url));
  variants.set(revision, rolldown);
}

async function measure(rolldown, chunkImportMap, hookDelay, minify) {
  let start;
  let hookDone;
  const build = await rolldown({
    input: {
      heavy: fileURLToPath(new URL('heavy.js', root)),
      late: fileURLToPath(new URL('late.js', root)),
    },
    experimental: { chunkImportMap },
    plugins: [{
      name: 'delayed-light-chunk',
      async renderChunk(_code, chunk) {
        start ??= performance.now();
        if (chunk.name === 'late') {
          await setTimeout(hookDelay);
          hookDone = performance.now();
        }
      },
    }],
  });
  try {
    const output = await build.generate({ minify, entryFileNames: '[name]-[hash].js' });
    const end = performance.now();
    assert.ok(hookDone >= start);
    assert.equal(output.output.filter(chunk => chunk.type === 'chunk').length, 2);
    assert.equal(output.output.filter(chunk => chunk.type !== 'chunk').length, 0);
    const digest = createHash('sha256');
    for (const chunk of output.output) digest.update(chunk.fileName).update(chunk.code);
    return {
      hooks: Math.round(hookDone - start),
      afterHooks: Math.round(end - hookDone),
      total: Math.round(end - start),
      sha: digest.digest('hex'),
    };
  } finally {
    await build.close();
  }
}

const include = { include: 'unused-name' };
const profiles = [
  ['map', include, delay, true],
  ['control', false, delay, true],
  ['no-delay', include, 0, true],
  ['no-minify', include, delay, false],
].filter(([name]) => selectedProfile === undefined || name === selectedProfile);
assert.ok(profiles.length > 0, `Unknown profile: ${selectedProfile}`);
for (const rolldown of variants.values()) await measure(rolldown, include, 0, true);

const rows = [];
for (let run = 0; run < runs; run++) {
  for (const [name, map, hookDelay, minify] of profiles) {
    const rotation = run % revisions.length;
    for (const revision of [...revisions.slice(rotation), ...revisions.slice(0, rotation)]) {
      const row = { revision, profile: name, run, ...await measure(variants.get(revision), map, hookDelay, minify) };
      rows.push(row);
      console.log(JSON.stringify(row));
    }
  }
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
for (const [name] of profiles) {
  for (const revision of revisions) {
    const cell = rows.filter(row => row.profile === name && row.revision === revision);
    console.log(`${revision} ${name} (ms): hooks ${median(cell.map(row => row.hooks))}, after hooks ${median(cell.map(row => row.afterHooks))}, total ${median(cell.map(row => row.total))}`);
  }
}

const minified = rows.filter(row => row.profile !== 'no-minify');
if (minified.length > 0) assert.equal(new Set(minified.map(row => row.sha)).size, 1);
