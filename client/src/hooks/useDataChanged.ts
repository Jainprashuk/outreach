// Re-load a page's data when the command palette changed records of these types
// (components/palette/commands.ts emits `outreach:data-changed` with { type }).
import { useEffect, useRef } from 'react';

export function useDataChanged(types: string[], onChange: () => void) {
  const cb = useRef(onChange);
  cb.current = onChange;
  const key = types.join(',');
  useEffect(() => {
    const wanted = new Set(key.split(','));
    const handler = (e: Event) => {
      const type = (e as CustomEvent<{ type?: string }>).detail?.type;
      if (!type || wanted.has(type)) cb.current();
    };
    window.addEventListener('outreach:data-changed', handler);
    return () => window.removeEventListener('outreach:data-changed', handler);
  }, [key]);
}
