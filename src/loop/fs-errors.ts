/** Einordnung von Dateisystemfehlern für die Backstube; `src/loop/` importiert `store/` nicht. */

/** Fehlt der Pfad (oder ist ein Vorfahr kein Verzeichnis)? `ENOENT` und `ENOTDIR` zählen so. */
export function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Fehlt genau dieser Pfad (`ENOENT`)? Enger als `isMissing`: Ist ein Vorfahr eine Datei
 * (`ENOTDIR`), ist das ein Fehler, den der Aufrufer meldet.
 */
export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}
