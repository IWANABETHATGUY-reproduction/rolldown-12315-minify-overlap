import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const baseDir = fileURLToPath(new URL('./', import.meta.url));
const count = Number(process.argv[2] ?? 8);
const variants = new Map();
for (const revision of ['base', 'main', 'head']) {
  variants.set(revision, await import(new URL(`./${revision}/packages/rolldown/dist/index.mjs`, import.meta.url)));
}

async function write(name, contents) {
  await mkdir(dirname(name), { recursive: true });
  await writeFile(name, contents);
}

function fixture(seed) {
  const order = (seed & 1) === 0 ? ['a', 'b'] : ['b', 'a'];
  const useAFromB = (seed & 2) === 0;
  const edit = (seed & 4) === 0 ? 'step()' : 'step() + step()';
  return {
    'main.mjs': `
      import { value, step } from './state.mjs';
      globalThis.record('entry:' + value);
      export async function run() {
        const first = await import('./${order[0]}.mjs');
        const before = first.read();
        const moved = ${edit};
        const second = await import('./${order[1]}.mjs');
        const again = await import('./${order[0]}.mjs');
        return [before, second.read(), moved, value, first === again];
      }
    `,
    'state.mjs': `
      globalThis.record('state');
      export let value = ${seed};
      export const step = () => ++value;
    `,
    'a.mjs': `
      import { value } from './state.mjs';
      globalThis.record('a:' + value);
      export const read = () => 'a:' + value;
    `,
    'b.mjs': `
      import { value } from './state.mjs';
      ${useAFromB ? "import {read as readA} from './a.mjs';" : ''}
      globalThis.record('b:' + value);
      export const read = () => 'b:' + value ${useAFromB ? '+ ":" + readA()' : ''};
    `,
  };
}

function runEntry(entry) {
  const runner = `
    import {pathToFileURL} from 'node:url';
    const events = [];
    globalThis.record = value => events.push(value);
    const mod = await import(pathToFileURL(process.argv[1]));
    const value = await (mod.run ?? mod.default.run)();
    console.log(JSON.stringify({events,value}));
  `;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', runner, entry], { encoding: 'utf8' }));
}

async function build(revision, source, cell, withHook) {
  const { rolldown, RolldownMagicString } = variants.get(revision);
  const { minify, sourcemap, format, mapping } = cell;
  const chunkImportMap = mapping === 'all' || (mapping === 'only-a' && { include: 'a' });
  const input = join(source, 'main.mjs');
  const dir = join(source, `${revision}-${format}-${mapping}-${minify}-${sourcemap}-${withHook}`);
  const ext = format === 'es' ? 'mjs' : 'cjs';
  let rendered = 0;
  let edited = 0;
  const plugins = [{
    name: 'render-chunk',
    async renderChunk(code) {
      await Promise.resolve();
      rendered++;
      return new RolldownMagicString(code).prepend('// chunk probe\n');
    },
  }];
  if (withHook) {
    plugins.push({
      name: 'render-bundle',
      async renderBundle(_options, bundle) {
        await Promise.resolve();
        assert.equal(rendered, Object.keys(bundle).length);
        for (const chunk of Object.values(bundle)) assert.match(chunk.code, /^\/\/ chunk probe/);
        edited++;
        const entry = Object.values(bundle).find(chunk => chunk.isEntry);
        return new Map([[entry.fileName, { code: new RolldownMagicString(entry.code).prepend('// bundle probe\n') }]]);
      },
    });
  }
  const bundle = await rolldown({ input, experimental: { chunkImportMap }, plugins });
  try {
    const result = await bundle.write({
      dir,
      format,
      minify,
      sourcemap,
      entryFileNames: `entries/[name]-[hash].${ext}`,
      chunkFileNames: `chunks/[name]-[hash].${ext}`,
    });
    assert.equal(edited, Number(withHook));
    const chunks = result.output.filter(output => output.type === 'chunk');
    assert.equal(chunks.length, rendered);
    const entry = chunks.find(chunk => chunk.isEntry);
    if (withHook && !minify) assert.match(entry.code, /^\/\/ bundle probe/);
    for (const chunk of chunks) {
      assert.equal(Boolean(chunk.map), sourcemap);
      assert.doesNotMatch(chunk.code, /!~\{\w+\}~/);
    }
    const map = result.output.find(output => output.fileName === 'importmap.json');
    if (map) {
      for (const [alias, target] of Object.entries(JSON.parse(String(map.source)).imports)) {
        const aliasFile = resolve(dir, `.${alias}`);
        const targetFile = resolve(dir, `.${target}`);
        if (aliasFile === targetFile) continue;
        await symlink(relative(dirname(aliasFile), targetFile), aliasFile).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
      }
    }
    return runEntry(join(dir, entry.fileName));
  } finally {
    await bundle.close();
  }
}

const cells = [];
for (const format of ['es', 'cjs']) {
  for (const mapping of (format === 'es' ? ['off', 'all', 'only-a'] : ['off'])) {
    for (const minify of [false, true]) {
      for (const sourcemap of [false, true]) cells.push({ format, mapping, minify, sourcemap });
    }
  }
}

const failures = [];
let comparisons = 0;
for (let seed = 0; seed < count; seed++) {
  const source = join(baseDir, 'matrix-input', String(seed));
  for (const [name, contents] of Object.entries(fixture(seed))) {
    await write(join(source, name), contents);
  }
  const native = runEntry(join(source, 'main.mjs'));
  for (const cell of cells) {
    for (const [revision, withHook] of [['base', false], ['main', false], ['head', false], ['head', true]]) {
      comparisons++;
      try {
        const actual = await build(revision, source, cell, withHook);
        assert.deepEqual(actual, native);
      } catch (error) {
        const failure = { seed, cell, revision, withHook, error: error.message };
        failures.push(failure);
        console.log(JSON.stringify(failure));
      }
    }
  }
}

const expected = runEntry(join(baseDir, 'matrix-input', '0', 'main.mjs'));
assert.throws(() => assert.deepEqual({ ...expected, events: expected.events.slice(1) }, expected));
console.log(JSON.stringify({ inputs: count, cellsEach: cells.length, comparisons, failures: failures.length, droppedEventControl: 'detected' }));
process.exitCode = Number(failures.length !== 0);
