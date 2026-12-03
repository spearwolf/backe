/** Eine Option einer Entscheidung: ihre Nummer und der fette Titel ihrer Zeile. */
export type DecisionOption = { key: string; label: string };

/**
 * Die Optionen einer Entscheidung aus ihrer Beschreibung (ui.md §2.9.6): nummerierte Zeilen, die mit
 * einem fetten Titel beginnen (`1. **Titel**`), so wie Worker Rückfragen schreiben, und die Zeilen
 * unter `Options:` der Backstube. Ein Punkt am Ende fällt weg; ein Schlüssel zählt einmal.
 */
export function decisionOptions(body: string): DecisionOption[] {
  const out: DecisionOption[] = [];
  const add = (key: string, label: string) => {
    if (!out.some((o) => o.key === key)) out.push({ key, label: label.trim().replace(/\.$/, '') });
  };
  for (const [, key, title] of body.matchAll(/^\s*(\d+)\.\s+\*\*(.+?)\*\*/gm)) {
    add(key as string, title as string);
  }
  // Entscheidungen der Backstube (Merge- und Split-Freigabe): `- <wert>[ (Hinweis)]: <Text>`
  // unter `Options:`; der Wert ist das, was `decision.chosen` erwartet.
  const block = /^Options:\n((?:- .*(?:\n|$))+)/m.exec(body)?.[1] ?? '';
  for (const [, key, text] of block.matchAll(/^- ([\w-]+)(?: \([^)]*\))?: (.*)$/gm)) {
    add(key as string, text as string);
  }
  return out;
}
