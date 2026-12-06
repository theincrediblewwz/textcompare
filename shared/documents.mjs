export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const DOCUMENT_EXTENSIONS = /\.(?:md|markdown|mdown|mkd|txt)$/i;

export function documentTitle(document) {
  const heading = document.text.match(/^ {0,3}#\s+([^\r\n]+?)\s*#*\s*$/m)?.[1];
  const stem = document.name.replace(DOCUMENT_EXTENSIONS, '');
  return (heading || stem.replace(/[-_ .]+v\d+(?:\.\d+)*$/i, '') || '文档').trim().slice(0, 100);
}

export function reportFilename(title, version, baseVersion = version - 1) {
  const stem = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/g, '').slice(0, 60) || '差异报告';
  return version ? `${stem}-v${baseVersion}-to-v${version}.md` : `${stem}-差异报告.md`;
}
