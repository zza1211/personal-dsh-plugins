# @local/dsh-memory

DSH native memory management for reusable project and global knowledge.

## Behavior

- SQLite data stays under the active DSH profile's `data/dsh-memory` directory.
- Global and project memories are isolated by canonical project identity; Git worktrees share an identity while nested submodules remain independent.
- Automatic consolidation is opt-in at the policy level and defaults to 30 minutes of per-session inactivity. Generated changes are evidence-backed proposals; only a literal, direct project statement can be auto-applied. All other additions, updates, conflicts, global facts, and project initialization results require review.
- Project initialization reads only explicitly selected documentation/configuration files from a fixed allowlist. It does not run project scripts, import old conversations, or write arbitrary files.
- Retrieval uses keyword search immediately, then combines it with local vectors when available. Recall filters expired/superseded/conflicting memories at the query time and returns diagnostic match metadata without injecting that metadata into prompts. A pinned local `multilingual-e5-small` ONNX model may be downloaded with the user's authorization and is used only when its fingerprint and dimensions match. If it is unavailable, retrieval falls back to keyword search.
- Summary requests use the configured DSH model and therefore may leave the machine. The UI discloses this before generation.

## Privacy and limits

Memory text, source excerpts, embeddings, and usage records are local to the profile. Secret-like content is rejected or redacted. Forgetting preserves DSH conversation logs and previously delivered context; it prevents future active recall and automatic resurrection.

Install the bundle through DSH's plugin manager. Do not copy this package into a profile by hand.

## Development

```powershell
pnpm install --ignore-scripts
node scripts/build.mjs   # regenerates client.js from src/
node scripts/check.mjs   # static checks
node --test "test/*.test.js"
```

`client.js` is a committed build artifact, so a fresh clone loads without a build; rebuild it after changing `src/`. Requires Node.js ≥ 24 and DSH `0.2.2-rc.5`.
