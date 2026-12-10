/** Anzeigehilfen des Tabs Loop (ui.md §2.18), rein. */

/** Dauer als `12 s`, `5 min`, `2 h 3 min` oder `3 d`; negative Werte (Uhrabweichung) zählen als 0. */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 === 0 ? `${h} h` : `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} d`;
}

/** Alter eines ISO-Zeitpunkts zu `now`; `undefined` bei fehlendem oder unlesbarem Zeitpunkt. */
export function ageSince(iso: string | null | undefined, now: number): string | undefined {
  if (iso === null || iso === undefined) return undefined;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : formatAge(now - t);
}

/** Die ersten sieben Zeichen eines Commit-Hashes. */
export const shortSha = (sha: string | null | undefined): string | undefined =>
  sha === null || sha === undefined ? undefined : sha.slice(0, 7);

/** Die ersten acht Zeichen der UUID einer Schicht (ui.md §2.18). */
export const shortShift = (id: string): string => id.slice(0, 8);

/** Nur http(s) wird ein Link; ein Session-Name bleibt Text. */
export const isWebUrl = (value: string): boolean => /^https?:\/\//i.test(value);
