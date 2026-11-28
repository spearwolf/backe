import { openStateDbReadOnly } from './open.ts';

/**
 * Gehaltene lesende Verbindung auf `state.db`, die nur `PRAGMA data_version` fragt: Der Wert
 * ändert sich genau dann, wenn eine andere Verbindung seit der letzten Frage committet hat. So
 * erkennt `backe ui` Änderungen der Backstube, ohne das Lesemodell bei jedem Datei-Ereignis neu
 * zu lesen (`ui.md` §2.4.1 Punkt 6). Außerhalb einer Frage hält sie keine Lese-Transaktion offen.
 */
export type DataVersionProbe = {
  /** `undefined`, wenn die Datei sich nicht lesen lässt, etwa weil sie keine SQLite-Datenbank ist. */
  version(): number | undefined;
  /** Idempotent. */
  close(): void;
};

/** Öffnet die Probe; `undefined`, wenn die Datei fehlt oder sich nicht öffnen lässt. */
export function openDataVersionProbe(path: string): DataVersionProbe | undefined {
  let db: ReturnType<typeof openStateDbReadOnly>;
  try {
    db = openStateDbReadOnly(path);
  } catch {
    return undefined;
  }
  if (db === undefined) return undefined;
  const conn = db;
  return {
    version() {
      try {
        const row = conn.prepare('PRAGMA data_version').get() as { data_version?: unknown };
        return typeof row.data_version === 'number' ? row.data_version : undefined;
      } catch {
        return undefined;
      }
    },
    close() {
      if (conn.isOpen) conn.close();
    },
  };
}
