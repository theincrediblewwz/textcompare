import { execFileSync } from 'node:child_process';
import { access, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';

if (process.platform !== 'darwin') throw new Error('请在 macOS 上打包 Mac 版。');

const root = fileURLToPath(new URL('../', import.meta.url));
const bonjourHelper = resolve(root, 'build/native/textcompare-bonjour');
await access(bonjourHelper);
const work = resolve(root, 'build/mac');
const stage = join(work, 'stage');
const iconset = join(work, 'Gaoxu.iconset');
const png = join(work, 'app.png');
const icns = join(work, 'Gaoxu.icns');
// Reusing the stage without clearing it also ships obsolete editor chunks and icons.
await rm(stage, { recursive: true, force: true });
await mkdir(stage, { recursive: true });
await mkdir(iconset, { recursive: true });
execFileSync('swift', [resolve(root, 'scripts/make-icon.swift'), png, resolve(root, 'scripts/brand-master.png')]);
for (const side of [16, 32, 128, 256, 512]) {
  for (const scale of [1, 2]) {
    const size = String(side * scale);
    const label = scale === 1 ? '' : '@2x';
    execFileSync('sips', ['-z', size, size, png, '--out', join(iconset, `icon_${side}x${side}${label}.png`)]);
  }
}
execFileSync('iconutil', ['-c', 'icns', iconset, '-o', icns]);

const { name, productName, version, main, type, dependencies, devDependencies } = JSON.parse(
  await readFile(resolve(root, 'package.json'), 'utf8'),
);
await writeFile(join(stage, 'package.json'), JSON.stringify({
  name, productName, version, main, type, dependencies: { diff: dependencies.diff },
}));
for (const path of ['desktop', 'server', 'shared', 'build/web', 'node_modules/diff']) {
  await cp(resolve(root, path), join(stage, path), { recursive: true });
}
await mkdir(join(stage, 'licenses'), { recursive: true });
await cp(resolve(root, 'LICENSE'), join(stage, 'licenses/TextCompare.txt'));
await cp(resolve(root, 'node_modules/bootstrap-icons/LICENSE'), join(stage, 'licenses/bootstrap-icons.txt'));
const bundled = execFileSync('npm', ['ls', '--all', '--omit=dev', '--parseable'], { cwd: root, encoding: 'utf8' });
for (const path of bundled.trim().split('\n').filter((entry) => entry.includes('/node_modules/'))) {
  const dependency = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
  const label = dependency.name.replace(/^@/, '').replaceAll('/', '-') + '-' + dependency.version;
  const files = await readdir(path, { withFileTypes: true });
  for (const file of files.filter((entry) => entry.isFile() && /^(?:license|licence|copying|notice)(?:[._-]|$)/i.test(entry.name))) {
    await cp(join(path, file.name), join(stage, 'licenses', label + '-' + file.name + '.txt'));
  }
}

const output = await packager({
  dir: stage,
  out: resolve(root, 'dist'),
  name: productName,
  platform: 'darwin',
  arch: process.arch,
  electronVersion: devDependencies.electron,
  electronZipDir: process.env.TEXTCOMPARE_ELECTRON_ZIP_DIR,
  appVersion: version,
  appBundleId: 'local.textcompare.app',
  appCategoryType: 'public.app-category.productivity',
  icon: icns,
  asar: true,
  extraResource: [bonjourHelper],
  extendInfo: {
    NSDocumentsFolderUsageDescription: '读取你保存在「文稿」中的版本系列，并在该文件夹中保存新版本和导出文件。',
    NSLocalNetworkUsageDescription: '在这台 Mac 上发现 Lumen，以便交换 Markdown 稿件。',
    NSBonjourServices: ['_tc-lumen-md._tcp'],
  },
  osxSign: {
    identity: '-',
    identityValidation: false,
    optionsForFile: () => ({ hardenedRuntime: false, signatureFlags: ['0x0'] }),
    preEmbedProvisioningProfile: false,
    continueOnError: false,
  },
  prune: false,
  overwrite: true,
});
for (const directory of output) console.log(join(directory, `${productName}.app`));
