export const headingLevel = (token) => token.meta?.headingLevel ?? Number(token.tag.slice(1));
export const numericHeading = /^( {0,3})#([1-9]\d{0,2}) $/;

export function headingAttributes(level) {
  return { role: 'heading', 'aria-level': level, 'data-heading-level': level };
}

export function deepHeadings(parser) {
  parser.block.ruler.before('heading', 'deep_heading', (state, line, _end, silent) => {
    if (state.sCount[line] - state.blkIndent >= 4) return false;
    const start = state.bMarks[line] + state.tShift[line];
    const end = state.eMarks[line];
    if (state.src.charCodeAt(start + 6) !== 35) return false;
    const contentStart = state.skipChars(start, 35);
    const level = contentStart - start;
    if (level < 7 || (contentStart < end && !/[\t ]/.test(state.src[contentStart]))) return false;
    if (silent) return true;

    state.line = line + 1;
    const opening = state.push('heading_open', 'div', 1);
    opening.map = [line, state.line];
    opening.markup = state.src.slice(start, contentStart);
    opening.meta = { headingLevel: level };
    opening.attrs = Object.entries(headingAttributes(level)).map(([name, value]) => [name, String(value)]);
    const inline = state.push('inline', '', 0);
    inline.content = state.src.slice(contentStart, end).replace(/[\t ]+$/, '')
      .replace(/[\t ]+#+$/, '').replace(/^[\t ]+/, '');
    inline.map = opening.map;
    inline.children = [];
    state.push('heading_close', 'div', -1).markup = opening.markup;
    return true;
  }, { alt: ['paragraph', 'reference', 'blockquote'] });
}
