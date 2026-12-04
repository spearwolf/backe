import { createContext, useContext } from 'react';
import { useLinkClick } from '../../app/router.ts';
import { routeHref } from '../../app/routes.ts';

/**
 * Öffnet die Schnellansicht eines Issues (ui.md §2.18); `null` außerhalb des Tabs Loop. Mit ihr
 * führt ein Klick auf `IssueLink` in die Schnellansicht statt in den Issue-Tab.
 */
export const QuickViewContext = createContext<((id: string) => void) | null>(null);

/**
 * Link auf den Issue-Tab. Im Tab Loop öffnet ein einfacher Klick die Schnellansicht; Mittelklick
 * und Modifier behalten das Verhalten des Browsers.
 */
export function IssueLink({ backlog, id }: { backlog: string; id: string }) {
  const go = useLinkClick();
  const quick = useContext(QuickViewContext);
  const href = routeHref({ kind: 'issue', backlog, id });
  return (
    <a
      href={href}
      aria-haspopup={quick === null ? undefined : 'dialog'}
      onClick={(e) => {
        if (quick === null) return go(href)(e);
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        quick(id);
      }}
      className="font-mono text-xs underline-offset-2 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring"
    >
      {id}
    </a>
  );
}
