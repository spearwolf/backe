import { useSyncExternalStore } from 'react';

const QUERY = '(prefers-reduced-motion: reduce)';

/** `undefined` ohne `matchMedia` (jsdom, alte Browser); dann gilt Bewegung als erlaubt. */
function media(): MediaQueryList | undefined {
  return typeof window.matchMedia === 'function' ? window.matchMedia(QUERY) : undefined;
}

function subscribe(notify: () => void): () => void {
  const list = media();
  list?.addEventListener('change', notify);
  return () => list?.removeEventListener('change', notify);
}

/** Wünscht das System reduzierte Bewegung? Folgt einer Änderung der Einstellung sofort. */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, () => media()?.matches === true);
}
