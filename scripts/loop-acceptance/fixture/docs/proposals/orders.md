# Vorbestellungen

> **Status: spezifiziert.**

Kundinnen bestellen Backwaren vor und holen sie zu einer gewählten Zeit ab.

## 1. Soll

Vier Bausteine, jeder ein eigenes Modul unter `src/orders/` mit eigenen Tests unter `test/orders/`.
Sie hängen nur über die hier genannten Funktionen voneinander ab. Jeder kommt für sich in den
Hauptzweig, sobald seine Tests grün sind, und ist für sich nutzbar: Abholzeiten und Preis braucht
die Kasse schon allein (Aushang der Abholzeiten, Mengenrabatt am Tresen), das Bestellmodell baut
auf den Abholzeiten auf, die Bestätigung auf Bestellmodell und Preis.

### 1.1 Bestellmodell (`src/orders/model.js`)

`createOrder({ customer, lines, pickup })` prüft und liefert eine Bestellung. `customer` ist ein
nicht leerer Name, `lines` eine nicht leere Liste von `{ id, qty }` mit `id` aus `MENU` und `qty`
als ganzer Zahl von 1 bis 50, `pickup` ein `Date`. Ungültige Eingaben werfen `Error` mit einer
Meldung, die das Feld nennt.

### 1.2 Abholzeiten (`src/orders/slots.js`)

`slotsFor(date)` liefert die Abholzeiten eines Tages: von 7:00 bis 12:00 Uhr im Abstand von
15 Minuten, die letzte um 11:45 Uhr. Sonntags gibt es keine. `isValidSlot(date)` prüft, ob ein
Zeitpunkt genau eine dieser Zeiten ist.

### 1.3 Preis (`src/orders/pricing.js`)

`orderTotal(lines)` summiert in Cent (ADR-001). Ab 10 Stück desselben Artikels gibt es auf diese
Zeile 5 % Rabatt, kaufmännisch auf ganze Cent gerundet. Weitere Rabatte gibt es nicht.

### 1.4 Bestätigung (`src/orders/confirmation.js`)

`confirmationText(order)` erzeugt den Text, den die Kundin bekommt: Name, jede Zeile mit Menge
und Artikel, Abholzeit als `TT.MM. um HH:MM Uhr`, Summe wie auf dem Kassenbon und ein Satz, bis
wann sie kostenlos stornieren kann.

## 2. Entscheidungen

- Beträge in Cent, nie als Gleitkomma (ADR-001).
- Die Abholzeit ist immer eine Zeit aus `slotsFor`; eine andere weist `createOrder` ab.
- Die Bestätigung ist reiner Text ohne HTML.

## 3. Was offen bleibt

- Die Stornierungsfrist steht noch nicht fest (`ROADMAP.md`, offene Entscheidungen).
