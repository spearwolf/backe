# ADR-001: Beträge in Cent

- Status: angenommen
- Gilt für: alle Module, die mit Geld rechnen

## Entscheidung

Beträge sind ganze Zahlen in Cent. Gerundet wird kaufmännisch an der Stelle, an der ein Rabatt
entsteht, nie bei der Anzeige.

## Warum

Gleitkomma rundet `0,1 + 0,2` falsch; ein Kassenbon muss auf den Cent stimmen.
