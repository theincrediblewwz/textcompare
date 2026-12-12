const symbols = new Set((
  'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa varkappa lambda mu nu xi '
  + 'pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega '
  + 'Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega '
  + 'alef aleph ell hbar infty partial nabla sum prod int iint iiint oint lim limsup liminf '
  + 'sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh exp ln log det min max sup inf '
  + 'forall exists emptyset varnothing cdots ldots vdots ddots prime degree'
).split(' '));
const operators = new Set((
  'le leq ge geq ne neq sim simeq approx equiv propto in notin subset subseteq supset supseteq setminus '
  + 'cup cap times cdot div pm mp to mapsto rightarrow leftarrow Rightarrow Leftrightarrow'
).split(' '));
const argumentsByCommand = new Map([
  ...'sqrt text mathrm mathbf mathbb mathcal mathit operatorname bar overline underline vec hat widehat tilde widetilde dot ddot boldsymbol'
    .split(' ').map((name) => [name, 1]),
  ...'frac dfrac tfrac binom'.split(' ').map((name) => [name, 2]),
]);

const candidates = /((?:[a-z][a-z\d+.-]{0,31}:\/\/|mailto:)[^\s<>]+)|\\[a-z]+|[a-z\d\p{Script=Greek}]+|[|(]/giu;
const atom = /\\([A-Za-z]+)|\d+(?:\.\d+)?|[A-Za-z\p{Script=Greek}](?![\p{Script=Latin}\p{Script=Greek}\d])/uy;
const script = /\\([A-Za-z]+)|[A-Za-z\d\p{Script=Greek}]/uy;
const binary = /[ \t]*(?:\\([A-Za-z]+)|<=|>=|!=|[-+*/=<>−×÷≤≥≠])[ \t]*/y;
const derivative = /'+(?=\()/y;
const singleSymbol = /^[A-Za-z\d\p{Script=Greek}]$/u;
const word = /[\w\p{Script=Latin}\p{Script=Greek}]/u;
const attached = /[\w\p{Script=Latin}\p{Script=Greek}@/\\$^]/u;

function matchAt(pattern, text, from) {
  pattern.lastIndex = from;
  return pattern.exec(text);
}

function joinedToWord(text, edge, direction) {
  const character = text.charAt(edge);
  return attached.test(character) || (/[.-]/.test(character) && word.test(text.charAt(edge + direction)));
}

function groupEnd(text, from, limit, open, close) {
  if (text[from] !== open) return from;
  let depth = 1;
  for (let index = from + 1; index < limit; index++) {
    if (text[index] === close) {
      if (--depth === 0) return index + 1;
    } else if (text[index] === open) depth++;
  }
  return from;
}

function operand(text, from, limit) {
  const match = matchAt(atom, text, from);
  const command = match?.[1];
  const open = text[from];
  let end = match ? atom.lastIndex : groupEnd(text, from, limit, open === '|' ? '|' : '(', open === '|' ? '|' : ')');
  if (end === from) return;
  let hasNotation = Boolean(command) || (open === '|' && singleSymbol.test(text.slice(from + 1, end - 1)));
  const arity = argumentsByCommand.get(command) ?? 0;
  if (command && !arity && !symbols.has(command) && !operators.has(command)) return;
  if (command === 'sqrt') end = groupEnd(text, end, limit, '[', ']');
  for (let index = 0; index < arity; index++) {
    while (end < limit && /[ \t]/.test(text.charAt(end))) end++;
    const next = groupEnd(text, end, limit, '{', '}');
    if (next === end) return;
    end = next;
  }
  if (match && !arity) {
    const prime = matchAt(derivative, text, end);
    const start = prime ? derivative.lastIndex : end;
    const next = groupEnd(text, start, limit, '(', ')');
    if (next > start) {
      end = next;
      hasNotation ||= Boolean(prime);
    }
  }
  const baseEnd = end;
  const firstScript = text.charAt(end);
  for (let index = 0; index < 2 && /[_^]/.test(text.charAt(end)); index++) {
    if (index === 1 && text[end] === firstScript) return;
    const start = end + 1;
    end = groupEnd(text, start, limit, '{', '}');
    if (end === start) {
      const value = matchAt(script, text, start);
      if (!value || (value[1] && !symbols.has(value[1]))) return;
      end = script.lastIndex;
    }
  }
  if (end <= limit) return { end, hasNotation: hasNotation || end > baseEnd };
}

function expressionEnd(text, from) {
  // Bare notation is for short inline expressions. Bound the lookahead on incomplete input.
  const limit = Math.min(text.length, from + 512);
  const first = operand(text, from, limit);
  if (!first) return from;
  let { end, hasNotation } = first;
  while (end < limit) {
    const separator = matchAt(binary, text, end);
    if (!separator || (separator[1] && !operators.has(separator[1]))) break;
    const next = operand(text, binary.lastIndex, limit);
    if (!next || (joinedToWord(text, next.end, 1) && !matchAt(binary, text, next.end))) break;
    end = next.end;
    hasNotation ||= next.hasNotation || Boolean(separator[1]) || /[≤≥≠]/.test(separator[0]);
  }
  return hasNotation && !joinedToWord(text, end, 1) ? end : from;
}

export function mayContainMath(text) {
  return /[$\\_^|≤≥≠]|'\(/.test(text);
}

export function* mathRanges(text, leftEscape = '', rightEscape = '') {
  if (!mayContainMath(text)) return;
  candidates.lastIndex = 0;
  for (let match; (match = candidates.exec(text));) {
    const from = match.index;
    if (match[1] || joinedToWord(text, from - 1, -1) || (from === 0 && attached.test(leftEscape))) continue;
    const end = expressionEnd(text, from);
    if (end === from || (end === text.length && attached.test(rightEscape))) continue;
    candidates.lastIndex = end;
    yield { from, end };
  }
}

function plainText(token) {
  // markdown-it splits a literal \alpha into a preserved \a escape and the rest of the word.
  // Real escapes such as \_ and escaped backslashes stay separate.
  return token?.type === 'text' || (token?.type === 'text_special' && token.info === 'escape' && /^\\[A-Za-z]$/.test(token.content));
}

function escapedNeighbor(token, index) {
  return token?.type === 'text_special' ? token.content.at(index) ?? '' : '';
}

function guessInline(children, Token) {
  const output = [];
  let links = 0;
  for (let from = 0; from < children.length;) {
    const first = children[from];
    if (first.type === 'link_open') links++;
    if (first.type === 'link_close') links--;
    if (links || !plainText(first)) {
      output.push(first);
      from++;
      continue;
    }
    const pieces = [first.content];
    let to = from + 1;
    while (plainText(children[to])) pieces.push(children[to++].content);
    const text = pieces.join('');
    const ranges = [...mathRanges(text, escapedNeighbor(children[from - 1], -1), escapedNeighbor(children[to], 0))];
    if (!ranges.length) {
      for (; from < to; from++) output.push(children[from]);
      continue;
    }
    const append = (type, tag, content) => {
      if (!content) return;
      const token = new Token(type, tag, 0);
      token.level = first.level;
      token.content = content;
      output.push(token);
    };
    let start = 0;
    for (const range of ranges) {
      append('text', '', text.slice(start, range.from));
      append('math_inline', 'math', text.slice(range.from, range.end));
      start = range.end;
    }
    append('text', '', text.slice(start));
    from = to;
  }
  return output;
}

export function bareMath(parser) {
  // Like Lumen's reader, guess only after Markdown has parsed code, links and explicit math.
  // Run before text_join so escaped punctuation and entities can still be distinguished.
  parser.core.ruler.before('text_join', 'bare_math', ({ tokens, Token }) => {
    for (const block of tokens) {
      if (block.type === 'inline' && block.children?.length) block.children = guessInline(block.children, Token);
    }
  });
}
