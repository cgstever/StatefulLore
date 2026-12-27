# Model profiles (StatefulLore 2.3.17)

`MODEL_PROFILES` in `core.js` picks a profile from the model name of each chat-completion request
(case-insensitive substring; first match wins; `settings.modelProfiles` entries are checked first).

| field | meaning |
|---|---|
| `sampler` | values written into the request (`temperature`, `top_p`, `frequency_penalty`, `presence_penalty`, ...) |
| `lore` | handed to the active lore as `globalThis.XCW_PROFILE`; the lore decides what each knob means (X-Change: `tx_words` TX length, `no_prefill` no reply starter, `reply_hint` length/voice note on ordinary turns, `no_form` no scene-form request) |
| `txMode` | how a lore `generationPlan` is run: `single` (as is), `repair` (check with `lore.checkReply`, write only the missing beats and set them before the closing paragraph), `beats` (one call per planned paragraph, stitched) |
| `maxRepairs` | `repair`: most beats added; `beats`: retries per paragraph |
| `include` | extra fields for the request body, sent through SillyTavern's "include body" text (custom source) |
| `keepStart` | marks how much of the instructions is the same as last turn (`strata_prefix`), so Strata doesn't read it again |
| `tidyEnd` | a reply that stops mid-sentence keeps its whole sentences and an open quotation is closed (non-streaming) |

Plans only run on non-streaming requests; any error falls back to a normal send.
Profile numbers come from the local-model ladder (`tmp/local-tx-test` on the workspace share).
