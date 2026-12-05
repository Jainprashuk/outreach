// A small fuzzy scorer for commands and pages: every typed word must appear in the
// text, as a prefix of a word (best), a substring, or a subsequence (worst).

function wordScore(word: string, hay: string): number {
  if (!word) return 0;
  const words = hay.split(/[^a-z0-9]+/);
  if (words.some(w => w === word)) return 6;
  if (words.some(w => w.startsWith(word))) return 4;
  if (hay.includes(word)) return 2;
  let i = 0;
  for (const ch of hay) if (ch === word[i]) i++;
  return i === word.length && word.length >= 3 ? 1 : -1;
}

/** Score of `query` against a title plus keywords; null when it doesn't match. */
export function score(query: string, title: string, keywords: string[] = []): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = title.toLowerCase();
  const hay = `${t} ${keywords.join(' ').toLowerCase()}`;
  let total = 0;
  for (const w of q.split(/\s+/)) {
    const s = wordScore(w, hay);
    if (s < 0) return null;
    total += s;
  }
  if (t.startsWith(q)) total += 5;
  return total;
}
