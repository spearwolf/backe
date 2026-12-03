/** Eine Option einer Entscheidung: ihre Nummer und der fette Titel ihrer Zeile. */
export type DecisionOption = { key: string; label: string };

/**
 * Die Optionen einer Entscheidung aus ihrer Beschreibung (ui.md §2.9.6): nummerierte Zeilen, die mit
 * einem fetten Titel beginnen (`1. **Titel**`), so wie Worker Rückfragen schreiben. Ein Punkt am
 * Ende des Titels fällt weg; eine Nummer zählt einmal.
 */
export function decisionOptions(body: string): DecisionOption[] {
  const out: DecisionOption[] = [];
  for (const [, key, title] of body.matchAll(/^\s*(\d+)\.\s+\*\*(.+?)\*\*/gm)) {
    if (out.some((o) => o.key === key)) continue;
    out.push({ key: key as string, label: (title as string).replace(/\.$/, '').trim() });
  }
  return out;
}
