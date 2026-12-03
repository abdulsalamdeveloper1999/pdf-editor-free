// Shared find/replace primitives. Used by both the highlighter and Replace all,
// so the matching rule lives in exactly one place.
const fold = (s, matchCase) => (matchCase ? s : s.toLowerCase());

// Start index of every match in `str`, left to right, not overlapping.
export function matchIndexes(str, find, matchCase) {
  if (!find) return [];
  const h = fold(str, matchCase);
  const n = fold(find, matchCase);
  const at = [];
  for (let i = h.indexOf(n); i !== -1; i = h.indexOf(n, i + n.length)) at.push(i);
  return at;
}

export const countMatches = (str, find, matchCase) => matchIndexes(str, find, matchCase).length;

export function replaceMatches(str, find, replace, matchCase) {
  if (!find) return str;
  const h = fold(str, matchCase);
  const n = fold(find, matchCase);
  let out = '';
  let i = 0;
  for (let j = h.indexOf(n); j !== -1; j = h.indexOf(n, i)) {
    out += str.slice(i, j) + replace;
    i = j + n.length;
  }
  return out + str.slice(i);
}
