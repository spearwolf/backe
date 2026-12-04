import { useCallback, useSyncExternalStore } from 'react';

/** `undefined` ohne `matchMedia` (jsdom, alte Browser). */
function media(query: string): MediaQueryList | undefined {
  return typeof window.matchMedia === 'function' ? window.matchMedia(query) : undefined;
}

/** Trifft die Media Query zu? Folgt einem Wechsel sofort; ohne `matchMedia` trifft sie nie zu. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      const list = media(query);
      list?.addEventListener('change', notify);
      return () => list?.removeEventListener('change', notify);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => media(query)?.matches === true);
}
