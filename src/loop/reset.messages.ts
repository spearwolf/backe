import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    noConfig: (backlog: string) => `The Backstube is not set up for backlog ${backlog}`,
    noConfigHint: 'Set it up with `backe loop init`',
    oneTarget: 'Give exactly one of --reset <issue|sprint> and --clear',
    needsYes: 'A reset asks before it writes and needs a terminal for that',
    needsYesHint: 'Run it in a terminal, or skip the question with --yes',
    running: (host: string, pid: number) =>
      `The Backstube is running (host ${host}, pid ${pid}); a reset only works while no instance is alive`,
    starting: 'A Backstube instance is starting right now; a reset only works while none is alive',
    runningHint:
      'End the loop first (Ctrl-C, `backe loop stop` for its orders, or stop the systemd unit), then run the reset again',
    ambiguousHint: 'Give the full issue id to reset the issue; --clear resets everything',
  },
  de: {
    noConfig: (backlog: string) =>
      `Die Backstube ist für den Backlog ${backlog} nicht eingerichtet`,
    noConfigHint: 'Mit `backe loop init` einrichten',
    oneTarget: 'Genau eines von --reset <issue|sprint> und --clear angeben',
    needsYes: 'Ein Reset fragt nach, bevor er schreibt, und braucht dafür ein Terminal',
    needsYesHint: 'In einem Terminal ausführen oder die Frage mit --yes überspringen',
    running: (host: string, pid: number) =>
      `Die Backstube läuft (Host ${host}, PID ${pid}); ein Reset geht nur, solange keine Instanz lebt`,
    starting:
      'Gerade startet eine Backstube-Instanz; ein Reset geht nur, solange keine Instanz lebt',
    runningHint:
      'Erst die Schleife beenden (Ctrl-C, `backe loop stop` für ihre Aufträge oder die systemd-Unit stoppen), dann den Reset erneut ausführen',
    ambiguousHint: 'Mit der vollen Issue-ID das Issue zurücksetzen; --clear setzt alles zurück',
  },
});
