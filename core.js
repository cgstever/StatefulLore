/**
 * StatefulLore  --  SillyTavern Extension
 *
 * A programmable lore engine that replaces ST's lorebook with stateful,
 * code-driven game logic. Loads JS lore modules that implement
 * processTurn() and handleResponse(). The extension handles ST integration,
 * state persistence, and injection plumbing. The lore module handles all
 * game logic.
 *
 * Cross-device sync: import a lore file once on any browser -> it uploads to
 * your ST server -> every other browser/device on the same ST instance auto-
 * loads it on next page load. No manual steps required.
 */

// -- Constants ---------------------------------------------------------------

const MODULE_NAME = 'StatefulLore';

const DEFAULTS = {
    enabled: true,
    active_lore: null,
    debug: false,
    server_lores: {},
    scenePageMode: true,
    recentMessageCount: 3,
    maxSummaryTokens: 400,
    // v2.0.4: the card's first_mes (greeting) sets scene context that fights
    // scene/scenario overrides the user configures in the extension. Stripping
    // it from the API payload lets the extension's scene setup win. Greeting
    // stays in the ST UI for reference.
    skipGreetingInHistory: true,
    // v2.1.1: open the active lore's floating HUD automatically on startup.
    // True keeps the long-standing behaviour; turn it off if you'd rather open
    // the panel yourself from the Float button.
    autoOpenHud: true,
    characterFollowUps: true,
};

// -- Runtime state -----------------------------------------------------------

let settings = {};
let activeLore = null;
let lastTurnResult = null;
let replyRevision = 0;

// -- Debug log buffer (v2.0.5) ----------------------------------------------
// Captures one turn's worth of [OW]/[XCW]/[XR] console output + explicit
// markers (USER_MSG, PROCESS_TURN_*, AI_RESPONSE, etc) into a per-turn array
// that gets flushed into state._debug_dump.turn_log when state is persisted.
// A daemon on the server side (xcw-watcher) renders these into per-character
// .md/.log files so debugging doesn't require pasting browser console.

let _debugLogBuffer = [];
let _lastAssembled = null;  // {messages, engine} — captured per turn, flushed to state
const _DEBUG_BUFFER_CAP = 800;
const _DEBUG_PREFIXES = ['[OW]', '[XCW]', '[XR]'];

const _origConsoleLog = console.log.bind(console);
const _origConsoleError = console.error.bind(console);
const _origConsoleWarn = console.warn.bind(console);

function _captureLog(level, args) {
    try {
        const first = args[0];
        if (typeof first !== 'string') return;
        let matched = false;
        for (const p of _DEBUG_PREFIXES) {
            if (first.startsWith(p)) { matched = true; break; }
        }
        if (!matched) return;
        const ts = new Date().toISOString();
        const parts = [];
        for (const a of args) {
            if (typeof a === 'string') parts.push(a);
            else {
                try { parts.push(JSON.stringify(a)); }
                catch (_) { parts.push(String(a)); }
            }
        }
        let line = parts.join(' ');
        if (line.length > 4000) line = line.substring(0, 4000) + '...[truncated]';
        _debugLogBuffer.push(`${ts} ${level} ${line}`);
        if (_debugLogBuffer.length > _DEBUG_BUFFER_CAP) {
            _debugLogBuffer.splice(0, _debugLogBuffer.length - _DEBUG_BUFFER_CAP);
        }
    } catch (_) { /* never let logging crash anything */ }
}

console.log = function (...args) { _captureLog('LOG ', args); _origConsoleLog(...args); };
console.error = function (...args) { _captureLog('ERR ', args); _origConsoleError(...args); };
console.warn = function (...args) { _captureLog('WARN', args); _origConsoleWarn(...args); };

function _resetDebugBuffer() { _debugLogBuffer = []; }

function _pushDebugMarker(label, payload) {
    try {
        const ts = new Date().toISOString();
        let detail = '';
        if (payload !== undefined) {
            if (typeof payload === 'string') {
                detail = payload.length > 600 ? payload.substring(0, 600) + '...[truncated]' : payload;
            } else {
                try { detail = JSON.stringify(payload).substring(0, 600); }
                catch (_) { detail = String(payload); }
            }
        }
        _debugLogBuffer.push(`${ts} MARK ${label}${detail ? ' ' + detail : ''}`);
        if (_debugLogBuffer.length > _DEBUG_BUFFER_CAP) {
            _debugLogBuffer.splice(0, _debugLogBuffer.length - _DEBUG_BUFFER_CAP);
        }
    } catch (_) { /* swallow */ }
}

function _flushDebugBuffer(state) {
    try {
        if (!state || typeof state !== 'object') return;
        if (!state._debug_dump || typeof state._debug_dump !== 'object') {
            state._debug_dump = {};
        }
        state._debug_dump.turn_log = _debugLogBuffer.slice();
        state._debug_dump.flushed_at = new Date().toISOString();
        state._debug_dump.extension_version = '2.0.16';
        if (_lastAssembled) {
            state._debug_dump.assembled = _lastAssembled;
        }
    } catch (_) { /* swallow */ }
}

// v2.0.14 — write per-turn debug payload to a sidecar file outside the chat log.
// Engine _xrebuild (full shadow ~165KB) and extension _debug_dump.assembled (full
// prompt capture ~140KB) together bloat each chat message snapshot by ~310KB.
// ST reloads the entire chat JSONL on every turn, so historical debug accumulates
// linear slowdown. Move them to per-turn files under chats_debug/ which ST never
// reads, then strip from state before saveChat.
//
// On upload failure, do NOT strip — fall back to the old behavior (debug stays in
// main JSONL). Zero data loss either way; the chat just stays slow that turn.
async function _writeSidecarDebug(state) {
    try {
        if (!state || typeof state !== 'object') return;
        const hasShadow = !!state._xrebuild;
        const hasAssembled = !!(state._debug_dump && state._debug_dump.assembled);
        if (!hasShadow && !hasAssembled) return;

        const ctx = SillyTavern.getContext();
        const charName = ctx?.characters?.[ctx.characterId]?.name || ctx?.name2 || 'Unknown';

        // Chat ID resolver — try ST APIs, fall back to first-message send_date
        // (unique-per-chat, deterministic across reloads, safe for filenames).
        const chatId = _currentChatId(ctx);
        if (!chatId) {
            console.warn('[XCW-sidecar] No chat ID — skipping sidecar (debug stays in main JSONL this turn)');
            return;
        }

        const turn = (state.turn != null) ? state.turn
                   : (state._xrebuild && state._xrebuild.turn != null) ? state._xrebuild.turn
                   : 0;

        // v2.1.4 — resolve the swipe index of the AI message this capture belongs to.
        // Without it every swipe of a turn overwrote the same sidecar and only the
        // LAST swipe survived, so the first generation of a turn (the one that
        // carries the lore's events and directive; later swipes take its regen
        // branch) was unrecoverable. Same message-resolution walk as writeMsgState
        // so the index always matches the state slot that was saved.
        let swipeIdx = 0;
        try {
            const chatArr = ctx.chat || [];
            for (let i = chatArr.length - 1; i >= 0; i--) {
                const m = chatArr[i];
                if (m && !m.is_user && !m.is_system) {
                    swipeIdx = parseInt(m.swipe_id, 10) || 0;
                    break;
                }
            }
        } catch (_) { /* default 0 */ }

        const payload = {
            captured_at: new Date().toISOString(),
            character: charName,
            chat_id: chatId,
            turn: turn,
            swipe: swipeIdx,
            engine_version: state.engine_version || null,
            _xrebuild: state._xrebuild || null,
            _debug_dump_assembled: (state._debug_dump && state._debug_dump.assembled) || null,
        };

        const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');
        const turnStr = String(turn).padStart(4, '0');
        // IMPORTANT: ST's /api/files/upload validates the name with
        // validateAssetFileName (src/endpoints/assets.js): the regex
        // /^[a-zA-Z0-9_\-.]+$/ REJECTS any '/', so a nested name 400s and the
        // upload silently fails (debug falls back inline -> chat keeps bloating).
        // VERIFIED against the live validator (engine/_validate_name_test.mjs).
        // So use a FLAT name (no slashes) encoding char + chat + turn. Lands at
        // data/<user>/user/files/. _pull_logs.py reads this flat name.
        // v2.1.4 — swipe index appended so swipes no longer overwrite each other.
        const swipeStr = String(swipeIdx).padStart(2, '0');
        const filename = `xcwdbg_${safe(charName)}_${safe(chatId)}_turn_${turnStr}_s${swipeStr}.json`;

        const headers = ctx.getRequestHeaders();
        const body = JSON.stringify(payload);
        const data = btoa(unescape(encodeURIComponent(body)));

        const resp = await fetch('/api/files/upload', {
            method: 'POST',
            headers,
            body: JSON.stringify({ name: filename, data }),
        });

        if (!resp.ok) {
            console.warn('[XCW-sidecar] Upload failed:', resp.status, '— keeping debug in main JSONL (fallback)');
            return;
        }

        // Upload succeeded — strip the heavy fields from state so saveChat
        // writes a small line. _xrebuild_log stays (small rolling buffer).
        delete state._xrebuild;
        if (state._debug_dump) {
            delete state._debug_dump.assembled;
            state._debug_dump.sidecar_turn = turn;
            state._debug_dump.sidecar_swipe = swipeIdx;
            state._debug_dump.sidecar_file = filename;
        }
    } catch (e) {
        console.error('[XCW-sidecar] Failed:', e && e.message ? e.message : e);
        // Don't throw — sidecar failure should never break a chat turn.
    }
}

// v2.0.5 — build the rich per-turn capture used by both completion modes.
function _buildAssembledCapture(opts) {
    try {
        const {
            mode, payload, turnResult, pending, isPriorityTurn,
            systemText, messagesIn, charData, ctx, _personaDesc,
            personaState, settings, promptString,
        } = opts;
        const _trClean = {};
        for (const k of Object.keys(turnResult || {})) {
            if (k === 'state' || k === 'persona_state') continue;
            _trClean[k] = turnResult[k];
        }
        const cap = {
            captured_at: new Date().toISOString(),
            mode: mode,
            priority: !!isPriorityTurn,
            messages: (payload.messages || []).map(m => ({ role: m.role, content: m.content || '' })),
            turnResult: _trClean,
            processTurn_inputs: {
                systemText: systemText || '',
                messages_in: (messagesIn || []).map(m => ({ role: m.role, content_chars: (m.content || '').length })),
                charNameHint: charData?.name || null,
                personaName: ctx?.name1 || null,
                personaDescription: _personaDesc || '',
                cardPersonality: charData?.personality || '',
                cardDescription_chars: (charData?.description || '').length,
                cardScenario: charData?.scenario || '',
                locationOverride: settings?.locationOverride || '',
                scenarioOverride: settings?.scenarioOverride || '',
            },
            pending: pending || null,
            settings_snapshot: {
                scenePageMode: settings?.scenePageMode,
                recentMessageCount: settings?.recentMessageCount,
                maxSummaryTokens: settings?.maxSummaryTokens,
                debug: settings?.debug,
                skipGreetingInHistory: settings?.skipGreetingInHistory,
                locationOverride: settings?.locationOverride || null,
                scenarioOverride: settings?.scenarioOverride || null,
                active_lore: settings?.active_lore,
            },
            personaState: personaState || null,
            engine_summary: {
                systemPrompt_chars: (turnResult?.systemPrompt || '').length,
                header_chars:       (turnResult?.header || '').length,
                brief_chars:        (turnResult?.brief || '').length,
                inject_count:       (turnResult?.inject || []).length,
                events_keys:        turnResult?.events ? Object.keys(turnResult.events) : [],
            },
        };
        if (promptString) cap.prompt_string = promptString;
        return cap;
    } catch (_) { return null; }
}

// -- Message-based state helpers ---------------------------------------------

// v2.3.6 — one chat-id resolver: ST APIs, then the chat's id hash, then the first message's send_date
// (unique per chat, stable across reloads). Used for sidecar names and handed to the lore as `chatId`
// so it reloads its in-memory state only when the chat changes (Cody 12/20: "relaoding every should
// ony happen if the chat hash changes").
function _currentChatId(ctx) {
    let chatId = null;
    try {
        ctx = ctx || SillyTavern.getContext();
        if (typeof ctx.getCurrentChatId === 'function') chatId = ctx.getCurrentChatId();
        if (!chatId && typeof globalThis.getCurrentChatId === 'function') chatId = globalThis.getCurrentChatId();
        if (!chatId && ctx.chat_metadata && ctx.chat_metadata.chat_id_hash) chatId = String(ctx.chat_metadata.chat_id_hash);
        if (!chatId && Array.isArray(ctx.chat) && ctx.chat.length > 0 && ctx.chat[0] && ctx.chat[0].send_date) {
            chatId = String(ctx.chat[0].send_date);
        }
    } catch (_) { /* ignore */ }
    return chatId ? String(chatId) : null;
}

// v2.0.10 — DEEP-CLONE state on read. Prior versions returned a reference to
// the stored state object, which meant every swipe of a turn (and even prior
// turns' state) all ended up sharing the same mutable object. Result: when
// processTurn mutated `state` during swipe N, the mutation propagated back to
// every other swipe slot's saved state. Once chat.json serialized, all swipes
// looked identical — the lore's per-swipe reroll worked at runtime but never
// stuck per-slot. Cloning forces each call to start with a fresh independent
// state and write back its own snapshot.
function _cloneState(s) {
    if (s == null) return s;
    try { return JSON.parse(JSON.stringify(s)); }
    catch (_) { return s; }  // fall back to shared ref if non-serializable (extremely rare)
}

function readMsgState() {
    const ctx = SillyTavern.getContext();
    const chat = ctx.chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        if (!msg.is_user && !msg.is_system) {
            // v2.0.13 — on swipe N, msg.swipe_id is N but msg.variables[N] doesn't
            // exist yet (we're about to generate it). The previous code returned
            // undefined and walked back to the PRIOR AI message's state — whose
            // `_last_chat_msg_count` is stale → `isRegen` evaluated false →
            // processTurn re-ran full turn each swipe → turn counter incremented
            // and per-turn counters compounded.
            //
            // Fix: walk the CURRENT msg's variables slots from highest down,
            // returning the most recent completed swipe's state. That state's
            // `_last_chat_msg_count` matches current chatMsgCount → isRegen=true
            // → processTurn runs its regen branch → no turn increment and no
            // per-turn mutation, while the lore is still free to re-roll whatever
            // it re-rolls on a swipe.
            // v2.3.5 — the SELECTED swipe's own save wins. Swiping back to an earlier reply and
            // continuing used to load the newest slot's state (a swipe Cody did not keep). Only
            // a slot still being generated (no save yet) falls back to the newest completed one.
            const own = msg.variables?.[msg.swipe_id || 0]?.state;
            if (own !== undefined) return _cloneState(own);
            // v2.3.7 — a swipe being generated (the chat's LAST message, selected slot not saved yet) starts
            // from the reply BEFORE it, so every swipe re-rolls the turn from the same starting point
            // (Cody 12/20: "swipes and regens should use the last messages state"). A plain Regenerate
            // already lands here because SillyTavern removes the reply first.
            if (i === chat.length - 1) continue;
            if (msg.variables && typeof msg.variables === 'object') {
                const slotKeys = Object.keys(msg.variables)
                    .map(k => parseInt(k, 10))
                    .filter(k => !isNaN(k))
                    .sort((a, b) => b - a);  // newest swipe first
                for (const k of slotKeys) {
                    const s = msg.variables[k]?.state;
                    if (s !== undefined) return _cloneState(s);
                }
            }
            // No state on any slot of this AI msg — keep searching backwards
        }
    }
    return null;
}

async function writeMsgState(state) {
    const ctx = SillyTavern.getContext();
    const chat = ctx.chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        if (!msg.is_user && !msg.is_system) {
            msg.variables = msg.variables || {};
            msg.variables[msg.swipe_id || 0] = {
                ...(msg.variables[msg.swipe_id || 0] || {}),
                state,
            };
            await ctx.saveChat();
            // v2.0.11 — refresh HUD on every save (see writeTurnState comment)
            try {
                if (activeLore && typeof activeLore.updateHud === 'function') {
                    activeLore.updateHud(state, activeLore._config);
                }
            } catch (_) { /* HUD refresh is best-effort */ }
            return;
        }
    }
    // Turn 1 — no AI message exists yet; state held in lastTurnResult
    // and written when onMessageReceived fires after the first response.
}

function readPersonaState() {
    const ctx = SillyTavern.getContext();
    const chat = ctx.chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        if (!msg.is_user && !msg.is_system) {
            const ps = msg.variables?.[msg.swipe_id || 0]?.personaState;
            if (ps !== undefined) return _cloneState(ps);
            if (i === chat.length - 1) continue;   // v2.3.7 — a swipe being generated starts from the reply before it
            // v2.3.5 — same as readMsgState: a swipe still being generated has no save yet, so use
            // the newest completed swipe of THIS message, not the previous message's persona state.
            if (msg.variables && typeof msg.variables === 'object') {
                const slots = Object.keys(msg.variables).map(k => parseInt(k, 10)).filter(k => !isNaN(k)).sort((a, b) => b - a);
                for (const k of slots) {
                    const p2 = msg.variables[k]?.personaState;
                    if (p2 !== undefined) return _cloneState(p2);
                }
            }
            // No personaState on any swipe of this message — keep searching backwards
        }
    }
    return null;
}

async function writePersonaState(personaState) {
    const ctx = SillyTavern.getContext();
    const chat = ctx.chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        const msg = chat[i];
        if (!msg.is_user && !msg.is_system) {
            msg.variables = msg.variables || {};
            msg.variables[msg.swipe_id || 0] = {
                ...(msg.variables[msg.swipe_id || 0] || {}),
                personaState,
            };
            await ctx.saveChat();
            return;
        }
    }
}

// Write both state and personaState in a single saveChat call
// v2.0.11 — also refresh the HUD here. After v2.0.10's clone-on-read, the HUD
// holds a snapshot reference; without an explicit refresh on every save, any
// turn whose updateHud() call in the fetch interceptor was skipped (errors,
// unusual paths) leaves the HUD frozen on the prior clone. Doing it here is
// the catch-all — every successful state write also pings the HUD.
async function writeTurnState(state, personaState, msg, slot, isCurrent, replyText, debug = true) {
    const ctx = SillyTavern.getContext();
    if (debug) {
        _flushDebugBuffer(state);
        await _writeSidecarDebug(state);
    }
    if (!isCurrent()) return false;
    const textChanged = replyText !== msg.mes;
    msg.variables ??= {};
    msg.variables[slot] = { ...msg.variables[slot], state, personaState };
    if (textChanged) {
        msg.mes = replyText;
        if (Array.isArray(msg.swipes)) msg.swipes[slot] = replyText;
    }
    window._owLastTurnState = state;
    await ctx.saveChat();
    if (SillyTavern.getContext().chat.at(-1) === msg && (msg.swipe_id || 0) === slot
        && msg.variables?.[slot]?.state === state) {
        try { activeLore?.updateHud?.(state, activeLore._config); } catch (_) { /* best effort */ }
        if (textChanged) {
            try { ctx.updateMessageBlock?.(ctx.chat.length - 1, msg); }
            catch (err) { console.warn('[OW] Saved reply could not be redrawn:', err.message); }
        }
    }
    return true;
}

// -- Lore module loading -----------------------------------------------------

async function loadLoreFromSource(source, key) {
    const blob = new Blob([source], { type: 'text/javascript' });
    const url = URL.createObjectURL(blob);
    try {
        const mod = await import(url);
        const lore = mod.default;
        if (!lore || typeof lore.processTurn !== 'function') {
            throw new Error('Lore module must export default with processTurn()');
        }
        if (typeof lore.init === 'function') {
            lore._config = lore.init(lore.data || {});
        }
        lore._key = key;
        lore._source = source;
        console.log(`[OW] Loaded: ${lore.name || key} v${lore.version || '?'}`);
        return lore;
    } finally {
        URL.revokeObjectURL(url);
    }
}

async function uploadLoreToServer(source, key) {
    const uploadName = key + '.lore.txt';
    const headers = SillyTavern.getContext().getRequestHeaders();
    const data = btoa(unescape(encodeURIComponent(source)));
    const resp = await fetch('/api/files/upload', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: uploadName, data }),
    });
    if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`ST file upload failed ${resp.status}: ${text.slice(0, 200)}`);
    }
    const result = await resp.json();
    const serverPath = result.path || result.url;
    if (!serverPath) throw new Error('ST upload response had no path: ' + JSON.stringify(result));
    return serverPath;
}

async function importAndActivateLore(source, filename, { sourceUrl = null } = {}) {
    const key = filename.replace(/\.js$/, '');
    const lore = await loadLoreFromSource(source, key);
    activeLore = lore;
    settings.active_lore = key;
    // Persist to ST server BEFORE returning so Update/Reload reliably sees fresh bytes.
    // Previously fire-and-forget — caused Update-then-Reload to return stale bytes if the
    // upload hadn't committed, or to fake success if the upload silently failed.
    try {
        const serverPath = await uploadLoreToServer(source, key);
        settings.server_lores = settings.server_lores || {};
        const prev = typeof settings.server_lores[key] === 'object' ? settings.server_lores[key] : {};
        const entry = { path: serverPath, name: lore.name || key, version: lore.version || '?' };
        // v2.3.11 — a lore may declare its URLs inside data (X-Change World does); older builds saved null.
        entry.sourceUrl  = sourceUrl || lore.sourceUrl || lore.data?.sourceUrl || prev.sourceUrl || null;
        entry.versionUrl = lore.versionUrl || lore.data?.versionUrl || prev.versionUrl || null;
        settings.server_lores[key] = entry;
        console.log(`[OW] Lore persisted to ST server: ${serverPath}`);
    } catch (ex) {
        console.warn('[OW] Server upload failed:', ex.message);
        throw new Error(`Server persistence failed: ${ex.message}`);
    }
    saveSettings();
    return lore;
}

// v2.3.10 — raw.githubusercontent.com ignores the ?t= query in its cache key (5-minute max-age), so
// an update right after a push can download the previous file even though version.json is already
// new (Cody 12/22: "Updated v7.29.6 → v7.29.6"). When the file's own version isn't the expected one,
// fetch the same file through the GitHub contents API, which serves the branch head.
function _loreSourceVersion(source) {
    return (String(source).slice(0, 4000).match(/"version"\s*:\s*"([^"]+)"/) || [])[1] || null;
}
function _githubApiUrl(url) {
    // raw.githubusercontent.com/<owner>/<repo>/<branch>/<path>, or .../refs/heads/<branch>/<path> (and refs/tags).
    const m = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(?:refs\/(?:heads|tags)\/)?([^/]+)\/([^?#]+)/.exec(url);
    return m ? `https://api.github.com/repos/${m[1]}/${m[2]}/contents/${m[4]}?ref=${encodeURIComponent(m[3])}` : null;
}
async function loadLoreFromUrl(url, expectVersion = null) {
    const bustUrl = url + (url.includes('?') ? '&' : '?') + 't=' + Date.now();
    const resp = await fetch(bustUrl, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`Fetch ${url} failed: ${resp.status}`);
    let source = await resp.text();
    const apiUrl = expectVersion && _loreSourceVersion(source) !== expectVersion ? _githubApiUrl(url) : null;
    if (apiUrl) {
        console.warn(`[OW] ${url} served v${_loreSourceVersion(source)}, expected v${expectVersion}; fetching the branch head`);
        const fresh = await fetch(apiUrl, { cache: 'no-store', headers: { Accept: 'application/vnd.github.raw' } });
        if (fresh.ok) {
            const text = await fresh.text();
            if (_loreSourceVersion(text) === expectVersion) source = text;
        }
    }
    // Never activate or save a copy that isn't the announced version; the stored module stays as it was.
    if (expectVersion && _loreSourceVersion(source) !== expectVersion) {
        throw new Error(`GitHub is still serving v${_loreSourceVersion(source) || '?'} instead of v${expectVersion}; try again in a few minutes`);
    }
    const filename = url.split('/').pop().split('?')[0] || 'lore.js';
    return importAndActivateLore(source, filename, { sourceUrl: url });
}

async function activateStoredLore(key) {
    const entry = settings.server_lores?.[key];
    const serverPath = typeof entry === 'string' ? entry : entry?.path;
    if (!serverPath) {
        console.warn(`[OW] No server path found for lore: ${key}`);
        return null;
    }
    const resp = await fetch(serverPath);
    if (!resp.ok) throw new Error(`Fetch failed: ${resp.status}`);
    const source = await resp.text();
    activeLore = await loadLoreFromSource(source, key);
    settings.active_lore = key;
    saveSettings();
    return activeLore;
}

async function syncLoreFromServer(key, serverPath) {
    console.log(`[OW] Loading lore from server: ${key}`);
    const resp = await fetch(serverPath);
    if (!resp.ok) throw new Error(`Fetch failed: ${resp.status}`);
    const source = await resp.text();
    const lore = await loadLoreFromSource(source, key);
    // Upgrade legacy string entry to rich object — preserve sourceUrl/versionUrl
    const prev = typeof settings.server_lores[key] === 'object' ? settings.server_lores[key] : {};
    settings.server_lores[key] = { ...prev, path: serverPath, name: lore.name || key, version: lore.version || '?',
        sourceUrl: prev.sourceUrl || lore.sourceUrl || lore.data?.sourceUrl || null,
        versionUrl: prev.versionUrl || lore.versionUrl || lore.data?.versionUrl || null };
    saveSettings();
    console.log(`[OW] Loaded from server: ${key} v${lore.version || '?'}`);
    return { lore, source };
}

// -- Auto-update -------------------------------------------------------------

async function checkForLoreUpdate(silent = false) {
    const key = settings.active_lore;
    const entry = settings.server_lores?.[key];
    const versionUrl = (typeof entry === 'object' && entry?.versionUrl) || activeLore?.versionUrl || activeLore?.data?.versionUrl || null;
    const sourceUrl  = (typeof entry === 'object' && entry?.sourceUrl)  || activeLore?.sourceUrl || activeLore?.data?.sourceUrl || null;

    if (!sourceUrl) {
        if (!silent) showLoreInfo('No source URL stored for this lore.', 'err');
        return false;
    }

    // Capture the version we're upgrading FROM before any fetch — used in the success toast.
    const priorVersion = activeLore?.version ?? null;

    if (!silent) showLoreInfo('Checking for updates...', '');
    try {
        // If a versionUrl is available, do a lightweight version check first
        let remoteVersion = null;
        if (versionUrl) {
            const resp = await fetch(versionUrl + (versionUrl.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
            if (!resp.ok) throw new Error(`Version check failed: ${resp.status}`);
            ({ version: remoteVersion } = await resp.json());

            if (priorVersion === remoteVersion) {
                if (!silent) showLoreInfo(`Already up to date: v${priorVersion}`, 'ok');
                return false;
            }

            const fromStr = priorVersion ? `v${priorVersion}` : 'none';
            showLoreInfo(`Updating lore: ${fromStr} → v${remoteVersion}…`, '');
        }

        // Re-fetch the full lore from its source URL — await persists the new bytes to ST server.
        await loadLoreFromUrl(sourceUrl, remoteVersion);
        const newVersion = activeLore?.version || '?';
        const fromTo = priorVersion ? `v${priorVersion} → v${newVersion}` : `v${newVersion}`;
        showLoreInfo(`Updated ${fromTo} — Reload to apply`, 'ok');
        return true;
    } catch (ex) {
        if (!silent) showLoreInfo(`Update check failed: ${ex.message}`, 'err');
        console.warn('[OW] Update check failed:', ex);
        return false;
    }
}

// -- Macro replacement -------------------------------------------------------

/**
 * Replace SillyTavern-style macros ({{user}}, {{char}}, etc.) in a string.
 * Lore modules may use these placeholders in their output; ST's own macro
 * system doesn't run on content the extension injects, so we handle it here.
 */
function resolveMacros(text, ctx) {
    if (!text || typeof text !== 'string') return text;
    const userName = ctx?.name1 || 'User';
    const charName = ctx?.characters?.[ctx.characterId]?.name || ctx?.name2 || 'Character';
    return text
        .replace(/\{\{user\}\}/gi, userName)
        .replace(/\{\{char\}\}/gi, charName);
}

// -- Generate interceptor ----------------------------------------------------

// overwriteInterceptor is kept as a no-op so ST doesn't crash if it calls this
// global by convention.  All work — processTurn, scene page assembly, injection —
// is now handled exclusively by the fetch interceptor below.
globalThis.overwriteInterceptor = async function (chat, contextSize, abort, type) {};

// -- Scene Page assembly (Phase 2) -------------------------------------------

/**
 * Return sensible token budgets based on the model's context window size.
 * Called by buildScenePage so it can decide how many recent messages to keep
 * and how long the story summary / header sections are allowed to be.
 */

// ── v2.3.0 MODEL PROFILES (Cody 2026-12-18: "Save profiles for them in the statefullore plugin for
// each that tunes things to make it work perfect"). Picked automatically from the model the request
// goes to. `sampler` overrides the request's own values; `lore` is handed to the active lore module as
// globalThis.XCW_PROFILE (the lore decides what its knobs mean); `txMode` drives how a lore-supplied
// generation plan is run: 'single' (send as is), 'repair' (check the reply with lore.checkReply and
// reroll up to maxRepairs times, keeping the best), 'beats' (one call per planned paragraph, stitched).
// First match wins; substrings are matched case-insensitively against the model name.
const MODEL_PROFILES = [
    // The shared model on the P40 (Strata, infra/strata/README.md). `include` goes into the request as extra body fields;
    // `keepStart` marks the part of the instructions that did not change since the last turn, so the server doesn't read it again.
    { match: 'flash-next', label: 'Flash Next 125B', sampler: { temperature: 0.9, top_p: 0.95, frequency_penalty: 0, presence_penalty: 0.3 },
      include: { reasoning_effort: 'none' }, keepStart: true, tidyEnd: true,
      lore: { tx_words: 450, no_form: true, recent_turns: 20, reply_hint: 'Write the next reply in character, first person: what you say, do and feel right now. Put spoken words in quotation marks. Let something new happen: no phrase, gesture or opening words from your earlier replies. The notes about clothes, mood and numbers are for you alone. Act them out; never mention them, and never say what you do not feel or do not wear. Write only your own part: never write what the user says or does. Length: two full paragraphs, 100 to 160 words, even when your earlier replies were shorter.' }, txMode: 'repair', maxRepairs: 3 },
    // filled in from the model ladder (tmp/local-tx-test); see MODEL_PROFILES.md beside this file
    // Chat test 2026-12-19 (30 cards, 10-turn chats): with the scene form and no hint, Euryale wrote broken form
    // lines (4/90) and narrated in third person; Qwen with no_form + reply_hint: 0 leaks, first person, ~97 words.
    // Finalist run 2026-12-18: 30 cards (all five gender groups) x 5 effect pills, repair mode, P40.
    // all-changes / at-most-one-missed / median TX time: Mag Mell 92% / 100% / 70 s · Euryale 83% / 100% / 39 s
    // · Qwen3 4B 81% / 98% / 25 s · Anubis-Mini 65% / 93% / 52 s. 0 wrong pill counts in all 600 turns.
    { match: 'mag-mell', label: 'Mag Mell 12B', sampler: { temperature: 0.9, top_p: 1, frequency_penalty: 0, presence_penalty: 0 },
      lore: { tx_words: 450, no_form: true, reply_hint: 'Answer in character in one or two paragraphs (60 to 120 words): what you say, do and feel, written in first person as the character. Write only your own part: never write what the user says or does.' }, txMode: 'repair', maxRepairs: 3 },
    { match: 'euryale', label: 'Euryale 8B', sampler: { temperature: 0.9, top_p: 1, frequency_penalty: 0, presence_penalty: 0 },
      lore: { tx_words: 450, no_form: true, reply_hint: 'Answer in character in one or two paragraphs (60 to 120 words): what you say, do and feel, written in first person as the character. Write only your own part: never write what the user says or does.' }, txMode: 'repair', maxRepairs: 3 },
    { match: 'qwen3:4b', label: 'Qwen3 4B', sampler: { temperature: 0.9, top_p: 1, frequency_penalty: 0, presence_penalty: 0 },
      // no_form: it can't fill the scene form (copied the placeholders into its replies), so it writes prose only
      lore: { tx_words: 450, no_prefill: true, no_form: true,
              reply_hint: 'Answer in character in one or two paragraphs (60 to 120 words): what you say, do and feel, written in first person as the character. Write only your own part: never write what the user says or does.' },
      txMode: 'repair', maxRepairs: 3 },
    { match: 'anubis-mini', label: 'Anubis-Mini 8B', sampler: { temperature: 0.9, top_p: 1, frequency_penalty: 0, presence_penalty: 0 },
      lore: { tx_words: 450, no_form: true, reply_hint: 'Answer in character in one or two paragraphs (60 to 120 words): what you say, do and feel, written in first person as the character. Write only your own part: never write what the user says or does.' }, txMode: 'repair', maxRepairs: 3 },
];
// Any other model gets what worked on every small model tested; its sampler stays the user's own. Large hosted models can
// fill the scene form and keep their own length and voice.
const DEFAULT_PROFILE = { label: 'default', sampler: {}, lore: { tx_words: 450, no_form: true, reply_hint: 'Answer in character in one or two paragraphs (60 to 120 words): what you say, do and feel, written in first person as the character. Write only your own part: never write what the user says or does.' }, txMode: 'repair', maxRepairs: 3 };
const LARGE_PROFILE = { label: 'large', sampler: {}, lore: {}, txMode: 'single', maxRepairs: 0 };
// A hosted family name in a derivative or quantized local model is not a capability claim.
const LOCAL_VARIANT = /(?:^|[^a-z0-9])(?:distill(?:ed)?|gguf|local|\d+(?:\.\d+)?b|q[2-8](?:_[a-z0-9]+)*)(?=$|[^a-z0-9])/i;
const LARGE_MODELS = /\b(?:gpt-[4-9](?:o|\.\d+)?\b|o[1-9]\b|claude|gemini|grok|deepseek-(?:v|chat|r)|command-r-plus)/i;

// Extra body fields for this request, written as SillyTavern's own "include body" text (one `key: value` line each).
let _lastStart = { chat: null, text: '' };
function _addIncludes(payload, profile, chatId) {
    if (!profile || (!profile.include && !profile.keepStart)) return;
    const extra = { ...(profile.include || {}) }, first = payload.messages?.[0];
    if (profile.keepStart && first?.role === 'system' && typeof first.content === 'string') {
        const now = first.content, was = _lastStart.chat === chatId ? _lastStart.text : '';
        let same = 0;
        while (same < now.length && same < was.length && now[same] === was[same]) same++;
        if (same < now.length) same = now.lastIndexOf('\n', same - 1) + 1;
        if (same >= 2000) extra.strata_prefix = { message: 0, chars: same };
        _lastStart = { chat: chatId, text: now };
    }
    const lines = Object.entries(extra).map(([k, v]) => k + ': ' + JSON.stringify(v));
    const own = String(payload.custom_include_body || '').trimEnd();
    payload.custom_include_body = (own ? own + '\n' : '') + lines.join('\n');
}

function pickProfile(modelName) {
    const m = String(modelName || '').toLowerCase();
    const custom = (settings && Array.isArray(settings.modelProfiles)) ? settings.modelProfiles : [];
    for (const p of custom.concat(MODEL_PROFILES)) {
        if (p && p.match && m.includes(String(p.match).toLowerCase())) {
            const base = MODEL_PROFILES.find(item => m.includes(item.match)) ||
                (!LOCAL_VARIANT.test(m) && LARGE_MODELS.test(m) ? LARGE_PROFILE : DEFAULT_PROFILE);
            return { ...base, ...p, lore: { ...base.lore, ...p.lore } };
        }
    }
    return !LOCAL_VARIANT.test(m) && LARGE_MODELS.test(m) ? LARGE_PROFILE : DEFAULT_PROFILE;
}

// A reply that stops in the middle of a sentence keeps its whole sentences; an open quotation is closed. Left as it was, the
// model copies the broken ending in its next replies.
function _finishedText(text) {
    const t = String(text || '').trimEnd(), shut = x => x + ((x.match(/“/g) || []).length > (x.match(/”/g) || []).length ? '”' : (x.match(/"/g) || []).length % 2 ? '"' : '');
    if (!t) return text;
    if (/[.!?…”"*)\]~—-]$/.test(t)) return shut(t);
    const ends = [...t.matchAll(/[.!?…]+[”"*)]*(?=\s)/g)], last = ends.at(-1), at = last ? last.index + last[0].length : 0;
    return shut(at > t.length * 0.4 ? t.slice(0, at) : t + '.');
}
async function _tidyReply(response) {
    if (!response?.ok) return response;
    try {
        const data = await response.clone().json(), message = data?.choices?.[0]?.message;
        if (typeof message?.content !== 'string' || message.tool_calls?.length) return response;
        const text = _finishedText(message.content);
        if (text === message.content) return response;
        message.content = text;
        return new Response(JSON.stringify(data), { status: response.status, headers: { 'Content-Type': 'application/json' } });
    } catch (_) { return response; }
}

// Some chat templates leak the role word or a control token in front of a continued reply.
const _cleanModelText = t => String(t || '').replace(/^(?:\s*(?:<\|[^|>]*\|>|(?:assistant|model)(?=\s*\n|\s*$|\s*:)[ \t:]*|#{1,4} [^\n]{1,90}(?:\n|$)))+\s*/i, '');
function _replyText(json) {
    try { return _cleanModelText(json.choices[0].message.content); } catch (_) { return ''; }
}

// Runs the lore's generation plan for one request. Returns a Response for ST, or null to pass through.
async function runGenerationPlan(origFetch, url, opts, payload, plan, profile) {
    if (!plan || !activeLore || typeof activeLore.checkReply !== 'function') return null;
    if (payload.stream) return null;   // plans need the whole reply; streaming requests pass through
    const post = async (body) => {
        const r = await origFetch(url, Object.assign({}, opts, { body: JSON.stringify(body) }));
        const j = await r.json();
        return { ok: r.ok, status: r.status, json: j, text: _replyText(j) };
    };
    const respond = (base, text) => {
        const j = JSON.parse(JSON.stringify(base.json || {}));
        if (j.choices && j.choices[0] && j.choices[0].message) j.choices[0].message.content = text;
        return new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    if (profile.txMode === 'beats' && Array.isArray(plan.beatNotes) && plan.beatNotes.length) {
        // strip the single-pass plan text from the last user turn; the notes carry the beats instead
        const msgs = payload.messages.map(m => ({ ...m }));
        const lu = [...msgs].reverse().find(m => m.role === 'user');
        if (lu && plan.single && lu.content.includes(plan.single)) lu.content = lu.content.replace(plan.single, '').trim();
        const paras = []; let base = null;
        const notes = plan.beatNotes.concat(plan.closingNote ? [plan.closingNote] : []);
        for (let i = 0; i < notes.length; i++) {
            const isBeat = i < plan.beatNotes.length;
            let best = null;
            for (let a = 0; a <= (isBeat ? (profile.maxRepairs || 1) : 0); a++) {
                const body = Object.assign({}, payload, { messages: msgs.concat(paras.length ? [{ role: 'assistant', content: paras.join('\n\n') }] : [], [{ role: 'system', content: notes[i] }]),
                    max_tokens: Math.max(160, Math.round((plan.words || 450) / notes.length * 2.2)) });
                const r = await post(body);
                if (!r.ok) return null;
                base = base || r;
                const t = String(r.text || '').replace(/<\/?[a-zA-Z][\w-]*[^>]*>/g, '').trim();
                const miss = isBeat ? activeLore.checkReply(t, { beats: [plan.beats[i]] }).missing.length : 0;
                if (!best || miss < best.miss) best = { t, miss };
                if (!miss && t.split(/\s+/).length >= 30) break;
            }
            paras.push(best.t);
        }
        _pushDebugMarker('PLAN_BEATS', { paragraphs: paras.length, profile: profile.label });
        return respond(base, paras.join('\n\n'));
    }
    if (profile.txMode === 'repair') {
        // One normal pass. If the lore's check finds planned beats missing, write ONLY those beats as
        // paragraphs (one short call each, continuing from the reply) and set them in before the closing
        // paragraph. The good writing is kept; nothing is rerolled.
        const first = await post(payload);
        if (!first.ok) return null;
        const cleanRole = s => String(s || '').replace(/^\s*(?:<\|im_start\|>)?assistant:?[ \t]*\r?\n+/i, '').trim();
        let text = cleanRole(first.text);
        if (['length','content_filter'].includes(first.json?.choices?.[0]?.finish_reason)) return respond(first, text);
        const chk = activeLore.checkReply(text, plan);
        if (!chk.missingBeats.length || !Array.isArray(plan.beatNotes)) return respond(first, text);
        const paras = text.split(/\n\s*\n/).map(x => x.trim()).filter(Boolean);
        const closing = paras.length > 1 ? paras.pop() : '';
        const msgs = payload.messages.map(m => ({ ...m }));
        for (const bi of chk.missingBeats.slice(0, profile.maxRepairs || 3)) {
            const beat = plan.beats[bi];
            const written = paras.concat(closing).join('\n\n');
            const missing = activeLore.checkReply(written, {beats:[beat]}).missing;
            if (!missing.length) continue;
            const note = (plan.beatNotes[bi] || '').replace(/^Write the (first|next) paragraph/, 'Write one more paragraph');
            let got = '';
            for (let a = 0; a < 2 && !got; a++) {
                const body = Object.assign({}, payload, { messages: msgs.concat([{ role: 'assistant', content: paras.join('\n\n') }, { role: 'system', content: note }]),
                    max_tokens: 260 });
                const r = await post(body);
                if (!r.ok) break;
                if (['length','content_filter'].includes(r.json?.choices?.[0]?.finish_reason)) break;
                const chunks = cleanRole(r.text).replace(/<\/?[a-zA-Z][\w-]*[^>]*>/g, '').split(/\n\s*\n/);
                for (const chunk of chunks) {
                    const t = chunk.trim();
                    if (!t || /^(?:assistant|user|system):?(?:\s*$|\n)/im.test(t) || written.includes(t)) continue;
                    if (!activeLore.checkReply(t, { beats: [{ ...beat, axes: missing }] }).missing.length) {
                        got = t;
                        break;
                    }
                }
            }
            if (got) paras.push(got);
        }
        if (closing) paras.push(closing);
        const fixed = paras.join('\n\n');
        _pushDebugMarker('PLAN_REPAIR', { profile: profile.label, missing_before: chk.missing, missing_after: activeLore.checkReply(fixed, plan).missing });
        return respond(first, fixed);
    }
    return null;
}

function getTokenBudgets(contextSize) {
    if (contextSize <= 8192) {
        return { recentMessages: 2, maxSummaryTokens: 200, maxHeaderTokens: 600 };
    } else if (contextSize <= 16384) {
        return { recentMessages: 3, maxSummaryTokens: 400, maxHeaderTokens: 1000 };
    } else if (contextSize <= 32768) {
        return { recentMessages: 5, maxSummaryTokens: 600, maxHeaderTokens: 1200 };
    } else {
        return { recentMessages: 8, maxSummaryTokens: 800, maxHeaderTokens: 1500 };
    }
}

/**
 * Build a minimal, self-contained "scene page" that replaces the full chat
 * history.  The model receives everything it needs in five layers:
 *
 *   1. System message  – character card + guidelines (kept from ST)
 *   2. Scene context   – the state header from the lore engine
 *   3. Story summary   – compressed beat history ("Previously: …")
 *   4. Recent messages  – last N messages for dialogue continuity
 *   5. Current turn     – user message with the lore's injections
 *
 * @param {Object} pending - window._owPendingInjection data
 * @param {Array}  messages - payload.messages from the outgoing request
 * @returns {Array} the assembled scene page message array
 */

/**
 * Convert a messages array into a ChatML-formatted prompt string.
 * This gives the plugin full control over the prompt in text completion mode
 * without needing a model-specific chat template.
 */
function messagesToChatML(messages) {
    let prompt = '';
    for (const msg of messages) {
        prompt += '<|im_start|>' + (msg.role || 'user') + '\n' + (msg.content || '') + '<|im_end|>\n';
    }
    // v2.2.0 -- a hardcoded "Write the full transformation scene now..." system turn used
    // to be appended here on priority turns. That is lore prose written into the framework,
    // and it was redundant: the caller already appends the lore's own priorityDirective to
    // the message array before serialization, so the model got both.
    // End with assistant start token so the model generates
    prompt += '<|im_start|>assistant\n';
    return prompt;
}

/**
 * Apply the lore module's find/replace pairs to the payload messages.
 *
 * v2.2.0 -- this used to be postTxExamplePair() + applyPostTxExamples(), which read
 * card.data.extensions.xcw.mes_example_post_tx directly and knew that the swap was
 * gated on a transformation having happened. That is lore knowledge, and it does not
 * belong in the framework. The lore module now returns turnResult.messageReplacements
 * and this applies them without knowing what any of it means.
 */
function applyMessageReplacements(messages, pairs) {
    if (!Array.isArray(pairs) || !pairs.length || !Array.isArray(messages)) return 0;
    let hits = 0;
    for (const pair of pairs) {
        if (!pair || typeof pair.find !== 'string' || typeof pair.replace !== 'string') continue;
        if (!pair.find) continue;
        for (const m of messages) {
            if (!m || typeof m.content !== 'string' || !m.content.includes(pair.find)) continue;
            m.content = m.content.split(pair.find).join(pair.replace);
            hits++;
        }
    }
    if (hits) console.log('[OW] lore replacements applied in ' + hits + ' message(s)');
    return hits;
}

function buildScenePage(pending, messages) {
    const scenePage = [];

    // --- Scrub: swap in scrubbed messages if the lore engine provided them ---
    // The lore decides what to hide from the model; this just uses what it returns.
    if (pending.scrubbed_messages && pending.scrubbed_messages.length) {
        messages = pending.scrubbed_messages;
    }

    // --- Layer 1: System message (character card + guidelines) ---------------
    // v2.2.0 -- the hardcoded Stats:/Sex Baseline:/Anatomy Snapshot: regexes that used
    // to run here were X-Change card sections written into the generic framework. They
    // now come from the lore module as cardStripPatterns like everything else.
    const sysMsg = messages.find(m => m.role === 'system');
    if (sysMsg) {
        let sysContent = (sysMsg.content || '').replace(/\n{3,}/g, '\n\n').trim();

        // Apply lore-engine-driven card strip patterns (engine owns what to remove)
        for (const pat of (pending.cardStripPatterns || [])) {
            try { sysContent = sysContent.replace(new RegExp(pat, 'm'), ''); }
            catch(e) { /* skip bad pattern */ }
        }
        sysContent = sysContent.replace(/\n{3,}/g, '\n\n').trim();

        // v2.2.0 -- an anatomyOverride / stripWords rewrite used to run here: strip the
        // card's Appearance + Sexual Tendencies + Anatomy Snapshot blocks, filter lines
        // containing lore-supplied words, then splice replacement anatomy in after the
        // Name/Age/Sex header. Every part of that was X-Change-specific, it read the
        // lore's own state keys (_card_anatomy_override, _card_strip_words) straight out
        // of the extension, and it was dead in practice -- pending.systemPrompt below
        // replaces sysContent wholesale and both shipped lore modules set it. The lore
        // now does this inside the system prompt it already builds.

        // Replace system prompt entirely if the lore engine provided one
        if (pending.systemPrompt) {
            sysContent = pending.systemPrompt;

            // v2.2.0 -- a de-duplication pass used to live here, matching a literal
            // <transformation> tag to drop the copy that the lore put in BOTH the system
            // prompt and the priority directive. Matching a lore's tag name is exactly the
            // kind of thing that does not belong in the framework. Engine v7.13.29 stops
            // emitting the second copy instead.
        }

        // Append any system-position inject entries to the system message.
        //
        // v2.2.1 -- this MUST run after the systemPrompt replacement above. It used to run
        // before it, so the wholesale assignment threw every system-position inject away.
        // Both shipped lore modules set systemPrompt, which meant `position: 'system'` was
        // silently dead: a lore could ask for it, the extension would drop it, and nothing
        // anywhere reported a problem. Found when the X-Change engine started routing its
        // transformation reference there and 8 KB simply vanished from the payload.
        for (const inj of (pending.inject || [])) {
            if (!inj || !inj.text || inj.position !== 'system') continue;
            if (inj.text === pending.header || inj.text === pending.brief) continue;
            sysContent = inj.replace ? inj.text : sysContent + '\n' + inj.text;
        }

        scenePage.push({ role: 'system', content: sysContent });
    }

    // --- Layer 2: Scene context (lore engine header) ------------------------
    // Detect priority-injection turns: the lore engine flags turns where
    // content should be placed front-and-center (Layer 5) rather than as
    // background context (Layer 2).  recentMessageCount === 1 is kept as a
    // secondary signal for backwards compatibility.
    const isPriorityTurn = pending.priorityInjection === true
        || pending.recentMessageCount === 1;

    if (pending.header && !isPriorityTurn) {
        // Normal turn — header already contains <engine-data> wrapper from the
        // engine, so no extra wrapper needed. Story summary is appended into the
        // same system message so the model sees one unified data block.
        const summaryText = pending.condensedSummary || pending.storySummary || '';
        let headerContent = pending.header;
        if (summaryText) {
            // Insert story summary inside the engine-data block (before </engine-data>)
            const closeTag = '</engine-data>';
            const closeIdx = headerContent.lastIndexOf(closeTag);
            if (closeIdx !== -1) {
                headerContent = headerContent.substring(0, closeIdx)
                    + '\n<story-so-far>\n' + summaryText + '\n</story-so-far>\n'
                    + headerContent.substring(closeIdx);
            } else {
                // Fallback: append after header
                headerContent += '\n<story-so-far>\n' + summaryText + '\n</story-so-far>';
            }
        }
        scenePage.push({
            role: 'system',
            content: headerContent,
        });
    }
    // On priority turns the header is held back and injected into Layer 5,
    // so the model treats it as an active instruction rather than background.

    // --- Layer 4: Recent messages -------------------------------------------
    // Engine provides scrubbedRecentMessages (body-catalog terms removed from
    // assistant messages to prevent echo pattern). Fall back to slicing from
    // the full message array if the engine didn't provide them.
    let recentForPage;
    if (pending.scrubbedRecentMessages && pending.scrubbedRecentMessages.length > 0) {
        recentForPage = pending.scrubbedRecentMessages.slice();
    } else {
        const recentCount = pending.recentMessageCount
            || settings.recentMessageCount
            || 3;
        const chatMessages = messages.filter(m => m.role === 'user' || m.role === 'assistant');
        const sliceCount = recentCount * 2;
        recentForPage = chatMessages.slice(-sliceCount);
    }

    // Separate out the current (last) user message — it goes in Layer 5.
    let currentUserMsg = null;
    if (recentForPage.length > 0 && recentForPage[recentForPage.length - 1].role === 'user') {
        currentUserMsg = recentForPage.pop();
    }

    // Everything remaining is the dialogue history window.
    for (const m of recentForPage) {
        scenePage.push({ role: m.role, content: m.content });
    }

    // --- Layer 5: Current user message with injections ----------------------
    if (currentUserMsg) {
        let content = currentUserMsg.content || '';

        // Prepend the director brief — suppressed on priority turns
        if (pending.brief && !isPriorityTurn) {
            content = `<director>\n${pending.brief}\n</director>\n\n` + content;
        }

        // On priority turns the lore's directive goes in as the final system
        // message after assembly instead of being embedded here, so the user
        // message stays clean.

        // Process remaining inject entries (non-system, non-header, non-brief)
        for (const inj of (pending.inject || [])) {
            if (!inj || !inj.text) continue;
            if (inj.text === pending.header || inj.text === pending.brief) continue;
            if (inj.position === 'system') continue;  // already handled in Layer 1

            switch (inj.position) {
                case 'before_last_user':
                    content = inj.text + '\n\n' + content;
                    break;
                case 'after_last_user':
                    content = content + '\n\n' + inj.text;
                    break;
                case 'depth': {
                    const depth = inj.depth || 0;
                    // On priority turns, skip depth-0 injections. The lore puts
                    // its own instructions in the directive for these turns, and
                    // depth-0 hard rules can work against them.
                    if (depth === 0 && isPriorityTurn) {
                        break;
                    }
                    // Normal turns: merge depth-0 into system message to
                    // prevent the model from echoing tags as visible text.
                    if (depth === 0 && scenePage.length > 0 && scenePage[0].role === 'system') {
                        scenePage[0].content += '\n\n' + inj.text;
                    } else {
                        const pos = Math.max(0, scenePage.length - depth);
                        scenePage.splice(pos, 0, {
                            role: inj.role || 'system',
                            content: inj.text,
                        });
                    }
                    break;
                }
                // prefill is handled after the user message is pushed
            }
        }

        scenePage.push({ role: 'user', content });
    }

    // --- Prefill (assistant priming) ----------------------------------------
    for (const inj of (pending.inject || [])) {
        if (inj && inj.text && inj.position === 'prefill') {
            scenePage.push({ role: 'assistant', content: inj.text });
        }
    }

    return scenePage;
}

function applyInjection(chat, inj, stFormat) {
    if (!inj || !inj.text) return;

    const isUser = (m) => stFormat ? (m.is_user && !m.is_system) : m.role === 'user';
    const isSystem = (m) => stFormat ? m.is_system : m.role === 'system';
    const getMes = (m) => stFormat ? (m.mes || '') : (m.content || '');
    const setMes = (m, val) => { if (stFormat) m.mes = val; else m.content = val; };

    switch (inj.position) {
        case 'system': {
            const idx = chat.findIndex(isSystem);
            if (idx >= 0) {
                setMes(chat[idx], inj.replace ? inj.text : getMes(chat[idx]) + '\n' + inj.text);
            }
            break;
        }
        case 'before_last_user': {
            for (let i = chat.length - 1; i >= 0; i--) {
                if (isUser(chat[i])) {
                    setMes(chat[i], inj.text + '\n\n' + getMes(chat[i]));
                    break;
                }
            }
            break;
        }
        case 'after_last_user': {
            for (let i = chat.length - 1; i >= 0; i--) {
                if (isUser(chat[i])) {
                    setMes(chat[i], getMes(chat[i]) + '\n\n' + inj.text);
                    break;
                }
            }
            break;
        }
        case 'depth': {
            const depth = inj.depth || 0;
            const pos = Math.max(0, chat.length - depth);
            if (stFormat) {
                chat.splice(pos, 0, {
                    name: '', is_user: false, is_system: true,
                    mes: inj.text, send_date: new Date().toISOString(),
                });
            } else {
                chat.splice(pos, 0, { role: inj.role || 'system', content: inj.text });
            }
            break;
        }
        case 'prefill': {
            if (stFormat) {
                chat.push({
                    name: '', is_user: false, is_system: false,
                    mes: inj.text, send_date: new Date().toISOString(),
                });
            } else {
                chat.push({ role: 'assistant', content: inj.text });
            }
            break;
        }
    }
}

// -- Post-response handler ---------------------------------------------------

// A follow-up is another generation on the selected reply, using its saved state.
// Keep the engine input separate from the rewritten backend payload.
function makeReplyFollowUp(origFetch, url, opts, payload, ctx, input, lore) {
    const textMode = typeof payload.prompt === 'string' && !Array.isArray(payload.messages);
    const api = ctx.mainApi;
    return async (reply, state, personaState, stillSelected) => {
        const messages = [...input.messages, { role: 'assistant', content: reply }];
        const turn = await lore.processTurn({ ...input, messages, state: _cloneState(state),
            personaState: _cloneState(personaState), followUp: true });
        if (!turn?.state || turn.ok === false || !stillSelected()) return null;
        // Only the engine's current instructions and visible reply belong in this
        // request. Old user input could repeat an action or reveal a hidden event.
        const pending = { ...turn, scrubbed_messages: null, scrubbedRecentMessages: null };
        for (const key of ['systemPrompt', 'header', 'brief', 'priorityDirective', 'storySummary']) {
            pending[key] = resolveMacros(pending[key], ctx);
        }
        pending.inject = (pending.inject || []).map(i => ({ ...i, text: resolveMacros(i.text, ctx) }));
        const visible = [
            { role: 'system', content: pending.systemPrompt || '' },
            { role: 'assistant', content: reply },
            { role: 'user', content: 'Continue the same reply in character. Write only what happens immediately afterward. Leave the next choice to the player.' },
        ];
        const rendered = buildScenePage(pending, visible);
        if (pending.priorityDirective) rendered.push({ role: 'system', content: pending.priorityDirective });
        const body = { ...payload, stream: false };
        if (Object.hasOwn(body, 'n')) body.n = 1;
        for (const key of ['tools', 'tool_choice', 'response_format', 'json_schema', 'stream_options']) delete body[key];
        if (textMode) body.prompt = messagesToChatML(rendered);
        else body.messages = rendered;
        const response = await origFetch(url, { ...opts, body: JSON.stringify(body) });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        let extra = ctx.extractMessageFromData(await response.json(), api)?.trim() || '';
        if (extra.startsWith(reply)) extra = extra.slice(reply.length).trim();
        if (!extra || !stillSelected()) return null;
        const finished = await lore.handleResponse({ assistantText: extra, userText: '',
            state: turn.state, events: turn.events || {}, config: input.config, followUp: true });
        if (!finished?.state || finished.ok === false) return null;
        extra = (finished.cleanedText ?? finished.cleaned_text ?? extra).trim();
        return extra ? { extra, state: finished.state, persona: turn.persona_state ?? personaState } : null;
    };
}

// v2.3.12 — one short hidden question about the finished reply, to the same model and connection. The lore writes the
// question and reads the answer (replyQuestion / applyAnswer); nothing of it is shown in the chat.
// Only structured questions with a declared contract. Leave free-text lore hooks alone.
function checkedLoreAnswer(raw, schema) {
    if (schema?.type !== 'object' || !schema.required?.length) return raw;
    // Accept one complete answer. Never use a draft inside an unfinished thought,
    // a nested example, or a clipped item name as the decision.
    let text = String(raw ?? '').trim();
    text = text.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, ' ');
    if (/<think(?:ing)?>/i.test(text)) throw new Error('Unfinished thought before lore answer');
    text = text.split(/<\/think(?:ing)?>/i).at(-1);
    let value, start, quoted = false, escaped = false;
    const stack = [];
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (escaped) escaped = false;
            else if (c === '\\') escaped = true;
            else if (c === '"') quoted = false;
        } else if (c === '"' && stack.length) quoted = true;
        else if (c === '{' || c === '[') {
            if (!stack.length) start = i;
            stack.push(c === '{' ? '}' : ']');
        } else if (stack.length && (c === '}' || c === ']')) {
            if (stack.pop() !== c) throw new Error('Malformed lore answer');
            if (stack.length) continue;
            let item;
            try { item = JSON.parse(text.slice(start, i + 1)); } catch { continue; }
            if (!schema.required.every(k => Object.hasOwn(item, k))) continue;
            if (value !== undefined) throw new Error('Ambiguous lore answer');
            value = item;
        }
    }
    if (stack.length || value === undefined) throw new Error('No complete lore answer');
    function valid(x, rule) {
        if (!rule) return true;
        if (rule.enum && !rule.enum.includes(x)) return false;
        if (rule.type === 'object') return x !== null && typeof x === 'object' && !Array.isArray(x)
            && (rule.required || []).every(k => Object.hasOwn(x, k))
            && Object.entries(rule.properties || {}).every(([k, child]) => !Object.hasOwn(x, k) || valid(x[k], child));
        if (rule.type === 'array') return Array.isArray(x) && !(x.length < rule.minItems || x.length > rule.maxItems)
            && x.every(item => valid(item, rule.items));
        if (rule.type === 'string') return typeof x === 'string' && !(Array.from(x).length < rule.minLength || Array.from(x).length > rule.maxLength);
        return true;
    }
    if (!valid(value, schema)) throw new Error('Incomplete or invalid structured lore answer');
    return JSON.stringify(value);
}
function makeReplyQuestion(origFetch, url, opts, payload, ctx) {
    const api = ctx.mainApi;
    return async (question, current = () => true) => {
        const body = { ...payload, messages: question.messages, stream: false, temperature: 0, max_tokens: question.maxTokens || 300,
            json_schema: { name: 'answer', strict: true, value: question.schema } };
        if (Object.hasOwn(body, 'n')) body.n = 1;
        for (const key of ['tools', 'tool_choice', 'response_format', 'stream_options', 'max_completion_tokens', 'stop']) delete body[key];
        const signal = AbortSignal.timeout(45000);
        const send = () => origFetch(url, { ...opts, body: JSON.stringify(body), signal });
        let response = await send();
        // One same-model retry only on an explicit structured-output rejection.
        if ([400, 422].includes(response.status) && question.schema?.required?.length && response.text) {
            const error = (await response.text()).slice(0, 2000);
            if (/json[_ ]schema|response[_ ]format|structured outputs?/i.test(error)
                && /unsupported|not supported|does not support|unknown (?:field|parameter)|unrecognized/i.test(error)
                && !opts.signal?.aborted && current()) {
                delete body.json_schema;
                const instruction = 'Return only one JSON object matching this schema: ' + JSON.stringify(question.schema);
                body.messages = body.messages.map((m, i) => i === body.messages.length - 1 ? { ...m, content: m.content + '\n\n' + instruction } : m);
                response = await send();
            }
        }
        const read = async () => {
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const data = await response.json();
            if (data?.choices?.[0]?.finish_reason === 'content_filter') throw new Error('Filtered lore answer');
            if (data?.choices?.[0]?.finish_reason === 'length') throw new Error('Interrupted lore answer');
            return checkedLoreAnswer(ctx.extractMessageFromData(data, api) || '', question.schema);
        };
        try {
            return await read();
        } catch (err) {
            // The model or its server ignored the format, or thought aloud until the limit: once more in plain words, with room.
            if (!body.json_schema || /^(?:HTTP|Filtered)/.test(err.message) || !question.schema?.required?.length || opts.signal?.aborted || !current()) throw err;
            delete body.json_schema;
            const last = body.messages[body.messages.length - 1];
            if (!/matching this schema/.test(last.content)) body.messages = [...body.messages.slice(0, -1), { ...last, content: last.content + '\n\nAnswer with only one JSON object matching this schema, nothing before or after it: ' + JSON.stringify(question.schema) }];
            body.max_tokens = Math.max(1500, body.max_tokens * 4);
            response = await send();
            return read();
        }
    };
}

// v2.3.13 — hidden questions before the first reply of a new chat (lore startQuestion / applyStart). The answers are
// kept per chat and card, so a swipe or a retry of the first reply does not ask again; the result is saved with it.
const _startAnswers = new Map();
// Capture the selected messages before the first await. An old request must not arm
// the next reply, update the new chat's HUD or replace a reset persona.
function startGuard(ctx, lore, signal) {
    const revision = replyRevision, id = _currentChatId(ctx), card = ctx.characterId;
    const selected = (ctx.chat || []).map(m => [m, m?.mes, m?.swipe_id, m?.variables?.[m.swipe_id || 0]]);
    const current = () => {
        const now = SillyTavern.getContext(), chat = now.chat || [];
        return settings.enabled && activeLore === lore && !signal?.aborted && revision === replyRevision
            && id === _currentChatId(now) && card === now.characterId && chat.length === selected.length
            && selected.every(([m, text, slot, data], i) => chat[i] === m && m?.mes === text
                && m?.swipe_id === slot && m?.variables?.[slot || 0] === data);
    };
    return current;
}
// v2.3.16 — one hidden question before a reply (lore planQuestion / applyPlan): the lore settles something about the scene,
// so the reply only has to write it. A failure or a changed chat leaves the state as it was.
async function askPlan(lore, input, ask, current = () => true) {
    if (typeof lore?.planQuestion !== 'function' || typeof lore.applyPlan !== 'function') return input.state;
    const talk = (input.messages || []).filter(m => m.role !== 'system' && String(m.content || '').trim());
    if (talk.at(-1)?.role !== 'user') return input.state;   // continuing a reply decides nothing new
    const about = { state: input.state, charName: input.charNameHint, userText: talk.at(-1).content, lastReply: [...talk].reverse().find(m => m.role === 'assistant')?.content || '', answers: [] };
    try {
        const question = lore.planQuestion(about);
        if (!question) return input.state;
        about.answers.push(await ask(question));
        return current() ? lore.applyPlan(about) || input.state : input.state;
    } catch (err) {
        console.warn('[OW] Question before the reply failed:', err.message);
        return input.state;
    }
}
// v2.3.16 — the lore may want the model to write the opening of this reply on its own first (lore openingRequest / applyOpening).
// Returns that opening, or '' for an ordinary reply: no request, a failure, or a changed chat.
async function askOpening(lore, about, origFetch, url, opts, payload, ctx, current = () => true) {
    if (typeof lore?.openingRequest !== 'function' || typeof lore.applyOpening !== 'function') return '';
    try {
        const request = lore.openingRequest(about);
        if (!request) return '';
        const body = { ...payload, messages: request.messages, stream: false, max_tokens: request.maxTokens || 110 };
        if (Object.hasOwn(body, 'n')) body.n = 1;
        for (const key of ['tools', 'tool_choice', 'response_format', 'json_schema', 'stream_options', 'max_completion_tokens']) delete body[key];
        const response = await origFetch(url, { ...opts, body: JSON.stringify(body), signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000) });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const text = String(ctx.extractMessageFromData(await response.json(), ctx.mainApi) || '');
        return current() ? String(lore.applyOpening({ text, state: about.state }) || '').trim() : '';
    } catch (err) {
        console.warn('[OW] Opening of the reply failed:', err.message);
        return '';
    }
}
// The opening in front of the model's continuation, once. A model that starts over with the same words is not doubled,
// an empty answer stays empty, and thinking written into the text stays in front.
function joinOpening(opening, rest) {
    const said = String(rest || ''), think = (/^\s*<think>[\s\S]*?<\/think>\s*/i.exec(said) || [''])[0], body = said.slice(think.length), start = body.trimStart();
    if (!start) return said;
    if (start.startsWith(opening.slice(0, 40))) return think + start;
    return think + opening + (/^\s/.test(body) ? '' : ' ') + body;
}
// Enough of the answer to know whether it starts over?
function openingClear(opening, held) {
    const text = held.trimStart();
    if (/^<(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?$/i.test(text) || /^<think>/i.test(text) && !/<\/think>/i.test(text)) return false;
    const start = text.replace(/^<think>[\s\S]*?<\/think>\s*/i, ''), known = opening.slice(0, 40);
    return !!start && (start.length >= known.length || !known.startsWith(start));
}
// Puts the opening into the answer itself, so the chat shows, saves and reads one text. null = an answer in a form it does not know.
async function withOpening(response, opening, streamed) {
    if (!opening || !response?.ok) return response;
    const headers = new Headers(response.headers); headers.delete('content-length'); headers.delete('content-encoding');
    if (!streamed) {
        const data = await response.json(), choice = data?.choices?.[0];
        if (typeof choice?.message?.content !== 'string') return null;
        choice.message.content = joinOpening(opening, choice.message.content);
        return new Response(JSON.stringify(data), { status: response.status, headers });
    }
    const read = new TextDecoder(), write = new TextEncoder(), send = part => 'data: ' + JSON.stringify(part) + '\n';
    let rest = '', held = '', event = null, done = false;
    const release = () => { if (done || !event) return ''; done = true; return send({ ...event, choices: [{ ...event.choices[0], finish_reason: null, delta: { content: joinOpening(opening, held) } }] }) + '\n'; };
    const line = text => {
        if (done || !text.startsWith('data:')) return text + '\n';
        const raw = text.slice(5).trim();
        if (raw === '[DONE]') return release() + text + '\n';
        let part; try { part = JSON.parse(raw); } catch { return text + '\n'; }
        const choice = part?.choices?.[0], words = choice?.delta?.content;
        if (!choice || choice.index > 0) return text + '\n';
        if (typeof words === 'string' && words) { event ||= part; held += words; choice.delta.content = ''; }   // held back until it is clear whether the model starts over; anything else in the event goes on
        const ready = choice.finish_reason || openingClear(opening, held) ? release() : '';
        return choice.finish_reason ? ready + send(part) : send(part) + (ready ? '\n' + ready : '');
    };
    const through = new TransformStream({
        transform(chunk, out) { rest += read.decode(chunk, { stream: true }); const lines = rest.split('\n'); rest = lines.pop(); const text = lines.map(x => line(x.replace(/\r$/, ''))).join(''); if (text) out.enqueue(write.encode(text)); },
        flush(out) { const text = (rest ? line(rest) + '\n' : '') + release(); if (text) out.enqueue(write.encode(text)); },
    });
    return new Response(response.body.pipeThrough(through), { status: response.status, headers });
}
async function askChatStart(lore, input, ctx, ask, current = () => true) {
    if (typeof lore?.startQuestion !== 'function' || typeof lore.applyStart !== 'function') return input.state;
    const first = (ctx.chat || []).find(m => m && !m.is_user && !m.is_system);
    const text = t => resolveMacros(String(t || ''), ctx);
    const about = { state: input.state, charName: input.charNameHint, cardDescription: text(input.cardDescription),
        opening: [text(input.cardScenario), text(first?.mes)].filter(Boolean).join('\n').slice(0, 3500) };
    if (!lore.startQuestion({ ...about, answers: [] })) return input.state;   // not a new chat, or nothing to ask
    const key = input.chatId ? JSON.stringify([input.chatId, ctx.characterId, about.charName, about.cardDescription, about.opening]) : null;
    const cached = key && _startAnswers.get(key);
    const answers = cached?.lore === lore ? cached.answers : [];
    try {
        if (!answers.length) {
            for (let i = 0; i < 4; i++) {
                const question = lore.startQuestion({ ...about, answers });
                if (!question) break;
                answers.push(question.skip ? '' : await ask(question));
                if (!current()) return input.state;
            }
            if (!answers.length) return input.state;
            if (key) {
                if (_startAnswers.size >= 32) _startAnswers.delete(_startAnswers.keys().next().value);
                _startAnswers.set(key, { lore, answers });
            }
        }
        return lore.applyStart({ ...about, answers }) || input.state;
    } catch (err) {
        console.warn('[OW] Chat-start question failed:', err.message);
        return input.state;
    }
}

async function onMessageReceived(messageIndex, type) {
    if (!settings.enabled || !lastTurnResult) return;

    const ctx = SillyTavern.getContext();
    const chat = ctx.chat;
    if (!chat || messageIndex < 0 || messageIndex >= chat.length) return;

    const msg = chat[messageIndex];
    if (!msg || msg.is_user || msg.is_system || messageIndex !== chat.length - 1) return;

    const turn = lastTurnResult;
    const revision = replyRevision;
    if (turn._chatId !== _currentChatId(ctx) || turn._lore !== activeLore) return;
    lastTurnResult = null; // consume once, even if ST delivers this event twice
    const slot = msg.swipe_id || 0;
    const isCurrent = () => {
        const now = SillyTavern.getContext();
        return turn._lore === activeLore && turn._chatId === _currentChatId(now)
            && now.chat.length === messageIndex + 1 && now.chat[messageIndex] === msg
            && (msg.swipe_id || 0) === slot;
    };
    const assistantText = msg.mes || '';

    // Find the last user message before this assistant reply (for turn log compression)
    let userText = '';
    for (let i = messageIndex - 1; i >= 0; i--) {
        if (chat[i] && chat[i].is_user) {
            userText = chat[i].mes || '';
            break;
        }
    }

    // v2.0.5 — capture the AI response and surrounding handleResponse activity
    _pushDebugMarker('AI_RESPONSE', { chars: assistantText.length, preview: assistantText.substring(0, 300) });

    let result;

    if (activeLore && typeof activeLore.handleResponse === 'function') {
        const evts = turn.events || {};
        const _hrStart = performance.now ? performance.now() : Date.now();
        _pushDebugMarker('HANDLE_RESPONSE_START');
        try {
            result = await activeLore.handleResponse({
                assistantText,
                userText,
                state: turn.state,
                events: evts,
                config: activeLore._config || {},
            });
            if (result) result.ok = true;
            _pushDebugMarker('HANDLE_RESPONSE_DONE', {
                ms: Math.round(((performance.now ? performance.now() : Date.now()) - _hrStart) * 1000) / 1000,
                cleaned_chars: (result?.cleanedText || result?.cleaned_text || '').length || null,
            });
        } catch (ex) {
            console.error('[OW] handleResponse error:', ex);
            _pushDebugMarker('HANDLE_RESPONSE_ERROR', String(ex && ex.stack || ex));
        }
    }

    // v2.0.5 — capture handleResponse outcome before flushing state
    try {
        if (_lastAssembled) {
            _lastAssembled.handle_response = {
                ok: !!result?.ok,
                assistantText_chars: assistantText.length,
                assistantText: assistantText,
                cleanedText: result?.cleanedText || result?.cleaned_text || null,
                cleanedText_changed: !!(result && (result.cleanedText || result.cleaned_text) &&
                                       (result.cleanedText || result.cleaned_text) !== assistantText),
                full_result_keys: result ? Object.keys(result) : [],
            };
        }
    } catch (_) { /* swallow */ }

    if (!isCurrent() || msg.mes !== assistantText) return;
    const cleaned = _cleanModelText(result?.cleanedText ?? result?.cleaned_text ?? assistantText) || assistantText;
    const state = result?.ok ? result.state : turn.state;
    if (!await writeTurnState(state, turn._personaState, msg, slot, () => isCurrent() && msg.mes === assistantText, cleaned)) return;
    if (!isCurrent()) return;

    let final = { state, persona: turn._personaState, text: cleaned };
    const stillSelected = () => revision === replyRevision && settings.enabled && isCurrent()
        && msg.mes === final.text && msg.variables?.[slot]?.state === final.state
        && msg.variables?.[slot]?.personaState === final.persona;
    if (result?.followUp && settings.characterFollowUps && turn._followUp
        && cleaned.trim() && !['continue', 'append', 'appendFinal'].includes(type)) {
        try {
            if (!stillSelected()) return;
            const finish = await turn._followUp(cleaned, state, turn._personaState, () => settings.characterFollowUps && stillSelected());
            if (finish && settings.characterFollowUps && stillSelected()) {
                const text = cleaned.trimEnd() + '\n\n' + finish.extra;
                if (await writeTurnState(finish.state, finish.persona, msg, slot, stillSelected, text)) {
                    final = { state: finish.state, persona: finish.persona, text };
                }
            }
        } catch (err) {
            console.warn('[OW] Character follow-up failed:', err.message);
        }
    }

    // Last, so the follow-up's text is part of what is asked about. A failed or outdated question changes nothing.
    if (!result?.ask || !turn._question || typeof turn._lore?.replyQuestion !== 'function') return;
    try {
        const about = { ask: result.ask, userText, reply: final.text, state: final.state, answers: [] };
        // Engines before 7.31.0 ask one question and read a single answer.
        const most = typeof turn._lore.startQuestion === 'function' ? 4 : 1;
        for (let i = 0; i < most; i++) {
            const question = turn._lore.replyQuestion(about);
            if (!question) break;
            if (!stillSelected()) return;
            about.answers.push(await turn._question(question, stillSelected));
            if (!stillSelected()) return;
        }
        if (!about.answers.length) return;
        about.answer = about.answers[0];
        const next = turn._lore.applyAnswer(about);
        if (next) await writeTurnState(next, final.persona, msg, slot, stillSelected, final.text, false);
    } catch (err) {
        console.warn('[OW] Reply question failed:', err.message);
    }
}

// -- Settings UI -------------------------------------------------------------

function getSettingsHtml() {
    return `
    <div id="ow-settings">
        <label style="margin-bottom:8px; display:flex; align-items:center; gap:6px;">
            <input type="checkbox" id="ow-enabled">
            <span>Enabled</span>
        </label>

        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Lore Modules</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <select id="ow-active-select" class="text_pole" style="width:100%;margin-bottom:6px;">
                    <option value="">(none loaded)</option>
                </select>
                <div style="display:flex; gap:4px; flex-wrap:wrap;">
                    <button id="ow-import-btn" class="menu_button" title="Import a .js lore file from your device">Import (.js)</button>
                    <button id="ow-import-url-btn" class="menu_button" title="Load a lore file from a URL">From URL</button>
                    <button id="ow-reload-btn" class="menu_button">Reload</button>
                    <button id="ow-update-btn" class="menu_button" title="Check for a newer version of the active lore">Check Update</button>
                    <button id="ow-remove-btn" class="menu_button redWarning">Remove</button>
                </div>
                <div id="ow-info" class="ow-status" style="display:none;margin-top:6px;"></div>
            </div>
        </div>

        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Debug</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label style="margin-bottom:6px; display:flex; align-items:center; gap:6px;">
                    <input type="checkbox" id="ow-debug">
                    <span>Debug logging</span>
                </label>
                <div id="ow-debug-panel" style="display:none"></div>
            </div>
        </div>

        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Scene Page</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label style="margin-bottom:6px; display:flex; align-items:center; gap:6px;">
                    <input type="checkbox" id="ow-scene-page-mode">
                    <span>Enable Scene Page Mode</span>
                </label>
                <small style="display:block;margin-bottom:8px;opacity:0.7;">
                    Replace full chat history with a focused scene page each turn.
                    The model receives only the character card, current state, story
                    summary, and last few messages.
                </small>
                <label style="margin-bottom:6px; display:flex; align-items:center; gap:6px;">
                    <input type="checkbox" id="ow-character-follow-ups">
                    <span>Continue character replies when a lore event calls for it</span>
                </label>
                <label style="margin-bottom:6px; display:flex; align-items:center; gap:6px;">
                    <input type="checkbox" id="ow-auto-open-hud">
                    <span>Auto-open HUD on startup</span>
                </label>
                <small style="display:block;margin-bottom:8px;opacity:0.7;">
                    Opens the active lore module's floating panel when SillyTavern
                    loads. Turn it off to open it yourself with the Float button.
                </small>
                <label style="margin-bottom:6px; display:flex; align-items:center; gap:6px;">
                    <input type="checkbox" id="ow-skip-greeting">
                    <span>Skip card greeting in history</span>
                </label>
                <small style="display:block;margin-bottom:8px;opacity:0.7;">
                    Cuts the character's first_mes from the API payload so its scene
                    context doesn't fight your extension scene/scenario overrides.
                    Greeting stays visible in the chat UI.
                </small>
                <div id="ow-scene-page-options" style="margin-left:4px;">
                    <label style="display:flex; align-items:center; gap:6px; margin-bottom:4px;">
                        <span>Recent messages:</span>
                        <input type="number" id="ow-recent-msg-count" class="text_pole" min="1" max="10" value="3" style="width:60px;">
                    </label>
                    <label style="display:flex; align-items:center; gap:6px; margin-bottom:4px;">
                        <span>Max summary tokens:</span>
                        <input type="number" id="ow-max-summary-tokens" class="text_pole" min="100" max="800" value="400" style="width:70px;">
                    </label>
                </div>
            </div>
        </div>

        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>State</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div style="display:flex; gap:4px; flex-wrap:wrap;">
                    <button id="ow-export-state" class="menu_button">Export</button>
                    <button id="ow-import-state" class="menu_button">Import</button>
                    <button id="ow-clear-state" class="menu_button redWarning">Clear (this chat)</button>
                </div>
            </div>
        </div>

        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Scene Override</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <small style="display:block;margin-bottom:8px;opacity:0.7;">
                    Override the card's location and scenario. Leave on "Card Default" to use what the card provides.
                </small>
                <label style="display:flex; align-items:center; gap:6px; margin-bottom:6px;">
                    <span>Location:</span>
                    <select id="ow-location-override" class="text_pole" style="width:100%;">
                        <option value="">(Card Default)</option>
                        <option value="_custom">Custom...</option>
                    </select>
                </label>
                <input type="text" id="ow-location-custom" class="text_pole" placeholder="Type custom location..." style="width:100%;margin-bottom:6px;display:none;">
                <label style="display:flex; align-items:center; gap:6px; margin-bottom:6px;">
                    <span>Scene:</span>
                    <select id="ow-scene-select" class="text_pole" style="width:100%;">
                        <option value="">(Card Default)</option>
                        <option value="_random">Random</option>
                        <option value="_custom">Custom...</option>
                    </select>
                </label>
                <textarea id="ow-scenario-override" class="text_pole" rows="3" placeholder="(blank = use card scenario)" style="width:100%;resize:vertical;margin-bottom:6px;display:none;"></textarea>
            </div>
        </div>

        <div id="ow-module-settings"></div>
    </div>`;
}

function bindSettingsEvents() {
    bindCheckbox('ow-enabled', 'enabled');
    bindCheckbox('ow-debug', 'debug', (v) => {
        const p = document.getElementById('ow-debug-panel');
        if (p) p.style.display = v ? 'block' : 'none';
    });

    // Scene Page settings
    bindCheckbox('ow-scene-page-mode', 'scenePageMode', (v) => {
        const opts = document.getElementById('ow-scene-page-options');
        if (opts) opts.style.opacity = v ? '1' : '0.5';
    });
    // v2.0.4: greeting-strip toggle
    bindCheckbox('ow-auto-open-hud', 'autoOpenHud', (v) => {
        if (v) openActiveFloat();   // tick it and the panel appears straight away
    });
    bindCheckbox('ow-character-follow-ups', 'characterFollowUps');
    bindCheckbox('ow-skip-greeting', 'skipGreetingInHistory');

    const recentMsgEl = document.getElementById('ow-recent-msg-count');
    if (recentMsgEl) {
        recentMsgEl.value = settings.recentMessageCount || 3;
        recentMsgEl.addEventListener('change', () => {
            settings.recentMessageCount = Math.max(1, Math.min(10, parseInt(recentMsgEl.value, 10) || 3));
            recentMsgEl.value = settings.recentMessageCount;
            saveSettings();
        });
    }

    const maxTokensEl = document.getElementById('ow-max-summary-tokens');
    if (maxTokensEl) {
        maxTokensEl.value = settings.maxSummaryTokens || 400;
        maxTokensEl.addEventListener('change', () => {
            settings.maxSummaryTokens = Math.max(100, Math.min(800, parseInt(maxTokensEl.value, 10) || 400));
            maxTokensEl.value = settings.maxSummaryTokens;
            saveSettings();
        });
    }

    // Scene Override settings
    const locSelect = document.getElementById('ow-location-override');
    const locCustom = document.getElementById('ow-location-custom');
    const sceneSelect = document.getElementById('ow-scene-select');
    const scenarioEl = document.getElementById('ow-scenario-override');

    // Helper: get scenes for a location from the active lore
    function _getScenesForLocation(locValue) {
        if (!locValue || locValue === '_custom') return [];
        const scenes = activeLore?.data?.scenes;
        if (!scenes) return [];
        return scenes[locValue] || [];
    }

    // Helper: populate scene dropdown based on selected location
    function _populateSceneDropdown() {
        if (!sceneSelect) return;
        const locVal = locSelect?.value || '';
        const scenes = _getScenesForLocation(locVal);
        // Clear existing options
        sceneSelect.innerHTML = '';
        // Always have Card Default
        const defOpt = document.createElement('option');
        defOpt.value = ''; defOpt.textContent = '(Card Default)';
        sceneSelect.appendChild(defOpt);
        if (scenes.length > 0) {
            const randOpt = document.createElement('option');
            randOpt.value = '_random'; randOpt.textContent = 'Random';
            sceneSelect.appendChild(randOpt);
            scenes.forEach((s, i) => {
                const opt = document.createElement('option');
                opt.value = String(i);
                opt.textContent = s.name;
                sceneSelect.appendChild(opt);
            });
        }
        const custOpt = document.createElement('option');
        custOpt.value = '_custom'; custOpt.textContent = 'Custom...';
        sceneSelect.appendChild(custOpt);
        // Restore saved selection
        if (settings.sceneSelection && locVal === settings.sceneLocationKey) {
            sceneSelect.value = settings.sceneSelection;
        } else {
            sceneSelect.value = '';
        }
        _applySceneSelection();
    }

    // v2.0.3: fetch the card's default scenario (from charData.scenario field,
    // falling back to parsing the "Scenario:" block in description). Used to
    // pre-fill the Custom textarea so the user can make small edits rather
    // than typing from scratch.
    function _getCardDefaultScenario() {
        try {
            const ctx = SillyTavern.getContext();
            const charData = ctx?.characters?.[ctx?.characterId];
            if (!charData) return '';
            if (charData.scenario && String(charData.scenario).trim()) {
                return String(charData.scenario).trim();
            }
            const desc = charData.description || '';
            if (!desc) return '';
            const blocks = String(desc).split(/\n\s*\n/);
            for (const block of blocks) {
                const firstLine = block.split('\n')[0].trim();
                if (/^Scenario\s*:/i.test(firstLine)) {
                    return block.replace(/^Scenario\s*:\s*\n?/i, '').trim();
                }
            }
        } catch (e) {
            console.warn('[OW] _getCardDefaultScenario failed:', e.message);
        }
        return '';
    }

    // Helper: apply current scene selection to scenarioOverride
    function _applySceneSelection() {
        if (!sceneSelect || !scenarioEl) return;
        const val = sceneSelect.value;
        const locVal = locSelect?.value || '';
        const scenes = _getScenesForLocation(locVal);

        if (val === '') {
            // Card Default
            scenarioEl.style.display = 'none';
            scenarioEl.value = '';
            settings.scenarioOverride = '';
        } else if (val === '_custom') {
            // Custom — show textarea for manual entry.
            // v2.0.3: if the textarea is empty, pre-fill with the card's
            // default scenario so the user can edit rather than type from
            // scratch. Their edits save to settings.scenarioOverride.
            scenarioEl.style.display = 'block';
            if (!scenarioEl.value || !scenarioEl.value.trim()) {
                const cardDefault = _getCardDefaultScenario();
                if (cardDefault) {
                    scenarioEl.value = cardDefault;
                    settings.scenarioOverride = cardDefault;
                }
            }
        } else if (val === '_random') {
            // Random — pick one at random
            if (scenes.length > 0) {
                const pick = scenes[Math.floor(Math.random() * scenes.length)];
                scenarioEl.style.display = 'block';
                scenarioEl.value = pick.text;
                settings.scenarioOverride = pick.text;
            }
        } else {
            // Named scene by index
            const idx = parseInt(val, 10);
            if (scenes[idx]) {
                scenarioEl.style.display = 'block';
                scenarioEl.value = scenes[idx].text;
                settings.scenarioOverride = scenes[idx].text;
            }
        }
        settings.sceneSelection = val;
        settings.sceneLocationKey = locVal;
        saveSettings();
    }

    if (locSelect) {
        locSelect.value = settings.locationOverride || '';
        if (locSelect.value === '_custom' && locCustom) locCustom.style.display = 'block';
        locSelect.addEventListener('change', () => {
            if (locSelect.value === '_custom') {
                if (locCustom) locCustom.style.display = 'block';
                settings.locationOverride = locCustom?.value || '';
            } else {
                if (locCustom) locCustom.style.display = 'none';
                settings.locationOverride = locSelect.value;
            }
            _populateSceneDropdown();
            saveSettings();
        });
    }
    if (locCustom) {
        locCustom.value = (settings.locationOverride && locSelect?.value === '_custom') ? settings.locationOverride : '';
        locCustom.addEventListener('input', () => {
            settings.locationOverride = locCustom.value;
            saveSettings();
        });
    }
    if (sceneSelect) {
        sceneSelect.addEventListener('change', () => {
            _applySceneSelection();
        });
    }
    if (scenarioEl) {
        scenarioEl.value = settings.scenarioOverride || '';
        if (settings.sceneSelection === '_custom') scenarioEl.style.display = 'block';
        scenarioEl.addEventListener('input', () => {
            settings.scenarioOverride = scenarioEl.value;
            saveSettings();
        });
    }
    // Initial population of location + scene dropdowns from lore data
    _populateLocationDropdown();
    _populateSceneDropdown();

    const selectEl = document.getElementById('ow-active-select');
    if (selectEl) {
        selectEl.addEventListener('change', async () => {
            const key = selectEl.value;
            if (!key) {
                activeLore = null;
                settings.active_lore = null;
                saveSettings();
                clearModuleSettings();
                return;
            }
            try {
                await activateStoredLore(key);
                showLoreInfo(`Activated: ${activeLore.name || key}`, 'ok');
                renderModuleSettings();
            } catch (ex) {
                showLoreInfo(`Failed to load: ${ex.message}`, 'err');
            }
        });
        refreshLoreSelector();
    }

    document.getElementById('ow-import-btn')?.addEventListener('click', handleImportLore);

    document.getElementById('ow-import-url-btn')?.addEventListener('click', async () => {
        const url = prompt('Enter the URL of your lore .js file:');
        if (!url || !url.trim()) return;
        showLoreInfo('Loading from URL...', '');
        try {
            const lore = await loadLoreFromUrl(url.trim());
            await refreshLoreSelector();
            showLoreInfo(`Loaded & synced: ${lore.name || 'lore'} v${lore.version || '?'}`, 'ok');
            renderModuleSettings();
        } catch (ex) {
            showLoreInfo(`Failed: ${ex.message}`, 'err');
        }
    });

    document.getElementById('ow-reload-btn')?.addEventListener('click', async () => {
        const key = settings.active_lore;
        if (!key) { showLoreInfo('No active lore to reload.', 'err'); return; }
        showLoreInfo('Reloading...', '');

        const entry = settings.server_lores?.[key];
        const serverPath = typeof entry === 'string' ? entry : entry?.path;
        if (serverPath) {
            try {
                // Reload from local ST server — skip re-upload, file is already there
                const resp = await fetch(serverPath);
                if (!resp.ok) throw new Error(`${resp.status}`);
                const source = await resp.text();
                const lore = await loadLoreFromSource(source, key);
                activeLore = lore;
                // Preserve existing entry metadata
                if (typeof entry === 'object') {
                    entry.version = lore.version || '?';
                    entry.name = lore.name || key;
                }
                saveSettings();
                await refreshLoreSelector();
                showLoreInfo(`Reloaded: ${lore.name || key} v${lore.version || '?'}`, 'ok');
                renderModuleSettings();
                return;
            } catch (ex) {
                console.warn('[OW] Server reload failed:', ex.message);
            }
        }

        showLoreInfo('Reload failed: no server path found.', 'err');
    });

    document.getElementById('ow-remove-btn')?.addEventListener('click', handleRemoveLore);
    document.getElementById('ow-update-btn')?.addEventListener('click', () => checkForLoreUpdate(false));
    document.getElementById('ow-export-state')?.addEventListener('click', exportState);
    document.getElementById('ow-import-state')?.addEventListener('click', importState);
    document.getElementById('ow-clear-state')?.addEventListener('click', clearState);
}

function bindCheckbox(id, key, onChange) {
    const el = document.getElementById(id);
    if (!el) return;
    el.checked = settings[key];
    el.addEventListener('change', () => {
        settings[key] = el.checked;
        saveSettings();
        if (onChange) onChange(el.checked);
    });
}

function showLoreInfo(msg, type) {
    const el = document.getElementById('ow-info');
    if (!el) return;
    el.style.display = 'block';
    el.textContent = msg;
    el.className = `ow-status ${type || ''}`;
}

async function refreshLoreSelector() {
    const el = document.getElementById('ow-active-select');
    if (!el) return;
    el.innerHTML = '<option value="">(none)</option>';
    for (const [key, entry] of Object.entries(settings.server_lores || {})) {
        const name = typeof entry === 'string' ? key : (entry?.name || key);
        const version = typeof entry === 'string' ? '?' : (entry?.version || '?');
        const opt = document.createElement('option');
        opt.value = key;
        opt.textContent = `${name} v${version}`;
        if (key === settings.active_lore) opt.selected = true;
        el.appendChild(opt);
    }
}

async function handleImportLore() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.js';
    input.onchange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        showLoreInfo(`Importing ${file.name}...`, '');
        try {
            const source = await file.text();
            const lore = await importAndActivateLore(source, file.name);
            await refreshLoreSelector();
            showLoreInfo(`Imported & synced: ${lore.name || file.name} v${lore.version || '?'}`, 'ok');
            renderModuleSettings();
        } catch (ex) {
            console.error('[OW] Import failed:', ex);
            showLoreInfo(`Import failed: ${ex.message}`, 'err');
        }
    };
    input.click();
}

async function handleRemoveLore() {
    const el = document.getElementById('ow-active-select');
    const key = el?.value;
    if (!key) return;
    if (!confirm(`Remove lore module "${key}"?`)) return;
    if (settings.server_lores?.[key]) {
        delete settings.server_lores[key];
    }
    if (settings.active_lore === key) {
        activeLore = null;
        settings.active_lore = null;
        clearModuleSettings();
    }
    saveSettings();
    await refreshLoreSelector();
    showLoreInfo('Removed.', 'ok');
}

// Populate location dropdown from lore data categories (called after lore load/change)
function _populateLocationDropdown() {
    const locSelect = document.getElementById('ow-location-override');
    if (!locSelect) return;
    const saved = locSelect.value || settings.locationOverride || '';
    locSelect.innerHTML = '';
    const defOpt = document.createElement('option');
    defOpt.value = ''; defOpt.textContent = '(Card Default)';
    locSelect.appendChild(defOpt);

    const categories = activeLore?.data?.scenes?._categories;
    if (categories && Array.isArray(categories)) {
        for (const cat of categories) {
            const group = document.createElement('optgroup');
            group.label = cat.name;
            for (const loc of (cat.locations || [])) {
                const opt = document.createElement('option');
                opt.value = loc.key;
                opt.textContent = loc.label;
                group.appendChild(opt);
            }
            locSelect.appendChild(group);
        }
    }

    const custOpt = document.createElement('option');
    custOpt.value = '_custom'; custOpt.textContent = 'Custom...';
    locSelect.appendChild(custOpt);

    // Restore saved selection
    locSelect.value = saved;
    if (!locSelect.value && saved && saved !== '_custom') locSelect.value = '';
}

function renderModuleSettings() {
    const container = document.getElementById('ow-module-settings');
    if (!container) return;
    if (!activeLore || typeof activeLore.getSettingsHtml !== 'function') {
        container.innerHTML = '';
        return;
    }
    container.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>${activeLore.name || 'Lore'} Settings</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                ${activeLore.getSettingsHtml(activeLore._config || {})}
            </div>
        </div>`;
    if (typeof activeLore.onSettingsRendered === 'function') {
        const _before = _floatSnapshot();
        activeLore.onSettingsRendered(activeLore._config || {}, {
            clearPersonaState: clearPersonaState,
        });
        _rememberFloat(activeLore.name, _before);   // note which float this module made
    }
    // Refresh location dropdown from new lore data
    _populateLocationDropdown();
}

// ── Active lore's floating HUD ────────────────────────────────────────────────
// Each lore module builds its own floating HUD and publishes a toggle on window
// when it creates it (X-Change: _xcwFloatToggle + #xcw-float, simple-lore:
// _simpleLoreFloatToggle + #sl-float). The names are the module's choice, so core
// cannot hardcode one -- it used to hardcode X-Change's, which meant the X-Change
// panel was force-opened even when another module was active, and users who had
// never loaded X-Change got no panel at all.
// A module may expose toggleFloat() on its export; otherwise we detect the float
// it created by diffing window + the DOM across its onSettingsRendered() call.
const FLOAT_GLOBAL_RE = /^_.*FloatToggle$/;
const _loreFloats = {};   // lore name -> { toggleKey, elId }

function _floatSnapshot() {
    return {
        globals: new Set(Object.keys(window).filter(k => FLOAT_GLOBAL_RE.test(k))),
        elIds: new Set(Array.from(document.querySelectorAll('[id*="float" i]')).map(e => e.id)),
    };
}

function _rememberFloat(loreName, before) {
    if (!loreName) return;
    const rec = _loreFloats[loreName] || {};
    const newGlobal = Object.keys(window)
        .filter(k => FLOAT_GLOBAL_RE.test(k) && !before.globals.has(k)).pop();
    if (newGlobal) rec.toggleKey = newGlobal;
    const newEl = Array.from(document.querySelectorAll('[id*="float" i]'))
        .map(e => e.id).filter(id => id && !before.elIds.has(id) && !/-body$|-close$/.test(id)).pop();
    if (newEl) rec.elId = newEl;
    if (rec.toggleKey || rec.elId) _loreFloats[loreName] = rec;
}

// Open the ACTIVE module's float, and hide any other module's that is still up.
function openActiveFloat() {
    if (!activeLore) return;
    const name = activeLore.name;
    for (const [other, rec] of Object.entries(_loreFloats)) {
        if (other === name || !rec.elId) continue;
        const el = document.getElementById(rec.elId);
        if (el) el.style.display = 'none';
    }
    if (typeof activeLore.toggleFloat === 'function') {
        try { activeLore.toggleFloat(true); return; } catch (_) { /* fall through */ }
    }
    const rec = _loreFloats[name];
    if (!rec) return;
    const el = rec.elId ? document.getElementById(rec.elId) : null;
    if (el && el.style.display !== 'none') return;         // already open
    const toggle = rec.toggleKey && window[rec.toggleKey];
    if (typeof toggle === 'function') toggle();
    else if (el) el.style.display = 'block';
}

function clearModuleSettings() {
    const container = document.getElementById('ow-module-settings');
    if (container) container.innerHTML = '';
}

// -- State management --------------------------------------------------------

async function exportState() {
    const state = readMsgState();
    const persona = readPersonaState();
    const blob = new Blob(
        [JSON.stringify({ state, persona, exportedAt: Date.now() }, null, 2)],
        { type: 'application/json' }
    );
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `lore-state-${Date.now()}.json`;
    a.click();
}

async function importState() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            const data = JSON.parse(await file.text());
            if (data.state) await writeMsgState(data.state);
            if (data.persona) await writePersonaState(data.persona);
            alert('State imported.');
        } catch (ex) {
            alert('Import failed: ' + ex.message);
        }
    };
    input.click();
}

async function clearState() {
    if (!confirm('Clear all lore state for this chat?')) return;
    await writeMsgState({});
    alert('State cleared.');
}

async function clearPersonaState() {
    if (!confirm('Clear persona state for this chat?')) return;
    await writePersonaState({});
    alert('Persona state cleared.');
}

// -- Debug panel -------------------------------------------------------------

function updateDebugPanel(turn, state) {
    const panel = document.getElementById('ow-debug-panel');
    if (!panel || !settings.debug) return;
    panel.style.display = 'block';
    _renderDebugContent(panel, state, turn.events || {});
}

async function refreshDebugPanel() {
    const panel = document.getElementById('ow-debug-panel');
    if (!panel) return;
    panel.style.display = 'block';
    const state = readMsgState() || {};
    _renderDebugContent(panel, state, {});
}

let _slLastChosenName = null;   // sticky post-rename name for the debug panel (per chat)
async function _renderDebugContent(panel, state, events) {
    // Sticky chosen-name: the panel can transiently render a state that predates a rename (a
    // pre-rename message, or an in-flight turn), which flashes the OLD card name for a frame.
    // Once we've seen a _chosen_name for this chat, keep applying it so the panel name is stable.
    // Reset on CHAT_CHANGED so it never bleeds into a different chat.
    if (state && state._chosen_name) {
        _slLastChosenName = state._chosen_name;
    } else if (_slLastChosenName && state && state._card_name && !state._chosen_name) {
        state = Object.assign({}, state, { _chosen_name: _slLastChosenName });
    }
    let info = '';
    let debugSections = null;
    if (activeLore && typeof activeLore.getDebugInfo === 'function') {
        let ps = {};
        try {
            ps = readPersonaState() || {};
        } catch (e) { /* ignore */ }
        const raw = activeLore.getDebugInfo(state, events, activeLore._config || {}, ps);
        // v2.1.3 — a lore module may return { sections: [{title, text}] }.
        // This used to JSON.stringify that, so the panel showed raw JSON with escaped
        // newlines — unreadable, especially on a phone or tablet. Keep the flat text for
        // the Copy button, and render the sections as collapsible blocks below.
        if (raw && Array.isArray(raw.sections)) {
            debugSections = raw.sections.filter(x => x && (x.title || x.text));
            info = debugSections.map(x => `== ${x.title || 'SECTION'} ==\n${x.text || ''}`).join('\n\n');
        } else if (typeof raw === 'string') {
            info = raw;
        } else {
            info = JSON.stringify(raw, null, 2);
        }
    } else {
        info = [
            `Turn: ${state?.turn || '?'}`,
            `Events: ${Object.keys(events).join(', ') || 'none'}`,
        ].join('\n');
    }

    // v2.1.3 — sectioned, collapsible, and readable on a narrow screen.
    // white-space:pre + overflow-x:auto per section so the engine's box-drawn tables
    // scroll sideways instead of wrapping into confetti on a tablet.
    const PRE = 'font-family:monospace;font-size:12px;line-height:1.45;'
        + 'background:var(--SmartThemeBlurTintColor,#1a1a2e);color:var(--SmartThemeBodyColor,#ccc);'
        + 'padding:8px 10px;border-radius:4px;white-space:pre;overflow-x:auto;margin:0;';
    let body;
    if (debugSections && debugSections.length) {
        body = debugSections.map((sec, i) => {
            const title = escapeHtml(sec.title || 'SECTION');
            const text = String(sec.text || '');
            const lines = text ? text.split('\n').length : 0;
            return `<details data-dbg-section="${escapeHtml(sec.title || ('s' + i))}" style="margin:3px 0;">
                <summary style="cursor:pointer;padding:5px 8px;border-radius:4px;font-size:12px;
                    background:var(--SmartThemeQuoteColor,#2a2a4a);color:var(--SmartThemeBodyColor,#ddd);
                    user-select:none;">${title} <span style="opacity:.55;">(${lines})</span></summary>
                <pre style="${PRE}">${escapeHtml(text)}</pre>
            </details>`;
        }).join('');
        body = `<div style="max-height:60vh;overflow-y:auto;margin:4px 0;">${body}</div>`;
    } else {
        body = `<pre style="${PRE}max-height:60vh;overflow-y:auto;margin:4px 0;">${escapeHtml(info)}</pre>`;
    }
    panel.innerHTML = `${body}
    <div style="display:flex; gap:4px; margin-top:4px; flex-wrap:wrap;">
        <button class="menu_button" id="ow-debug-refresh">Refresh</button>
        <button class="menu_button" id="ow-debug-copy">Copy</button>
        <button class="menu_button" id="ow-debug-dump-state">Dump JSON</button>
        <button class="menu_button" id="ow-debug-dump-header">Dump Header</button>
    </div>`;

    // v2.1.3 — remember which debug sections are open, same pattern as the HUD.
    try {
        const KEY = 'sl-debug-open';
        const stored = JSON.parse(localStorage.getItem(KEY) || '{}');
        panel.querySelectorAll('details[data-dbg-section]').forEach(d => {
            const k = d.dataset.dbgSection;
            if (k in stored) d.open = stored[k];
            d.addEventListener('toggle', () => {
                try {
                    const cur = JSON.parse(localStorage.getItem(KEY) || '{}');
                    cur[k] = d.open;
                    localStorage.setItem(KEY, JSON.stringify(cur));
                } catch (e) { /* ignore */ }
            });
        });
    } catch (e) { /* non-critical */ }

    document.getElementById('ow-debug-refresh')?.addEventListener('click', refreshDebugPanel);

    document.getElementById('ow-debug-copy')?.addEventListener('click', () => {
        const done = () => {
            const btn = document.getElementById('ow-debug-copy');
            if (btn) { btn.textContent = 'Copied!'; setTimeout(() => btn.textContent = 'Copy', 1500); }
        };
        const fail = () => {
            const btn = document.getElementById('ow-debug-copy');
            if (btn) { btn.textContent = 'Failed'; setTimeout(() => btn.textContent = 'Copy', 1500); }
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(info).then(done).catch(() => {
                _fallbackCopy(info) ? done() : fail();
            });
        } else {
            _fallbackCopy(info) ? done() : fail();
        }
    });

    document.getElementById('ow-debug-dump-state')?.addEventListener('click', async () => {
        const fullState = readMsgState() || state;
        const dump = JSON.stringify(fullState, null, 2);
        const blob = new Blob([dump], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = `ow-state-${Date.now()}.json`; a.click();
        URL.revokeObjectURL(url);
    });

    document.getElementById('ow-debug-dump-header')?.addEventListener('click', () => {
        const header = lastTurnResult?.header || lastTurnResult?.brief || '(no header from last turn)';
        const blob = new Blob([header], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = `ow-header-${Date.now()}.txt`; a.click();
        URL.revokeObjectURL(url);
    });
}

function escapeHtml(s) {
    return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function _fallbackCopy(text) {
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '-9999px';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
    } catch (e) {
        return false;
    }
}

// -- Settings persistence ----------------------------------------------------

function loadSettings() {
    const ctx = SillyTavern.getContext();
    if (!ctx.extensionSettings[MODULE_NAME]) {
        ctx.extensionSettings[MODULE_NAME] = structuredClone(DEFAULTS);
    }
    settings = ctx.extensionSettings[MODULE_NAME];
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (!(k in settings)) settings[k] = v;
    }
}

function saveSettings() {
    const ctx = SillyTavern.getContext();
    ctx.extensionSettings[MODULE_NAME] = settings;
    ctx.saveSettingsDebounced();
}

// -- Init --------------------------------------------------------------------

(async function init() {
    loadSettings();

    if (settings.server_lores && Object.keys(settings.server_lores).length > 0) {
        for (const [key, entry] of Object.entries(settings.server_lores)) {
            const serverPath = typeof entry === 'string' ? entry : entry?.path;
            if (!serverPath) continue;
            try {
                await syncLoreFromServer(key, serverPath);
            } catch (ex) {
                console.warn(`[OW] Failed to sync lore "${key}" from server:`, ex.message);
            }
        }
    }

    if (settings.active_lore) {
        try {
            await activateStoredLore(settings.active_lore);
            // Silently check for a newer version if this lore has a sourceUrl
            const activeEntry = settings.server_lores?.[settings.active_lore];
            if (typeof activeEntry === 'object' && activeEntry?.sourceUrl) {
                checkForLoreUpdate(true).catch(() => {});
            }
        } catch (ex) {
            console.warn('[OW] Could not activate lore:', ex);
        }
    }

    const ctx = SillyTavern.getContext();

    const container = document.getElementById('extensions_settings2');
    if (container) {
        const wrapper = document.createElement('div');
        wrapper.classList.add('extension_container');
        wrapper.innerHTML = `
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>StatefulLore</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    ${getSettingsHtml()}
                </div>
            </div>
        `;
        container.appendChild(wrapper);
        bindSettingsEvents();
        renderModuleSettings();

        // Seed the HUD with existing state so it doesn't show "Waiting..."
        try {
            const seedState = readMsgState();
            if (seedState && activeLore && typeof activeLore.updateHud === 'function') {
                activeLore.updateHud(seedState, activeLore._config);
            }
        } catch (_) { /* non-critical */ }

        // Open the ACTIVE module's floating status window on boot, if the user
        // wants that. Small delay so onSettingsRendered has created the float.
        if (settings.autoOpenHud) setTimeout(openActiveFloat, 500);
    }

    const { eventSource, event_types } = ctx;
    if (eventSource && event_types) {
        eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
        // Streaming can unlock the UI before MESSAGE_RECEIVED has finished.
        for (const name of ['GENERATION_STARTED', 'GENERATION_STOPPED', 'MESSAGE_SWIPED',
            'MESSAGE_EDITED', 'MESSAGE_DELETED', 'CHAT_CHANGED']) {
            if (event_types[name]) eventSource.on(event_types[name], () => { replyRevision++; });
        }

        // Reload saved state + refresh HUD when user switches to a different chat
        if (event_types.CHAT_CHANGED) {
            eventSource.on(event_types.CHAT_CHANGED, async () => {
                try {
                    lastTurnResult = null;
                    _slLastChosenName = null;   // clear sticky rename-name when switching chats
                    const newState = readMsgState();
                    if (activeLore && typeof activeLore.updateHud === 'function') {
                        activeLore.updateHud(newState || null, activeLore._config);
                    }
                    // Also refresh the debug panel if open
                    if (settings.debug) refreshDebugPanel();
                    console.log('[OW] Chat changed — reloaded state from message variables');
                } catch (e) {
                    console.warn('[OW] Failed to reload state on chat change:', e);
                }
            });
        }
    }

    if (!window._owFetchInstalled) {
        const _origFetch = window.fetch;
        window.fetch = async function (...args) {
            const [url, opts] = args;
            let requestOpening = '', requestStreamed = false, tidy = x => x;
            const urlStr = typeof url === 'string' ? url : url?.url || '';

            // Only intercept generation POSTs when lore is active
            if (settings.enabled && activeLore &&
                opts?.method === 'POST' &&
                opts?.body && typeof opts.body === 'string' &&
                opts.body.length > 500 &&
                !urlStr.includes('/settings/')) {
                try {
                    const payload = JSON.parse(opts.body);

                    if (payload.messages && Array.isArray(payload.messages)) {
                        // ── Chat completion: full pipeline ───────────────────
                        const ctx = SillyTavern.getContext();

                        // v2.0.5 — start a fresh log buffer for this turn
                        _resetDebugBuffer();
                        _lastAssembled = null;
                        _pushDebugMarker('TURN_START', { mode: 'chat-completion' });

                        // v2.3.0 — model profile (see MODEL_PROFILES)
                        const _profile = (settings.modelProfilesEnabled === false) ? LARGE_PROFILE
                            : pickProfile(payload.model || payload.custom_model || '');
                        const requestProfile = Object.assign({}, _profile.lore || {});
                        try { globalThis.XCW_PROFILE = requestProfile; } catch (_) { /* non-critical */ }
                        for (const [k, v] of Object.entries(_profile.sampler || {})) payload[k] = v;
                        _pushDebugMarker('MODEL_PROFILE', { model: payload.model || payload.custom_model || '', profile: _profile.label, txMode: _profile.txMode });

                        let state = readMsgState() || {};
                        let personaState = readPersonaState() || {};

                        // v2.0.5 — capture the user message that prompted this turn
                        try {
                            const lastUser = (ctx.chat || []).slice().reverse().find(m => m && m.is_user);
                            if (lastUser && lastUser.mes) {
                                _pushDebugMarker('USER_MSG', lastUser.mes);
                            }
                        } catch (_) { /* swallow */ }

                        // Build systemText from the card description directly — this is
                        // the authoritative source for Stats:, Name:, Sex:, etc.
                        // ST's system_prompt field is separate and typically does not
                        // contain the card description, so we always pull from ctx.
                        // The payload system message (system_prompt) is appended after
                        // so processTurn still has access to any extra directives.
                        let systemText = '';
                        const _cardData = ctx.characters?.[ctx.characterId];
                        if (_cardData) {
                            const parts = [];
                            if (_cardData.description) parts.push(_cardData.description);
                            if (_cardData.personality) parts.push(_cardData.personality);
                            if (_cardData.scenario)    parts.push('Scenario: ' + _cardData.scenario);
                            systemText = parts.join('\n');
                        }
                        // Append the payload system message if it adds anything not already there.
                        // v2.0.0: systemText is used by the engine for stat/card extraction only.
                        // The model-facing system message comes exclusively from pending.systemPrompt
                        // (engine-owned). ST's sysMsg content does NOT reach the model from here.
                        const sysMsg = payload.messages.find(m => m.role === 'system');
                        if (sysMsg && sysMsg.content && !systemText.includes(sysMsg.content.substring(0, 80))) {
                            systemText = systemText ? systemText + '\n' + sysMsg.content : sysMsg.content;
                        }

                        const messages = payload.messages.map(m => ({
                            role: m.role,
                            content: m.content || '',
                        }));

                        const charData = ctx.characters?.[ctx.characterId];

                        // ── Run lore engine ──────────────────────────────────
                        // v2.0.2: persona description fallback. ctx.persona is empty
                        // in some ST setups where persona content is delivered via the
                        // system message instead. Fall back to sysMsg.content when
                        // ctx.persona is empty. Trade-off: if a user's system prompt
                        // holds non-persona content (jailbreak / format prefs), that
                        // content will bleed into the engine's <user> block. Acceptable
                        // for this extension's primary audience.
                        const _ctxPersona = ctx.persona && String(ctx.persona).trim();
                        const _sysMsgFallback = (!_ctxPersona && sysMsg && sysMsg.content && sysMsg.content.trim()) || '';
                        const _personaDesc = _ctxPersona || _sysMsgFallback;
                        let turnResult, turnInput;
                        const _ptStart = performance.now ? performance.now() : Date.now();
                        _pushDebugMarker('PROCESS_TURN_START');
                        try {
                            turnInput = {
                                systemText,
                                messages,
                                state,
                                personaState,
                                chatId: _currentChatId(),
                                config: activeLore._config || {},
                                charNameHint: charData?.name || null,
                                personaName: ctx.name1 || null,
                                personaDescription: _personaDesc,
                                cardPersonality: charData?.personality || '',
                                cardDescription: charData?.description || '',
                                cardScenario: charData?.scenario || '',
                                cardTags: charData?.tags || [],
                                // v2.2.0 -- raw card fields passed straight through so the
                                // lore can read its own namespace instead of the extension
                                // reaching into card.data.extensions.xcw itself.
                                cardExtensions: (charData?.data?.extensions) || charData?.extensions || {},
                                cardExampleDialogue: (charData?.data?.mes_example) || charData?.mes_example || '',
                                locationOverride: settings.locationOverride || '',
                                scenarioOverride: settings.scenarioOverride || '',
                            };
                            let current = null;
                            const valid = () => globalThis.XCW_PROFILE === requestProfile && (!current || current());
                            const cancel = () => Promise.reject(Object.assign(new Error('Chat changed during outfit initialization'), { name: 'AbortError' }));
                            const sendQuestion = makeReplyQuestion(_origFetch, url, opts, payload, ctx);
                            turnInput.state = state = await askChatStart(activeLore, turnInput, ctx, question => {
                                current ||= startGuard(ctx, activeLore, opts.signal);
                                return sendQuestion(question, valid);
                            }, valid);
                            if (!valid()) return cancel();
                            turnInput.state = state = await askPlan(activeLore, turnInput, question => {
                                current ||= startGuard(ctx, activeLore, opts.signal);
                                return sendQuestion(question, valid);
                            }, valid);
                            if (!valid()) return cancel();
                            turnResult = await activeLore.processTurn(turnInput);
                            if (!valid()) return cancel();
                        } catch (ex) {
                            console.error('[OW] processTurn error:', ex);
                            _pushDebugMarker('PROCESS_TURN_ERROR', String(ex && ex.stack || ex));
                            return _origFetch.apply(this, args);
                        }

                        const _ptMs = Math.round(((performance.now ? performance.now() : Date.now()) - _ptStart) * 1000) / 1000;
                        if (!turnResult) {
                            _pushDebugMarker('PROCESS_TURN_PASSTHROUGH', { ms: _ptMs });
                            if (settings.debug) console.log('[OW] processTurn returned null — passthrough');
                            return _origFetch.apply(this, args);
                        }
                        _pushDebugMarker('PROCESS_TURN_DONE', {
                            ms: _ptMs,
                            brief_chars: (turnResult.brief || '').length,
                            header_chars: (turnResult.header || '').length,
                            system_prompt_chars: (turnResult.systemPrompt || '').length,
                            inject_count: (turnResult.inject || []).length,
                            events: turnResult.events ? Object.keys(turnResult.events) : [],
                        });

                        state = turnResult.state || state;
                        personaState = turnResult.persona_state || personaState;

                        lastTurnResult = { ...turnResult, _mode: 'fetch-chat', _personaState: personaState, _chatId: turnInput.chatId, _lore: activeLore };

                        // v2.0.12 — expose post-processTurn state on window so the engine's
                        // HUD live-state read can find it even before writeTurnState has
                        // persisted it to chat variables. Without this, turn 1 shows
                        // "Waiting for first turn..." until the AI response is saved.
                        try {
                            if (typeof window !== 'undefined') window._owLastTurnState = state;
                        } catch (_) { /* non-critical */ }

                        if (typeof activeLore.updateHud === 'function') {
                            activeLore.updateHud(state, activeLore._config);
                        }

                        // ── Build scene page: this replaces payload.messages ─
                        // The extension has 100% control from here. ST's assembled
                        // history is discarded and rebuilt from scratch.
                        const pending = {
                            header:             resolveMacros(turnResult.header || null, ctx),
                            brief:              resolveMacros(turnResult.brief || null, ctx),
                            systemPrompt:       resolveMacros(turnResult.systemPrompt || null, ctx),
                            inject:             turnResult.inject || [],
                            scrubbed_messages:  turnResult.scrubbed_messages || null,
                            storySummary:       resolveMacros(turnResult.storySummary || null, ctx),
                            condensedSummary:   turnResult.condensedSummary || '',
                            scrubbedRecentMessages: turnResult.scrubbedRecentMessages || null,
                            recentMessageCount: turnResult.recentMessageCount || null,
                            priorityInjection:  turnResult.priorityInjection || false,
                            // v2.0.7 — lore-owned priority message text. Extension stays generic;
                            // whatever the lore puts here is what gets appended at message[-1] on
                            // priority turns. Lore-agnostic plumbing.
                            priorityDirective:  resolveMacros(turnResult.priorityDirective || null, ctx),
                            personaBlock:       resolveMacros(turnResult.personaBlock || null, ctx),
                            // v2.2.0 -- generic find/replace pairs from the lore. Replaces
                            // anatomyOverride / stripWords / postTxExamples, which were
                            // X-Change concepts and were read straight off the lore's own
                            // state object by the framework.
                            messageReplacements: turnResult.messageReplacements || null,
                        };

                        // Also resolve macros in inject entries
                        for (const inj of pending.inject) {
                            if (inj && inj.text) inj.text = resolveMacros(inj.text, ctx);
                        }

                        const isPriorityTurn = pending.priorityInjection || pending.recentMessageCount === 1;

                        // Apply the lore's replacements BEFORE the branch so whichever path
                        // runs inherits the corrected text — scene-page mode copies the system
                        // message through, and fallback mode passes native history straight
                        // out. Runs on the source array, so it catches text whether ST folded
                        // it into the system prompt or sent it as its own message.
                        applyMessageReplacements(payload.messages, pending.messageReplacements);

                        if (settings.scenePageMode) {
                            // ── Scene Page mode: full rebuild ────────────────
                            payload.messages = buildScenePage(pending, payload.messages);

                            // v2.0.7 — Priority turns: append the lore-supplied priorityDirective
                            // verbatim at message[-1] so it's the last thing the model sees.
                            // Extension stays lore-agnostic — the lore module owns ALL the prose;
                            // whatever it sets in turnResult.priorityDirective is what gets appended.
                            // No directive supplied -> no append (lore's call).
                            if (isPriorityTurn && pending.priorityDirective) {
                                payload.messages.push({
                                    role: 'system',
                                    content: pending.priorityDirective,
                                });
                            }
                        } else {
                            // ── Fallback: ST native history + header injected ─
                            // Full chat history passes through untouched. Header,
                            // brief, and priority directive are still injected.

                            // Use the lore's scrubbed messages in fallback mode too
                            if (pending.scrubbed_messages && pending.scrubbed_messages.length) {
                                payload.messages = pending.scrubbed_messages;
                            }
                            if (pending.header && !isPriorityTurn) {
                                // Header already contains <engine-data> wrapper
                                payload.messages.unshift({
                                    role: 'system',
                                    content: pending.header,
                                });
                            }

                            // Inject brief into the last user message
                            if (pending.brief && !isPriorityTurn) {
                                const lastUser = [...payload.messages].reverse().find(m => m.role === 'user');
                                if (lastUser) {
                                    lastUser.content = `<director>\n${pending.brief}\n</director>\n\n` + lastUser.content;
                                }
                            }

                            // v2.2.0 -- priority turns append the lore-supplied directive,
                            // same as scene-page and text-completion mode. This used to push
                            // pending.header plus a hardcoded "Write the full transformation
                            // scene now..." sentence, which was lore prose living in the
                            // framework AND meant this path ignored priorityDirective entirely.
                            if (isPriorityTurn && pending.priorityDirective) {
                                payload.messages.push({
                                    role: 'system',
                                    content: pending.priorityDirective,
                                });
                            }
                        }

                        // v2.0.4: strip the card's first_mes (greeting) from the API payload
                        // so its scene context doesn't fight extension scene/scenario overrides.
                        // Greeting stays visible in the ST chat UI; only the generation payload
                        // is affected. Skipped when no user message has been sent yet (chat is
                        // just the greeting so far — model would have nothing to respond to).
                        if (settings.skipGreetingInHistory !== false && Array.isArray(payload.messages)) {
                            const _firstAstIdx = payload.messages.findIndex(m => m && m.role === 'assistant');
                            if (_firstAstIdx >= 0) {
                                const _hasUserAfter = payload.messages.slice(_firstAstIdx + 1).some(m => m && m.role === 'user');
                                if (_hasUserAfter) {
                                    payload.messages.splice(_firstAstIdx, 1);
                                }
                            }
                        }

                        // An answer that several calls write (generationPlan) or a hosted model gets no opening.
                        const openGuard = startGuard(ctx, activeLore, opts.signal), said = [...messages].reverse().find(m => m.role === 'user');
                        const opening = isPriorityTurn || turnResult.generationPlan || messages.at(-1)?.role !== 'user' || payload.n > 1 || payload.tools?.length || !/^(?:custom|openai)?$/.test(payload.chat_completion_source || '') ? ''
                            : await askOpening(activeLore, { state, charName: charData?.name || '', userText: said?.content || '', messages: payload.messages }, _origFetch, url, opts, payload, ctx, openGuard);
                        if (opts.signal?.aborted) return Promise.reject(Object.assign(new Error('Stopped'), { name: 'AbortError' }));
                        if (opening) {
                            if (payload.messages.at(-1)?.role === 'assistant') payload.messages.pop();
                            payload.messages.push({ role: 'assistant', content: opening + ' ' });
                            _pushDebugMarker('OPENING', opening);
                        }
                        try { _addIncludes(payload, _profile, ctx.getCurrentChatId?.() ?? ctx.chatId ?? null); } catch (_) { /* the request goes out without them */ }
                        opts.body = JSON.stringify(payload);
                        requestOpening = opening; requestStreamed = !!payload.stream; if (_profile.tidyEnd && !payload.stream) tidy = _tidyReply;

                        // v2.0.5 — always log assembled prompt size to debug buffer (not gated on settings.debug)
                        _pushDebugMarker('PROMPT_ASSEMBLED', {
                            msg_count: payload.messages.length,
                            total_chars: payload.messages.reduce((n, m) => n + (m.content || '').length, 0),
                            priority: isPriorityTurn,
                            roles: payload.messages.map(m => m.role + '(' + (m.content || '').length + ')'),
                        });

                        // v2.0.5 — stash EVERYTHING for off-device debugging.
                        // Persisted into state._debug_dump.assembled by _flushDebugBuffer at saveChat.
                        _lastAssembled = _buildAssembledCapture({
                            mode: 'chat-completion',
                            payload, turnResult, pending,
                            isPriorityTurn,
                            systemText, messagesIn: messages,
                            charData, ctx, _personaDesc,
                            personaState, settings,
                        });

                        if (settings.debug) {
                            console.log('[OW] Assembled (' + payload.messages.length + ' msgs):',
                                payload.messages.map(m => m.role + '(' + (m.content || '').length + ')').join(', '));
                            // v2.0.1: engine now returns systemPrompt (owned by engine) in place of header
                            const _promptForDebug = turnResult.systemPrompt || turnResult.header;
                            console.log('[OW] Turn:', {
                                turn: state.turn,
                                systemPromptLen: (_promptForDebug || '').length,
                                briefLen: turnResult.brief?.length || 0,
                                priority: isPriorityTurn,
                                events: turnResult.events,
                            });
                            if (_promptForDebug) console.log('[OW] SYSTEM PROMPT:\n' + _promptForDebug);
                            if (turnResult.brief) console.log('[OW] BRIEF:\n' + turnResult.brief);
                            updateDebugPanel(turnResult, state);
                        }

                        lastTurnResult._followUp = makeReplyFollowUp(_origFetch, url, opts, payload, ctx, turnInput, activeLore);
                        lastTurnResult._question = makeReplyQuestion(_origFetch, url, opts, payload, ctx);

                        // v2.3.0 — run the lore's generation plan (repair / beats) per the model profile
                        if (turnResult.generationPlan && _profile.txMode && _profile.txMode !== 'single') {
                            try {
                                const _planned = await runGenerationPlan(_origFetch, url, opts, payload, turnResult.generationPlan, _profile);
                                if (_planned) return _planned;
                            } catch (ePlan) {
                                console.warn('[OW] generation plan failed, sending normally:', ePlan);
                                _pushDebugMarker('PLAN_ERROR', String(ePlan && ePlan.message || ePlan));
                            }
                        }

                    } else if (typeof payload.prompt === 'string') {
                        // ── Text completion: full rebuild ────────────────────
                        // ST has already serialized payload.messages into payload.prompt
                        // using its own template. We discard that and rebuild from
                        // payload.messages ourselves using ChatML, giving us the same
                        // header injection control as in chat completion mode.
                        // v2.0.5 — fresh debug buffer for this turn
                        _resetDebugBuffer();
                        _lastAssembled = null;
                        _pushDebugMarker('TURN_START', { mode: 'text-completion' });
                        if (settings.debug) console.log('[OW] Text completion detected — rebuilding prompt');

                        if (!payload.messages || !Array.isArray(payload.messages)) {
                            // No messages array to work from — passthrough
                            if (settings.debug) console.log('[OW] Text completion: no messages array, passthrough');
                        } else {
                            const ctx = SillyTavern.getContext();

                            let state = readMsgState() || {};
                            let personaState = readPersonaState() || {};

                            // Build systemText from the card directly
                            let systemText = '';
                            const _cardDataTX = ctx.characters?.[ctx.characterId];
                            if (_cardDataTX) {
                                const parts = [];
                                if (_cardDataTX.description) parts.push(_cardDataTX.description);
                                if (_cardDataTX.personality)  parts.push(_cardDataTX.personality);
                                if (_cardDataTX.scenario)     parts.push('Scenario: ' + _cardDataTX.scenario);
                                systemText = parts.join('\n');
                            }
                            const sysMsgTX = payload.messages.find(m => m.role === 'system');
                            if (sysMsgTX && sysMsgTX.content && !systemText.includes(sysMsgTX.content.substring(0, 80))) {
                                systemText = systemText ? systemText + '\n' + sysMsgTX.content : sysMsgTX.content;
                            }

                            const messagesTX = payload.messages.map(m => ({
                                role: m.role,
                                content: m.content || '',
                            }));

                            const charDataTX = ctx.characters?.[ctx.characterId];

                            // Run lore engine
                            let turnResultTX, turnInput;
                            try {
                                turnInput = {
                                    systemText,
                                    messages: messagesTX,
                                    state,
                                    personaState,
                                    chatId: _currentChatId(),
                                    config: activeLore._config || {},
                                    charNameHint: charDataTX?.name || null,
                                    personaName: ctx.name1 || null,
                                    personaDescription: ctx.persona || '',
                                    cardPersonality: charDataTX?.personality || '',
                                    cardDescription: charDataTX?.description || '',
                                    cardScenario: charDataTX?.scenario || '',
                                    cardTags: charDataTX?.tags || [],
                                    cardExtensions: (charDataTX?.data?.extensions) || charDataTX?.extensions || {},
                                    cardExampleDialogue: (charDataTX?.data?.mes_example) || charDataTX?.mes_example || '',
                                    locationOverride: settings.locationOverride || '',
                                    scenarioOverride: settings.scenarioOverride || '',
                                };
                                turnResultTX = await activeLore.processTurn(turnInput);
                            } catch (ex) {
                                console.error('[OW] processTurn error (text completion):', ex);
                                // passthrough on error
                            }

                            if (turnResultTX) {
                                state = turnResultTX.state || state;
                                personaState = turnResultTX.persona_state || personaState;

                                lastTurnResult = { ...turnResultTX, _mode: 'fetch-text', _personaState: personaState, _chatId: turnInput.chatId, _lore: activeLore };

                                // v2.0.12 — see chat-completion path above for rationale
                                try {
                                    if (typeof window !== 'undefined') window._owLastTurnState = state;
                                } catch (_) { /* non-critical */ }

                                if (typeof activeLore.updateHud === 'function') {
                                    activeLore.updateHud(state, activeLore._config);
                                }

                                // Build the message array with header injected
                                const pendingTX = {
                                    header:            resolveMacros(turnResultTX.header || null, ctx),
                                    brief:             resolveMacros(turnResultTX.brief || null, ctx),
                                    systemPrompt:      resolveMacros(turnResultTX.systemPrompt || null, ctx),
                                    inject:            turnResultTX.inject || [],
                                    scrubbed_messages: turnResultTX.scrubbed_messages || null,
                                    storySummary:      resolveMacros(turnResultTX.storySummary || null, ctx),
                                    condensedSummary:  turnResultTX.condensedSummary || '',
                                    scrubbedRecentMessages: turnResultTX.scrubbedRecentMessages || null,
                                    recentMessageCount:turnResultTX.recentMessageCount || null,
                                    priorityInjection: turnResultTX.priorityInjection || false,
                                    // v2.0.7 — lore-owned priority append text (see chat-completion comment)
                                    priorityDirective: resolveMacros(turnResultTX.priorityDirective || null, ctx),
                                    personaBlock:      resolveMacros(turnResultTX.personaBlock || null, ctx),
                                    messageReplacements: turnResultTX.messageReplacements || null,
                                };

                                applyMessageReplacements(payload.messages, pendingTX.messageReplacements);

                                // Also resolve macros in inject entries
                                for (const inj of pendingTX.inject) {
                                    if (inj && inj.text) inj.text = resolveMacros(inj.text, ctx);
                                }

                                const isPriorityTX = pendingTX.priorityInjection || pendingTX.recentMessageCount === 1;

                                // Build assembled messages array same as chat mode
                                let assembledMessages;
                                if (settings.scenePageMode) {
                                    assembledMessages = buildScenePage(pendingTX, payload.messages);
                                } else {
                                    assembledMessages = (pendingTX.scrubbed_messages && pendingTX.scrubbed_messages.length)
                                        ? [...pendingTX.scrubbed_messages]
                                        : [...payload.messages];
                                    if (pendingTX.header && !isPriorityTX) {
                                        // Header already contains <engine-data> wrapper
                                        assembledMessages.unshift({
                                            role: 'system',
                                            content: pendingTX.header,
                                        });
                                    }
                                    if (pendingTX.brief && !isPriorityTX) {
                                        const lastUserTX = [...assembledMessages].reverse().find(m => m.role === 'user');
                                        if (lastUserTX) {
                                            lastUserTX.content = `<director>\n${pendingTX.brief}\n</director>\n\n` + lastUserTX.content;
                                        }
                                    }
                                    // v2.0.7 — append lore-supplied priorityDirective verbatim;
                                    // extension stays generic (no hardcoded TX prose).
                                    if (isPriorityTX && pendingTX.priorityDirective) {
                                        assembledMessages.push({
                                            role: 'system',
                                            content: pendingTX.priorityDirective,
                                        });
                                    }
                                }

                                // v2.0.4: strip card greeting from assembled messages before ChatML
                                // serialization — matches the chat-completion behavior.
                                if (settings.skipGreetingInHistory !== false && Array.isArray(assembledMessages)) {
                                    const _firstAstIdxTX = assembledMessages.findIndex(m => m && m.role === 'assistant');
                                    if (_firstAstIdxTX >= 0) {
                                        const _hasUserAfterTX = assembledMessages.slice(_firstAstIdxTX + 1).some(m => m && m.role === 'user');
                                        if (_hasUserAfterTX) {
                                            assembledMessages.splice(_firstAstIdxTX, 1);
                                        }
                                    }
                                }

                                // Serialize to ChatML and replace payload.prompt entirely
                                payload.prompt = messagesToChatML(assembledMessages);
                                // Remove messages array so the backend uses our prompt string
                                delete payload.messages;
                                lastTurnResult._followUp = makeReplyFollowUp(_origFetch, url, opts, payload, ctx, turnInput, activeLore);
                                opts.body = JSON.stringify(payload);

                                // v2.0.5 — capture text-completion prompt for off-device debugging
                                _pushDebugMarker('PROMPT_ASSEMBLED', {
                                    mode: 'text-completion',
                                    msg_count: assembledMessages.length,
                                    prompt_chars: payload.prompt.length,
                                    priority: isPriorityTX,
                                });
                                _lastAssembled = _buildAssembledCapture({
                                    mode: 'text-completion',
                                    payload: { messages: assembledMessages },
                                    turnResult: turnResultTX,
                                    pending: pendingTX,
                                    isPriorityTurn: isPriorityTX,
                                    systemText: systemText,
                                    messagesIn: messagesTX,
                                    charData: charDataTX,
                                    ctx, _personaDesc: ctx.persona || '',
                                    personaState, settings,
                                    promptString: payload.prompt,
                                });

                                if (settings.debug) {
                                    console.log('[OW] Text completion rebuilt prompt (' + payload.prompt.length + ' chars)');
                                    // v2.0.1: support engine systemPrompt in addition to legacy header
                                    const _promptForDebugTX = turnResultTX.systemPrompt || turnResultTX.header;
                                    if (_promptForDebugTX) console.log('[OW] SYSTEM PROMPT:\n' + _promptForDebugTX);
                                }
                            }
                        }
                    }

                } catch (e) {
                    if (e !== 'skip' && settings.debug) {
                        console.warn('[OW] Fetch intercept error:', e);
                    }
                }
            }

            if (requestOpening) {
                const response = await _origFetch.apply(this, args), copy = response.clone();
                try { return await tidy(await withOpening(response, requestOpening, requestStreamed) || copy); } catch (err) { console.warn('[OW] Opening not joined:', err.message); return copy; }
            }
            return tidy(await _origFetch.apply(this, args));
        };
        window._owFetchInstalled = true;
        console.log('[OW] Fetch interceptor installed');
    }

    console.log(`[OW] Extension loaded  --  lore: ${activeLore ? activeLore.name : 'none'}`);
})();
