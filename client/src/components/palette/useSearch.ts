// The palette's record search: debounced, cancels the request a newer keystroke made
// stale, and remembers recent answers so backspacing doesn't refetch.
import { useEffect, useRef, useState } from 'react';
import { searchApi, type SearchResult } from '../../lib/api';

const DEBOUNCE_MS = 150;
const CACHE_MAX = 20;

export function useSearch(query: string, enabled: boolean) {
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const cache = useRef(new Map<string, SearchResult[]>());

  useEffect(() => {
    const q = query.trim();
    if (!enabled || q.length < 2) { setResults([]); setLoading(false); setError(''); return; }
    const hit = cache.current.get(q.toLowerCase());
    if (hit) { setResults(hit); setLoading(false); return; }

    const ctrl = new AbortController();
    setLoading(true);
    // One quiet retry: a proxy hiccup (e.g. mid-deploy) answers with an HTML page.
    const fetchOnce = () => searchApi(q, ctrl.signal)
      .catch(e => { if (e?.name === 'AbortError') throw e; return searchApi(q, ctrl.signal); });
    const t = setTimeout(() => {
      fetchOnce()
        .then(r => {
          cache.current.set(q.toLowerCase(), r.results);
          if (cache.current.size > CACHE_MAX) cache.current.delete(cache.current.keys().next().value as string);
          setResults(r.results);
          setError('');
        })
        .catch(e => {
          if (e?.name === 'AbortError') return;
          // A non-JSON answer means the server wasn't reachable, not that the query was bad.
          setError(e instanceof SyntaxError || /JSON|Unexpected token/i.test(e?.message || '')
            ? 'Search is unavailable right now — try again in a moment'
            : (e?.message || 'Search failed'));
        })
        .finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    }, DEBOUNCE_MS);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [query, enabled]);

  /** Forget cached answers (after an action changed records). */
  const invalidate = () => cache.current.clear();
  return { results, loading, error, invalidate };
}
