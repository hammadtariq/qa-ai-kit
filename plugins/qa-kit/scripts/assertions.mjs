// Shared helper: pull every assertion matcher call out of a test file's text.
// A matcher call is ".toX(...)" or ".not.toX(...)" with its full argument list,
// e.g. `.toHaveText('Order placed')` or a multi-line `.toMatchAriaSnapshot(`...`)`.
// Locator changes inside expect(...) do not change the matcher, so healing a
// selector passes, while changing an expected value or deleting an assertion does not.

const MATCHER_START = /\.(?:not\s*\.\s*)?(?:resolves\s*\.\s*|rejects\s*\.\s*)?to[A-Z][A-Za-z]*\s*\(/g;

function scanCall(text, openIdx) {
  // openIdx points at "(". Return index just after the matching ")", skipping strings.
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i++;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\\') i++;
        i++;
      }
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return text.length;
}

// The text with // and /* */ comments blanked out (strings kept), so a commented-out assertion counts as removed.
function stripComments(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const start = i++;
      while (i < text.length && text[i] !== ch) i += text[i] === '\\' ? 2 : 1;
      out += text.slice(start, ++i);
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
      out += ' ';
    } else out += text[i++];
  }
  return out;
}

// Each matcher with what stands before its expect on that line ("await"), so putting the assertion behind
// `if (false)` or `return;` on the same line reads as a change too.
// The call, not the word: a locator's text may say "expect" too.
const EXPECT_CALL = /\bexpect(?:\.\w+)?\s*\(/g;

export function extractMatchers(source) {
  const out = [];
  if (!source) return out;
  const text = stripComments(source);
  const expects = [...text.matchAll(EXPECT_CALL)].map((e) => e.index);
  MATCHER_START.lastIndex = 0;
  let m;
  while ((m = MATCHER_START.exec(text))) {
    const open = m.index + m[0].length - 1;
    const end = scanCall(text, open);
    const at = expects.findLast((i) => i < m.index) ?? -1;
    const lead = at === -1 ? '' : text.slice(text.lastIndexOf('\n', at) + 1, at).replace(/\s+/g, ' ').trim();
    const matcher = text.slice(m.index, end).replace(/\s+/g, ' ').trim();
    out.push(lead ? `${lead} expect(…)${matcher}` : matcher);
  }
  return out;
}

// Ways to stop a test before its assertions run. test.fixme is left out: the healer's rules ask for it.
const EXITS = [['return;', /\breturn\s*(?:;|$)/gm], ['test.skip(', /\btest(?:\.describe)?\.skip\s*\(/g]];
const countOf = (source, re) => (stripComments(source || '').match(re) || []).length;

// Matchers present in `before` that are missing (removed or changed) in `after`, plus any early exit the edit adds
// (a bare `return;` or a test.skip above an assertion switches it off without touching it).
export function removedMatchers(before, after) {
  const counts = new Map();
  for (const x of extractMatchers(after)) counts.set(x, (counts.get(x) || 0) + 1);
  const removed = [];
  for (const x of extractMatchers(before)) {
    const n = counts.get(x) || 0;
    if (n > 0) counts.set(x, n - 1);
    else removed.push(x);
  }
  for (const [name, re] of EXITS) if (countOf(after, re) > countOf(before, re)) removed.push(`added: ${name}`);
  return removed;
}

export const TEST_FILE = /(?:\.(?:spec|test)\.[cm]?[jt]sx?$)|(?:\.setup\.[cm]?[jt]s$)/;
