/** Das Sortiment der Bäckerei; Preise in Cent (ADR-001). */
export const MENU = [
  { id: 'croissant', name: 'Croissant', price: 140 },
  { id: 'brezel', name: 'Brezel', price: 95 },
  { id: 'roggenbrot', name: 'Roggenbrot', price: 420 },
];

export function priceOf(id) {
  const item = MENU.find((m) => m.id === id);
  if (item === undefined) throw new Error(`unknown item: ${id}`);
  return item.price;
}
