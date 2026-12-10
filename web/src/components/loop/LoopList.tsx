/**
 * Die Issues des Tabs Loop als Tabelle (ui.md §2.18): dieselben wie im Graphen, sortierbar über die
 * Spaltenköpfe, als zugängliche Alternative zum Graphen. Ein Klick auf die ID filtert das Journal
 * und öffnet die Details.
 */
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { type LoopRow, type LoopSortKey, sortLoopRows } from '../../app/loop-model.ts';
import { cn } from '../../lib/utils.ts';
import { m } from '../../views/loop.messages.ts';
import { MarkList, outcomeBadge, StandLabel, StatusLabel, settledStamp } from './loop-badges.tsx';
import { FLASH_CLASS, useFlashOnChange } from './use-flash.ts';

type Sort = { key: LoopSortKey; dir: 'asc' | 'desc' } | undefined;

const COLUMNS: { key: LoopSortKey; label: () => string }[] = [
  { key: 'id', label: () => m.colId },
  { key: 'title', label: () => m.colTitle },
  { key: 'phase', label: () => m.colPhase },
  { key: 'status', label: () => m.colStatus },
  { key: 'slot', label: () => m.colSlot },
  { key: 'round', label: () => m.colRound },
  { key: 'settled', label: () => m.colSettled },
];

function SortHeader({
  column,
  sort,
  onSort,
}: {
  column: (typeof COLUMNS)[number];
  sort: Sort;
  onSort: (key: LoopSortKey) => void;
}) {
  const dir = sort?.key === column.key ? sort.dir : undefined;
  const Icon = dir === 'asc' ? ArrowUp : dir === 'desc' ? ArrowDown : ArrowUpDown;
  return (
    <th
      scope="col"
      aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
      className="px-2 py-1 font-medium"
    >
      <button
        type="button"
        onClick={() => onSort(column.key)}
        className="inline-flex items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring"
      >
        {column.label()}
        <Icon
          className={cn('size-3 shrink-0', dir === undefined && 'opacity-50')}
          aria-hidden="true"
        />
      </button>
    </th>
  );
}

function Row({
  row,
  selected,
  onSelect,
}: {
  row: LoopRow;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const flash = useFlashOnChange(JSON.stringify(row));
  const stamp = settledStamp(row.seq, row.settledAt);
  const dim = row.faded ? 'text-muted-foreground' : undefined;
  // Eine Entscheidung zeigt ihren Stand wie ihr Knoten, auch erledigt.
  const outcome =
    row.outcome === undefined || row.decision !== undefined ? undefined : outcomeBadge(row.outcome);
  return (
    <tr
      data-loop-row={row.id}
      data-live={flash ? 'fresh' : undefined}
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'border-b border-l-2 border-l-transparent transition-colors duration-300',
        // Auswahl als Pfeil und fette Schrift; eine Fläche trägt schon die Hervorhebung (ui.md §2.13).
        selected && 'font-semibold',
        flash && FLASH_CLASS,
      )}
    >
      <td className="px-2 py-1 whitespace-nowrap">
        {/* Feste Breite: Die ID springt nicht, wenn die Auswahl wechselt. */}
        <span className="mr-1 inline-flex size-3.5 align-middle" aria-hidden="true">
          {selected && <ChevronRight data-selected-mark="" className="size-3.5" />}
        </span>
        <button
          type="button"
          onClick={() => onSelect(row.id)}
          className={cn(
            'rounded-sm font-mono text-xs underline-offset-2 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring',
            dim,
          )}
        >
          {row.id}
        </button>
      </td>
      <td className={cn('max-w-64 truncate px-2 py-1', dim)} title={row.title}>
        {row.title ?? <span className="italic text-muted-foreground">{m.missing}</span>}
      </td>
      <td className="px-2 py-1 whitespace-nowrap">
        {row.phase !== undefined && row.pass !== undefined ? (
          <>
            {/* Sichtbar `build 3`, für Hilfsmittel, was die Zahl ist. */}
            <span aria-hidden="true">{`${row.phase} ${row.pass}`}</span>
            <span className="sr-only">{m.phasePass(row.phase, row.pass)}</span>
          </>
        ) : (
          row.phase
        )}
      </td>
      <td className="px-2 py-1 whitespace-nowrap">
        {/* Ein erledigtes Issue hat keinen Status, nur seinen Ausgang wie am Knoten. */}
        {row.status !== undefined && <StatusLabel status={row.status} />}
        {row.decision !== undefined && <StandLabel node={row.decision} />}
        {outcome !== undefined && (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <outcome.icon className="size-3.5 shrink-0" aria-hidden="true" />
            {outcome.label()}
          </span>
        )}
      </td>
      <td className="px-2 py-1 font-mono text-xs">{row.slot}</td>
      <td className="px-2 py-1 font-mono text-xs">{row.round}</td>
      <td className="px-2 py-1 font-mono text-xs whitespace-nowrap">
        <span title={stamp.title}>{stamp.text}</span>
      </td>
      <td className="px-2 py-1 text-xs">
        <MarkList marks={row.marks} />
      </td>
    </tr>
  );
}

export function LoopList(props: {
  rows: LoopRow[];
  more: number;
  selected: string | undefined;
  onSelect: (id: string) => void;
}) {
  const { rows, more, selected, onSelect } = props;
  // Ohne Sortierung gilt die Reihenfolge des Bereichs, wie im Graphen.
  const [sort, setSort] = useState<Sort>(undefined);
  const shown = sort === undefined ? rows : sortLoopRows(rows, sort.key, sort.dir);
  const onSort = (key: LoopSortKey) =>
    setSort((cur) =>
      cur?.key === key ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' },
    );
  return (
    <div className="min-w-0 rounded-md border">
      <div className="overflow-x-auto">
        <table aria-label={m.listLabel} className="w-full text-left text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr className="border-b">
              {COLUMNS.map((c) => (
                <SortHeader key={c.key} column={c} sort={sort} onSort={onSort} />
              ))}
              <th scope="col" className="px-2 py-1 font-medium">
                {m.colMarks}
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => (
              <Row key={row.id} row={row} selected={row.id === selected} onSelect={onSelect} />
            ))}
          </tbody>
        </table>
      </div>
      {more > 0 && (
        <p className="px-2 py-1.5 text-sm text-muted-foreground">{m.moreIssues(more)}</p>
      )}
    </div>
  );
}
