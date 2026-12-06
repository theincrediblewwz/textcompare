export function richSource(source, original, edited, { blocks, serialize }) {
  if (original.eq(edited)) return source;
  const newline = source.match(/\r\n|\n|\r/)?.[0] ?? '\n';
  const format = (nodes) => serialize(nodes).replace(/\n/g, newline);
  const after = [];
  edited.forEach((node) => after.push(node));
  if (original.childCount !== blocks.length) return format(after);

  const locations = new Map();
  original.forEach((node, _offset, index) => locations.set(node, index));
  const ranges = blocks.map(({ from, to }) => ({
    from, end: to - (source.slice(from, to).match(/(?:\r\n|\n|\r)$/)?.[0].length ?? 0),
  }));
  const changes = [];
  let oldStart = 0;
  let newStart = 0;
  for (let index = 0; index <= after.length; index++) {
    const oldEnd = index === after.length ? original.childCount : locations.get(after[index]);
    if (oldEnd === undefined || oldEnd < oldStart) continue;
    const oldCount = oldEnd - oldStart;
    const newCount = index - newStart;
    if (oldCount === newCount) {
      for (let offset = 0; offset < oldCount; offset++) {
        const range = ranges[oldStart + offset];
        changes.push({ from: range.from, to: range.end, text: format([after[newStart + offset]]) });
      }
    } else if (oldCount) {
      const remaining = [];
      for (let item = oldStart + 1; item < oldEnd; item++) {
        const gap = source.slice(ranges[item - 1].end, ranges[item].from);
        if (gap.trim()) remaining.push(gap);
      }
      changes.push({
        from: ranges[oldStart].from, to: ranges[oldEnd - 1].end,
        text: format(after.slice(newStart, index)) + remaining.join(''),
      });
    } else {
      const before = ranges[oldStart];
      const from = before?.from ?? ranges.at(-1).end;
      const blocksText = format(after.slice(newStart, index));
      const separator = newline + newline;
      changes.push({ from, to: from, text: before ? blocksText + separator : separator + blocksText });
    }
    oldStart = oldEnd + 1;
    newStart = index + 1;
  }
  let cursor = 0;
  const parts = [];
  for (const change of changes) {
    parts.push(source.slice(cursor, change.from), change.text);
    cursor = change.to;
  }
  return parts.join('') + source.slice(cursor);
}
