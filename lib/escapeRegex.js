// A user's text as a literal inside a RegExp. Several older files carry their own copy of
// this one-liner; new code uses this one.
function escapeRegex(s) {
  return String(s == null ? '' : s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Case-insensitive "contains" regex for a search box value, or null when there's nothing to search. */
function containsRegex(raw, { min = 1, max = 100 } = {}) {
  const q = String(raw == null ? '' : raw).trim().slice(0, max);
  if (q.length < min) return null;
  return new RegExp(escapeRegex(q), 'i');
}

module.exports = { escapeRegex, containsRegex };
