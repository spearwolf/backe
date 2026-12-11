import { catalog } from '../i18n/catalog.ts';

const list = (items: readonly (string | number)[]): string => items.join(', ');

export const m = catalog({
  en: {
    noDb: 'no state yet (state.db does not exist)',
    unreadable: (error: string) => `state.db cannot be read: ${error}`,
    unreadableHint: 'The next backe loop start sets a broken state.db aside and rebuilds it',
    instanceRunning: (host: string, pid: number) => `running (host ${host}, pid ${pid})`,
    instanceStopped: (lastTick: string | null) => `not running, last tick: ${lastTick ?? 'never'}`,
    ordersNone: 'no order is active',
    ordersLive: (orders: readonly string[]) => `active: ${list(orders)}`,
    ordersIdle: (orders: readonly string[]) => `active without a running instance: ${list(orders)}`,
    ordersHint:
      'backe loop start continues them; backe loop stop <sprint|issue> withdraws one, backe loop doctor --clear all of them',
    order: (o: { id: number; kind: string; ref: string; state: string; open: number }) =>
      `${o.id} (${o.kind} ${o.ref}, ${o.state}, ${o.open} open)`,
    runsNone: 'no run is running',
    runsLive: (n: number) => `${n} running`,
    runsStale: (runs: readonly string[]) =>
      `running without an instance, their sessions ended with it: ${list(runs)}`,
    runsFixed: (runs: readonly string[]) => `closed as killed: ${list(runs)}`,
    runsHint:
      'backe loop doctor --fix closes runs that had a session; the next backe loop start restarts the phase without counting a failed attempt',
    mergesNone: 'no merge job is running',
    mergesLive: (n: number) => `${n} running`,
    mergesStale: (jobs: readonly number[]) => `running without an instance: ${list(jobs)}`,
    mergesFixed: (jobs: readonly number[]) => `back to pending: ${list(jobs)}`,
    mergesHint: 'backe loop doctor --fix puts them back to pending, as the next start would',
    shiftNone: 'no shift is open',
    shiftOpen: (id: string, since: string) => `open: ${id} since ${since}`,
    shiftIdle: (id: string, since: string) =>
      `shift ${id} is open since ${since}, but nothing is left to do`,
    shiftFixed: 'the open shift has ended',
    shiftHint: 'backe loop doctor --fix ends it',
    pausedNone: 'not paused',
    pausedAll: 'everything',
    pausedRepo: (repo: string) => `project repo ${repo}`,
    pausedHarness: (harness: string) => `harness ${harness}`,
    paused: (what: readonly string[]) => `the emergency brake holds: ${list(what)}`,
    pausedHint: 'backe loop resume [--repo <name>] releases it',
    heldNone: 'every issue held by a role lies in an active order',
    held: (issues: readonly string[]) => `held by a role, but in no active order: ${list(issues)}`,
    heldHint: 'backe loop start <issue> orders it; backe loop doctor --reset <issue> hands it back',
    attention: (reason: string, title: string | undefined) =>
      title === undefined ? reason : `${reason} (${title})`,
    allowlistHint: (config: string, id: string) =>
      `Add the requests to harnesses.<name>.allow in ${config}; the next backe loop start continues. Or hand the issue back: backe loop doctor --reset ${id}`,
    decideHint: (decision: string, id: string) =>
      `backe issue decide ${decision}; or hand the issue back: backe loop doctor --reset ${id}`,
    resumeHint: (id: string) =>
      `backe issue resume ${id}; or hand the issue back: backe loop doctor --reset ${id}`,
  },
  de: {
    noDb: 'noch kein Zustand (state.db fehlt)',
    unreadable: (error: string) => `state.db ist nicht lesbar: ${error}`,
    unreadableHint:
      'Der nächste backe loop start legt eine kaputte state.db beiseite und baut sie neu auf',
    instanceRunning: (host: string, pid: number) => `läuft (Host ${host}, PID ${pid})`,
    instanceStopped: (lastTick: string | null) => `läuft nicht, letzter Tick: ${lastTick ?? 'nie'}`,
    ordersNone: 'kein Auftrag ist aktiv',
    ordersLive: (orders: readonly string[]) => `aktiv: ${list(orders)}`,
    ordersIdle: (orders: readonly string[]) => `aktiv ohne laufende Instanz: ${list(orders)}`,
    ordersHint:
      'backe loop start setzt sie fort; backe loop stop <sprint|issue> zieht einen zurück, backe loop doctor --clear alle',
    order: (o: { id: number; kind: string; ref: string; state: string; open: number }) =>
      `${o.id} (${o.kind} ${o.ref}, ${o.state}, ${o.open} offen)`,
    runsNone: 'kein Run läuft',
    runsLive: (n: number) => `${n} laufen`,
    runsStale: (runs: readonly string[]) =>
      `auf running ohne Instanz, ihre Sessions sind mit ihr geendet: ${list(runs)}`,
    runsFixed: (runs: readonly string[]) => `als killed geschlossen: ${list(runs)}`,
    runsHint:
      'backe loop doctor --fix schließt Runs, die eine Session hatten; der nächste backe loop start startet die Phase neu, ohne einen Fehlversuch zu buchen',
    mergesNone: 'kein Merge-Job läuft',
    mergesLive: (n: number) => `${n} laufen`,
    mergesStale: (jobs: readonly number[]) => `auf running ohne Instanz: ${list(jobs)}`,
    mergesFixed: (jobs: readonly number[]) => `zurück auf pending: ${list(jobs)}`,
    mergesHint:
      'backe loop doctor --fix stellt sie zurück auf pending, wie es der nächste Start täte',
    shiftNone: 'keine Schicht ist offen',
    shiftOpen: (id: string, since: string) => `offen: ${id} seit ${since}`,
    shiftIdle: (id: string, since: string) =>
      `Schicht ${id} ist seit ${since} offen, aber es gibt nichts mehr zu tun`,
    shiftFixed: 'die offene Schicht ist beendet',
    shiftHint: 'backe loop doctor --fix beendet sie',
    pausedNone: 'nicht pausiert',
    pausedAll: 'alles',
    pausedRepo: (repo: string) => `Project-Repo ${repo}`,
    pausedHarness: (harness: string) => `Harness ${harness}`,
    paused: (what: readonly string[]) => `die Notbremse hält an: ${list(what)}`,
    pausedHint: 'backe loop resume [--repo <name>] löst sie',
    heldNone: 'jedes Issue, das eine Rolle hält, liegt in einem aktiven Auftrag',
    held: (issues: readonly string[]) =>
      `von einer Rolle gehalten, aber in keinem aktiven Auftrag: ${list(issues)}`,
    heldHint:
      'backe loop start <issue> beauftragt es; backe loop doctor --reset <issue> gibt es zurück',
    attention: (reason: string, title: string | undefined) =>
      title === undefined ? reason : `${reason} (${title})`,
    allowlistHint: (config: string, id: string) =>
      `Die Anfragen in harnesses.<name>.allow in ${config} eintragen; der nächste backe loop start macht weiter. Oder das Issue zurückgeben: backe loop doctor --reset ${id}`,
    decideHint: (decision: string, id: string) =>
      `backe issue decide ${decision}; oder das Issue zurückgeben: backe loop doctor --reset ${id}`,
    resumeHint: (id: string) =>
      `backe issue resume ${id}; oder das Issue zurückgeben: backe loop doctor --reset ${id}`,
  },
});
