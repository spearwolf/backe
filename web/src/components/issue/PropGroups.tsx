/**
 * Properties nach Namespace (ui.md §2.9.1): Namespace ist der Teil vor dem ersten Punkt
 * (`backstube.phase` steht in »backstube« als `phase`); Properties ohne Punkt stehen ohne Gruppe
 * vorn. Jede Gruppe klappt ein, eingeklappte stehen je Backlog im `localStorage`. Nichts wird
 * abgeschnitten: Schlüssel und Werte brechen um, JSON steht formatiert und klappt ab drei Zeilen
 * ein.
 */
import { type ReactNode, useState } from 'react';
import { readJson, writeJson } from '../../lib/storage.ts';
import { m } from '../../views/issue.messages.ts';

const keyOf = (backlog: string) => `backe-ui:${backlog}:prop-groups`;
const isNames = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Gruppen in Reihenfolge: die ohne Namen vorn, dann nach erstem Auftreten. */
function groupsOf(keys: readonly string[]): { name: string; keys: string[] }[] {
  const groups = new Map<string, string[]>([['', []]]);
  for (const key of keys) {
    const dot = key.indexOf('.');
    const name = dot < 0 ? '' : key.slice(0, dot);
    groups.set(name, [...(groups.get(name) ?? []), key]);
  }
  return [...groups].map(([name, list]) => ({ name, keys: list }));
}

/** `row(key, label)` rendert eine Property; `label` ist der Key ohne Namespace. */
export function PropGroups(props: {
  keys: readonly string[];
  backlog: string;
  row: (key: string, label: string) => ReactNode;
}) {
  const { keys, backlog, row } = props;
  const [closed, setClosed] = useState(() => new Set(readJson(keyOf(backlog), [], isNames)));
  const toggle = (name: string, open: boolean) => {
    if (open !== closed.has(name)) return;
    const next = new Set(closed);
    if (open) next.delete(name);
    else next.add(name);
    setClosed(next);
    writeJson(keyOf(backlog), [...next]);
  };
  return (
    <div className="space-y-2">
      {groupsOf(keys).map(({ name, keys: list }) =>
        name === '' ? (
          list.length > 0 && (
            <div key="" className="space-y-2">
              {list.map((k) => row(k, k))}
            </div>
          )
        ) : (
          <details
            key={name}
            data-group={name}
            open={!closed.has(name)}
            onToggle={(e) => toggle(name, e.currentTarget.open)}
          >
            <summary className="cursor-pointer text-sm font-medium break-all">
              {name} <span className="text-xs text-muted-foreground">({list.length})</span>
            </summary>
            <div className="mt-2 space-y-2 border-l pl-3">
              {list.map((k) => row(k, k.slice(name.length + 1)))}
            </div>
          </details>
        ),
      )}
    </div>
  );
}

/** Zeilen eines JSON-Werts in seiner formatierten Form; ein Skalar hat keine. */
export function jsonLines(value: unknown): number {
  return typeof value === 'object' && value !== null
    ? JSON.stringify(value, null, 2).split('\n').length
    : 0;
}

/** Ab drei Zeilen eingeklappt hinter der Zeilenzahl, darunter offen. */
export function FoldJson({ lines, children }: { lines: number; children: ReactNode }) {
  if (lines < 3) return children;
  return (
    <details>
      <summary className="cursor-pointer text-xs text-muted-foreground">
        {m.jsonLines(lines)}
      </summary>
      {children}
    </details>
  );
}

/** Ein Wert zum Lesen: Text bricht um, JSON steht formatiert. */
export function PropValue({ value }: { value: unknown }) {
  if (typeof value !== 'object' || value === null) {
    return <span className="break-all whitespace-pre-wrap">{String(value)}</span>;
  }
  return (
    <FoldJson lines={jsonLines(value)}>
      <pre className="font-mono text-xs break-all whitespace-pre-wrap">
        {JSON.stringify(value, null, 2)}
      </pre>
    </FoldJson>
  );
}
