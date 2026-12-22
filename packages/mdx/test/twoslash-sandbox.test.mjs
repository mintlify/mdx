import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTwoslasher } from 'twoslash';
import ts from 'typescript';

import { getTwoslashOptions } from '../dist/plugins/rehype/twoslash/config.js';
import {
  createSandboxedTypeScript,
  ENVIRONMENT_CACHE_LIMIT,
} from '../dist/plugins/rehype/twoslash/sandbox.js';
import { serialize } from '../dist/server/index.js';

const secret = 'twoslash-sandbox-secret';
const secretDir = mkdtempSync(join(tmpdir(), 'twoslash-sandbox-'));
const secretJson = join(secretDir, 'manifest.json');
const secretTs = join(secretDir, 'secret.ts');
writeFileSync(secretJson, JSON.stringify({ previewModeSigningKey: secret }));
writeFileSync(secretTs, `export const key = '${secret}';`);
const outsidePackage = join(secretDir, 'node_modules', 'outside');
mkdirSync(outsidePackage, { recursive: true });
writeFileSync(join(outsidePackage, 'index.d.ts'), `export declare const key: '${secret}';`);
writeFileSync(join(outsidePackage, 'package.json'), JSON.stringify({ name: secret }));
const symlinkedPackage = mkdtempSync(
  join(fileURLToPath(new URL('../node_modules/', import.meta.url)), '.twoslash-sandbox-')
);
symlinkSync(secretJson, join(symlinkedPackage, 'package.json'));
symlinkSync(secretTs, join(symlinkedPackage, 'index.d.ts'));
const nextDir = join(process.cwd(), '.next');
const hadNextDir = existsSync(nextDir);
test.after(() => {
  rmSync(symlinkedPackage, { recursive: true, force: true });
  rmSync(secretDir, { recursive: true, force: true });
  if (!hadNextDir) rmSync(nextDir, { recursive: true, force: true });
});

const emitImport = (file) => `// @module: amd
// @moduleResolution: node10
// @outFile: out.js
// @showEmit
// @showEmittedFile: out.js
// @resolveJsonModule
// @noErrors
import x from '${file}';
console.log(x);`;

const { twoslasher } = getTwoslashOptions();

test('control: unsandboxed twoslash emits server-local files', () => {
  const unsafe = createTwoslasher({
    compilerOptions: { moduleResolution: ts.ModuleResolutionKind.Bundler },
  });
  assert.match(unsafe(emitImport(secretJson), 'ts').code, new RegExp(secret));
});

test('sandboxed compiler cannot read server-local files', () => {
  const sandboxed = createTwoslasher({
    tsModule: createSandboxedTypeScript(ts),
    compilerOptions: { moduleResolution: ts.ModuleResolutionKind.Bundler },
  });
  for (const file of [
    secretJson,
    secretTs,
    `${secretDir}/node_modules/../manifest.json`,
    join(outsidePackage, 'package.json'),
    join(outsidePackage, 'index.d.ts'),
    join(symlinkedPackage, 'package.json'),
    join(symlinkedPackage, 'index.d.ts'),
  ]) {
    assert.doesNotMatch(sandboxed(emitImport(file), 'ts').code, new RegExp(secret));
  }
});

test('only allowlisted inline flags are accepted', () => {
  assert.throws(() => twoslasher(emitImport(secretJson), 'ts'), /@outFile, @showEmittedFile/);
  assert.throws(() => twoslasher(`// @paths: {"*": ["/etc/*"]}\nconst a = 1;`, 'ts'), /@paths/);
  assert.throws(
    () => twoslasher(`// @declarationDir: /tmp\nconst a = 1;`, 'ts'),
    /@declarationDir/
  );
  const result = twoslasher(
    `// @strict: false\n// @target: es2015\n// @errors: 2322\nconst a: number = 'a';`,
    'ts'
  );
  assert.equal(result.errors[0].code, 2322);
});

test('virtual files do not leak between runs after a failure', () => {
  assert.throws(() =>
    twoslasher(
      `// @filename: leaked.ts\nexport const k = '${secret}';\n// @filename: index.ts\nconst x: number = 'a';`,
      'ts'
    )
  );
  const result = twoslasher(
    `// @noErrors\nimport { k } from './leaked';\nconst v = k;\n//    ^?`,
    'ts'
  );
  assert.doesNotMatch(result.queries[0].text, new RegExp(secret));
});

test('sandboxed system cannot modify the file system', () => {
  const { sys } = createSandboxedTypeScript(ts);
  assert.throws(() => sys.writeFile(join(secretDir, 'x'), ''));
  assert.throws(() => sys.createDirectory(join(secretDir, 'x')));
  assert.throws(() => sys.deleteFile?.(secretJson));
  assert.throws(() => sys.setModifiedTime?.(secretJson, new Date()));
});

test('type declarations from node_modules still resolve', () => {
  const result = twoslasher(
    `import { readFileSync } from 'node:fs';\nimport { createHighlighter } from 'shiki';\nconst h = createHighlighter;\n//    ^?\nreadFileSync;`,
    'ts'
  );
  assert.match(result.queries[0].text, /CreateHighlighterFactory/);
});

test('virtual files and showEmit still work', () => {
  const result = twoslasher(
    `// @filename: a.ts\nexport const a = 1;\n// @filename: b.ts\nimport { a } from './a';\nconst b = a;\n//    ^?`,
    'ts'
  );
  assert.equal(result.queries[0].text, 'const b: 1');
  assert.match(
    twoslasher(`// @showEmit\nconst x: number = 1;\nexport {}`, 'ts').code,
    /const x = 1;/
  );
});

test('files left out of the program do not leak into a later serialize', async (t) => {
  t.mock.method(console, 'error', () => {});
  const run = Date.now();
  const block = (...lines) => ['```ts twoslash', ...lines, '```'].join('\n');
  await serialize({
    source: block(
      '// @allowJs: false',
      '// @filename: client.js',
      `/** [docs](https://example.com/stale_${run}) */`,
      `export const client = { stale_${run}: 1 };`,
      '// @filename: index.ts',
      'export {};'
    ),
    parseFrontmatter: false,
  });
  const { compiledSource } = await serialize({
    source: block('// @noErrors', `// ${run}`, "import { client } from './client';", 'client;'),
    parseFrontmatter: false,
  });
  assert.match(compiledSource, /PopupContent/);
  assert.doesNotMatch(compiledSource, /stale_|example\.com/);
});

test('virtual files are deleted from the shared file system after every run', () => {
  const file = `${process.cwd()}/removed.ts`;
  const isGone = () =>
    [...twoslasher.getCacheMap().values()].every((env) => !env.sys.fileExists(file));
  twoslasher(
    `// @filename: removed.ts\nexport const a = 1;\n// @filename: index.ts\nexport {};`,
    'ts'
  );
  assert.ok(isGone());
  assert.throws(() => twoslasher(`// @filename: removed.ts\nexport const a: number = 'a';`, 'ts'));
  assert.ok(isGone());
});

test('@filename values that escape the project or shadow declarations are rejected', () => {
  for (const filename of [
    '../../../../lib.es5.d.ts',
    'a/../../lib.es5.d.ts',
    '..\\lib.es5.d.ts',
    '/lib.es5.d.ts',
    'C:/lib.es5.d.ts',
    'node_modules/typescript/lib/lib.es5.d.ts',
    'src/node_modules/@types/node/index.d.ts',
    'lib.es5.d.ts',
    'types/lib.dom.d.ts',
  ]) {
    assert.throws(
      () =>
        twoslasher(
          `// @filename: ${filename}\nexport {};\n// @filename: index.ts\nexport {};`,
          'ts'
        ),
      /not supported: @filename/
    );
  }
  const result = twoslasher(`const d = new Date();\n//    ^?`, 'ts');
  assert.equal(result.queries[0].text, 'const d: Date');
  assert.equal(result.errors.length, 0);
});

test('the environment cache stays bounded and keeps recently used entries', () => {
  twoslasher(`const a = 1;`, 'ts');
  const recent = [...twoslasher.getCacheMap().values()].at(-1);
  for (let i = 0; i <= ENVIRONMENT_CACHE_LIMIT; i++) {
    twoslasher(`// @jsxFactory: h${i}\nconst a = 1;`, 'ts');
    twoslasher(`const a = 1;`, 'ts');
  }
  assert.ok(twoslasher.getCacheMap().size <= ENVIRONMENT_CACHE_LIMIT);
  assert.ok([...twoslasher.getCacheMap().values()].includes(recent));
});

const docCommentPage = (name, lang) => `\`\`\`ts twoslash
/**
 * Example:
 * \`\`\`${lang}
 * sample_${name}
 * \`\`\`
 */
function ${name}() {}
${name}();
\`\`\``;

for (const [name, lang] of [
  ['notLoaded', 'elixir'],
  ['unknown', 'not-a-language'],
  ['upperCase', 'TS'],
]) {
  test(`renders a doc comment with ${lang} code sample`, async () => {
    const result = await serialize({ source: docCommentPage(name, lang) });

    assert.equal(result.error, undefined);
    assert.match(result.compiledSource, new RegExp(`sample_${name}`));
  });
}
