import { useEffect, useRef, useState } from 'react';
import { HIGHLIGHT_MS } from '../../app/backlog-list.ts';

/**
 * Wahr für `HIGHLIGHT_MS` nach jeder Änderung von `version` (`LoopStore.changedAt`, ui.md §2.18),
 * wie die Hervorhebung im Tab Backlog (ui.md §2.7). Der erste Wert zählt nicht als Änderung;
 * `onMount` hebt eine Zeile hervor, die mit einer Version über 0 erst entsteht (ein neuer
 * Journal-Eintrag).
 */
export function useFlash(version: number, onMount = false): boolean {
  // Jede Änderung zählt `epoch` hoch und startet die Frist neu; 0 heißt aus.
  const [epoch, setEpoch] = useState(onMount && version > 0 ? 1 : 0);
  const seen = useRef(version);
  useEffect(() => {
    if (seen.current === version) return;
    seen.current = version;
    setEpoch((n) => n + 1);
  }, [version]);
  useEffect(() => {
    if (epoch === 0) return;
    const handle = setTimeout(() => setEpoch(0), HIGHLIGHT_MS);
    return () => clearTimeout(handle);
  }, [epoch]);
  return epoch > 0;
}

/**
 * Wie `useFlash`, aber für einen Wert ohne eigenen Zähler im Store (ein Knoten oder eine Zeile aus
 * `loop-model.ts`): Jede Änderung von `value` zählt als Änderung.
 */
export function useFlashOnChange(value: string): boolean {
  const last = useRef(value);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (last.current === value) return;
    last.current = value;
    setVersion((n) => n + 1);
  }, [value]);
  return useFlash(version);
}

/** Klassen einer hervorgehobenen Zeile; `data-live` trägt dasselbe für Hilfsmittel und Tests. */
export const FLASH_CLASS = 'bg-accent border-l-foreground/60';
