import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { basename, resolve } from 'node:path';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const web = resolve(root, 'build/web');
const assets = resolve(web, 'assets');
const katex = resolve(root, 'node_modules/katex/dist');
await mkdir(assets, { recursive: true });

if (process.platform === 'darwin') {
  const native = resolve(root, 'build/native');
  const compiler = spawnSync('/usr/bin/xcrun', ['--sdk', 'macosx', '--find', 'clang'], { encoding: 'utf8' });
  if (compiler.status === 0) {
    await mkdir(native, { recursive: true });
    execFileSync('/usr/bin/xcrun', ['--sdk', 'macosx', 'clang', '-O2', '-Wall', '-Wextra', '-Wno-unused-parameter',
      resolve(root, 'scripts/bonjour.c'), '-o', resolve(native, 'textcompare-bonjour')], { stdio: 'inherit' });
  }
}

const iconNames = [
  'fullscreen', 'fullscreen-exit', 'book', 'gear', 'copy', 'three-dots', 'pencil-square',
  'layout-split', 'journal-text', 'diagram-3', 'arrow-down', 'floppy', 'file-earmark-check',
  'arrow-clockwise', 'arrow-counterclockwise', 'arrow-left', 'arrow-right', 'chevron-left', 'clock-history', 'download',
  'file-earmark-arrow-up', 'file-earmark-text', 'files', 'folder2-open', 'plus-lg',
  'type-bold', 'type-italic', 'type-strikethrough', 'code-slash', 'link-45deg', 'list-ul', 'list-ol', 'quote',
];
const sourceIcon = (name) => resolve(root, 'node_modules/bootstrap-icons/icons', `${name}.svg`);
const styleSources = ['prosemirror-view/style/prosemirror.css', 'katex/dist/katex.min.css']
  .map((name) => resolve(root, 'node_modules', name));
styleSources.push(resolve(root, 'client/styles.css'));
const styles = await Promise.all(styleSources.map((path) => readFile(path, 'utf8')));
const fontNames = (await readdir(resolve(katex, 'fonts'))).filter((name) => name.endsWith('.woff2'));
await mkdir(resolve(assets, 'fonts'), { recursive: true });

const [bundle] = await Promise.all([
  build({
    absWorkingDir: root,
    entryPoints: {
      app: 'client/app.mjs', 'compare-worker': 'client/compare-worker.mjs',
      'preview-worker': 'client/preview-worker.mjs',
    },
    bundle: true,
    minify: true,
    format: 'esm',
    splitting: true,
    chunkNames: 'chunk-[hash]',
    metafile: true,
    target: ['chrome112', 'safari17'],
    outdir: assets,
    legalComments: 'inline',
  }),
  copyFile(resolve(root, 'client/index.html'), resolve(web, 'index.html')),
  writeFile(resolve(assets, 'styles.css'), styles.join('\n')),
  copyFile(resolve(root, 'client/brand.png'), resolve(assets, 'brand.png')),
  ...iconNames.map((name) => copyFile(sourceIcon(name), resolve(assets, `${name}.svg`))),
  ...fontNames.map((name) => copyFile(resolve(katex, 'fonts', name), resolve(assets, 'fonts', name))),
]);
const emitted = new Set(Object.keys(bundle.metafile.outputs).map((path) => basename(path)));
const staleChunks = (await readdir(assets)).filter((entry) => /^chunk-[a-zA-Z0-9_-]+\.js$/.test(entry) && !emitted.has(entry));
await Promise.all(staleChunks.map((entry) => rm(resolve(assets, entry))));
