import { useLinkClick } from '../../app/router.ts';
import { routeHref } from '../../app/routes.ts';

/** Link auf den Issue-Tab. */
export function IssueLink({ backlog, id }: { backlog: string; id: string }) {
  const go = useLinkClick();
  const href = routeHref({ kind: 'issue', backlog, id });
  return (
    <a
      href={href}
      onClick={go(href)}
      className="font-mono text-xs underline-offset-2 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring"
    >
      {id}
    </a>
  );
}
