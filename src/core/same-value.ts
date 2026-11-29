/**
 * Strukturgleichheit für JSON-artige Werte wie Frontmatter und Property-Deklarationen, iterativ;
 * Key-Reihenfolge spielt keine Rolle, ein Key mit `undefined` gilt als nicht vorhanden. Geteilt
 * von den Operationen und der Backstube, damit beide dieselbe Gleichheit sehen.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  const stack: [unknown, unknown][] = [[a, b]];
  for (let pair = stack.pop(); pair !== undefined; pair = stack.pop()) {
    const [x, y] = pair;
    if (x === y) continue;
    if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null) return false;
    if (Array.isArray(x) !== Array.isArray(y)) return false;
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) return false;
      x.forEach((item, i) => {
        stack.push([item, y[i]]);
      });
      continue;
    }
    const xs = x as Record<string, unknown>;
    const ys = y as Record<string, unknown>;
    const keys = new Set([...Object.keys(xs), ...Object.keys(ys)]);
    for (const k of keys) stack.push([xs[k], ys[k]]);
  }
  return true;
}
