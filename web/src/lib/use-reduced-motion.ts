import { useMediaQuery } from './use-media-query.ts';

/**
 * Wünscht das System reduzierte Bewegung? Folgt einer Änderung der Einstellung sofort; ohne
 * `matchMedia` (jsdom, alte Browser) gilt Bewegung als erlaubt.
 */
export function useReducedMotion(): boolean {
  return useMediaQuery('(prefers-reduced-motion: reduce)');
}
