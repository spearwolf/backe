// Klassisches Skript vor dem ersten Modul: Zod prüft beim Anlegen jedes Objekt-Schemas per
// `new Function`, ob es kompilieren darf. Die CSP der UI (`script-src 'self'`) blockt das, und
// Firefox meldet den geblockten Versuch als Fehler in der Konsole. Zod liest seine Config aus
// `globalThis.__zod_globalConfig`; mit `jitless` lässt es die Prüfung aus.
globalThis.__zod_globalConfig = { ...globalThis.__zod_globalConfig, jitless: true };
