import { MENU } from './menu.js';

const euro = (cents) => `${(cents / 100).toFixed(2).replace('.', ',')} €`;

/** Kassenbon für `lines` (je `{ id, qty }`). */
export function formatReceipt(lines) {
  const rows = lines.map(({ id, qty }) => {
    const item = MENU.find((m) => m.id === id);
    return `${qty} × ${item.name}  ${euro(item.price * qty)}`;
  });
  const total = lines.reduce(
    (sum, { id, qty }) => sum + MENU.find((m) => m.id === id).price * qty,
    0,
  );
  return [...rows, `Summe  ${euro(total)}`, 'Danke für Ihren Einkauf!'].join('\n');
}
