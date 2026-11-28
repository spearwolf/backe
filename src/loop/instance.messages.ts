import { catalog } from '../i18n/catalog.ts';

export const m = catalog({
  en: {
    conflict: (host: string, pid: number) =>
      `Another Backstube instance is already running (host ${host}, PID ${pid})`,
    starting: 'Another Backstube instance is starting right now',
    conflictHint: 'Check it with `backe loop status`; stop that instance before starting another',
  },
  de: {
    conflict: (host: string, pid: number) =>
      `Es läuft bereits eine andere Backstube-Instanz (Host ${host}, PID ${pid})`,
    starting: 'Gerade startet eine andere Backstube-Instanz',
    conflictHint:
      'Mit `backe loop status` prüfen; die laufende Instanz beenden, bevor eine neue startet',
  },
});
