# Architekturentscheidungen

Eine Datei je Entscheidung, `NNN-<titel>.md`, fortlaufend nummeriert. Eine ADR hält fest, was
entschieden wurde, welche Alternativen verworfen wurden und warum. Sie wird nie überschrieben:
Ändert sich eine Entscheidung, entsteht eine neue ADR mit `löst ab: ADR-NNN`, die alte bekommt
den Status `abgelöst durch ADR-NNN`. Nummern werden nie neu vergeben, Dateien nie gelöscht.

Was gilt, steht in den Proposals (`docs/proposals/`); die ADRs tragen die Historie dazu.

| ADR | Titel | Status |
| --- | --- | --- |
| [ADR-001](./001-ui-als-dritter-adapter.md) | Die UI ist ein dritter Adapter über einen gemeinsamen Tool-Katalog | akzeptiert |
| [ADR-002](./002-signalize-store-react-view.md) | Der Zustand der UI liegt in signalize, React stellt nur dar | abgelöst durch `ui.md` §3.6 |
| [ADR-003](./003-ui-liest-loop-zustand-ueber-lesemodell.md) | Die UI liest den Loop-Zustand über das Lesemodell der Backstube | akzeptiert |
| [ADR-004](./004-backlog-als-eigenes-git-repo.md) | Ein Backlog ist ein eigenes Git-Repository | akzeptiert |
| [ADR-005](./005-markdown-frontmatter-und-jsonc.md) | Entitäten sind Markdown mit YAML-Frontmatter, Configs sind JSONC | akzeptiert |
| [ADR-006](./006-zufalls-ids-mit-sharding.md) | Issue-IDs sind zufällig, die Ablage ist nach ID geshardet | akzeptiert |
| [ADR-007](./007-git-native-ssh-signaturen.md) | Writes sind über git-native SSH-Commit-Signaturen zurechenbar | akzeptiert |
| [ADR-008](./008-entscheidungen-als-issues.md) | Offene Entscheidungen sind eigene Issues | abgelöst durch ADR-015 |
| [ADR-009](./009-backlog-repos-im-eigenen-prozess.md) | Backlog-Repos liest und schreibt backe im eigenen Prozess | akzeptiert |
| [ADR-010](./010-deterministischer-orchestrator-in-backe.md) | Die Backstube ist ein deterministischer Orchestrator im Paket backe | akzeptiert |
| [ADR-011](./011-ausfuehrungszustand-in-sqlite.md) | Der Ausführungszustand liegt in SQLite, das Backlog gewinnt | akzeptiert |
| [ADR-012](./012-coding-agents-ueber-acp.md) | Coding-Agents werden über ACP angebunden | akzeptiert |
| [ADR-013](./013-backlog-repos-nur-unter-backe-home.md) | Backlog-Repos liegen ausschließlich unter BACKE_HOME | akzeptiert |
| [ADR-014](./014-project-repo-ist-sein-nick.md) | Ein Project-Repo ist sein Nick, sein Pfad steht auf dem Host | akzeptiert |
| [ADR-015](./015-entscheidungen-sind-ein-issue-typ.md) | Entscheidungen sind ein eingebauter Issue-Typ | akzeptiert |
