# statefullore/ — SillyTavern extension (deployed)

> **▶ Canonical workspace: `I:\Claude\`** (TrueNAS share, mounted as `I:` on both PCs).

Grouped 2026-05-27 by merging the old `statefullore/ext-code/` (extension code working copies) and `statefullore/project/` (project docs) into one folder.

The actual deployed extension code lives on GitHub: `cgstever/StatefulLore`. This folder holds working copies + project docs.

| Folder | What |
|--------|------|
| **`ext-code/`** | Extension source files (`index.js` and diagnostics). Was `statefullore/ext-code/` before reorg. |
| **`project/`** | Project-level docs and the original `statefullore/project/` content. Was `statefullore/project/` before reorg. Contains `instruct.pdf` and similar. |

## Root files (working copies based on 2.3.0)

Local change in `core.js` for Master World. Both completion paths pass the player message, generation type and saved retry state. Covered by `../xchange/engine/_master_turn_test.mjs`. Pending live verification and deployment.

| File | What |
|------|------|
| `core.js` / `index.js` / `manifest.json` | Extension code as deployed (core.js + manifest = 2.3.0, model profiles). |
| `_character_followup_test.mjs` | Reply-triggered continuation checks, including the real X-Change engine and StatefulLore fetch hook with a simulated generation endpoint. Run with Node. |
| `_lore_update_test.mjs` | Check Update installs the announced version: stale raw GitHub copy refetched via the contents API (plain and refs/heads URLs), a still-stale copy refused before activation, legacy entries with no saved versionUrl recovered from the lore's data. Run with Node (last two checks need network). |
| `_reply_question_test.mjs` | Hidden question after a reply (lore `replyQuestion` / `applyAnswer`): result saved, text untouched, failure, swipe, edit, new message or persona reset while it runs, follow-up text included. Run with Node. |
| `MODEL_PROFILES.md` | How model profiles work (sampler / lore knobs / txMode repair·beats). Ships in the repo. |
| `.push_files.py` | Push files to `cgstever/StatefulLore` (Contents API; PAT read from root `api-keys.txt`). `python3 .push_files.py "msg" local=repo/path ...` |
| `_push_v2*.py`, `_push_v208_bootstrap.py` | Old one-off push scripts (history). |

---

## How it works

The ST extension loads either the **D&D engine** (`../games/zork/` → GitHub `cgstever/simple-lore`) or the **X-Change engine** (`../xchange/engine/x_change_world.js` → GitHub `cgstever/overwrite-st`) based on the active character card. It polls `version.json` on each engine's repo for updates.

GitHub PAT + push patterns: see `../api-keys.txt` (root) and the relevant engine's CLAUDE.md (`../xchange/CLAUDE.md` for X-Change, `../games/zork/CLAUDE.md` for D&D).
