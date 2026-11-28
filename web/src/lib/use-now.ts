import { useEffect, useState } from 'react';

/**
 * Die Uhr einer Ansicht. `subscribe` meldet, wann sich die Anzeige erneuern soll; ohne sie steht
 * die Zeit still. Tests geben eine feste Uhr mit, sodass keine Anzeige an der Wanduhr hängt.
 */
export type Clock = {
  now(): number;
  subscribe?(tick: () => void): () => void;
};

/** Die Systemuhr, im Sekundentakt erneuert. */
export const systemClock: Clock = {
  now: () => Date.now(),
  subscribe(tick) {
    const handle = setInterval(tick, 1000);
    return () => clearInterval(handle);
  },
};

/** Der Zeitpunkt der Uhr in Millisekunden; rendert neu, wenn die Uhr tickt. */
export function useNow(clock: Clock = systemClock): number {
  const [now, setNow] = useState(() => clock.now());
  useEffect(() => {
    setNow(clock.now());
    return clock.subscribe?.(() => setNow(clock.now()));
  }, [clock]);
  return now;
}
