# Memory

## What it does

Memory adds a native sidebar panel for global and project-scoped reusable knowledge. Each item keeps its scope, conditions, revision history, evidence sources, lifecycle timestamps, confidence/provenance signals, and usage records. Search is scope-filtered and validity-filtered before keyword or local-vector ranking, and diagnostic results expose a compact match score/type and rationale.

When a session has been inactive for the configured period (30 minutes by default), the plugin can queue an incremental reconciliation job. The job reads genuine human-backed activity plus bounded assistant context, but every conversation memory must cite only direct human evidence and exact quotes. Reconciliation writes proposals atomically; all generated changes, conflicts, global facts, and ambiguous additions remain pending until approved. No generated memory is silently applied.

Project initialization is explicit: bind a project, select files from a fixed safe documentation/configuration allowlist, review the privacy disclosure, then generate pending proposals. Initialization and conversation reconciliation use bounded source shards and a single atomic commit; an output/context limit causes a smaller shard retry rather than committing truncated JSON. No project scripts run and old conversations are not bulk imported.

## Data and privacy

SQLite, sources, usage records, and local embeddings are stored under the active DSH profile. Secret-like text is rejected or redacted. The pinned `Xenova/multilingual-e5-small` model is local and can be downloaded with user authorization. Summary generation uses the selected DSH model, so its source excerpts may be sent to that provider; the UI asks for confirmation before generation or policy changes.

For the exact current limits and wire contract, see `CONTRACT.md` in the development package. The Settings tab provides a UI-confirmed clear-all action that runs inside the storage worker; it preserves the embedding model cache and never removes database files or stops DSH. If local embeddings are unavailable, the panel reports fallback keyword retrieval rather than claiming semantic readiness.
