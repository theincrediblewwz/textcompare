export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const DOCUMENT_EXTENSIONS = /\.(?:md|markdown|mdown|mkd|txt)$/i;
export const MAX_STEM_BYTES = 165;

export function versionFilename(name, number) {
  const stem = name.replace(DOCUMENT_EXTENSIONS, '').normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '-').trim();
  const base = stem.replace(/(?:[ ._-]+[Vv]\d+|V\d+|(?<=[^\x00-\x7f])v\d+)+$/, '').replace(/^\.+|[. ]+$/g, '');
  const suffix = `-V${number}`;
  const encoder = new TextEncoder();
  // A stored version also carries the v000000- prefix used by the Versions folder.
  let remaining = MAX_STEM_BYTES - 'v000000-'.length - suffix.length;
  let shortened = '';
  for (const character of base) {
    remaining -= encoder.encode(character).length;
    if (remaining < 0) break;
    shortened += character;
  }
  return (shortened.trim() || '文档') + suffix + '.md';
}

export function documentTitle(document) {
  const heading = document.text.match(/^ {0,3}#\s+([^\r\n]+?)\s*#*\s*$/m)?.[1];
  const stem = document.name.replace(DOCUMENT_EXTENSIONS, '');
  return (heading || stem.replace(/[-_ .]+v\d+(?:\.\d+)*$/i, '') || '文档').trim().slice(0, 100);
}

export function reportFilename(title, version, baseVersion = version - 1) {
  const stem = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/g, '').slice(0, 60) || '差异报告';
  return version ? `${stem}-v${baseVersion}-to-v${version}.md` : `${stem}-差异报告.md`;
}
