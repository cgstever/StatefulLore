// v2.3.11 — Check Update must install the announced version: raw.githubusercontent.com ignores ?t= (5-min cache),
// so a stale copy is refetched via the GitHub contents API (plain and refs/heads URLs) and a copy that still isn't
// the announced version is refused before activation. Last two checks need network. Usage: node _lore_update_test.mjs
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('core.js', import.meta.url), 'utf8');
const body = src.slice(src.indexOf('function _loreSourceVersion'), src.indexOf('async function activateStoredLore'));
let pass = 0, fail = 0; const t = (n, ok, d) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (d ? ' — ' + d : '')); ok ? pass++ : fail++; };
let activated = 0;
const mk = f => new Function('fetch', 'importAndActivateLore', 'console', body + '; return { loadLoreFromUrl, _githubApiUrl };')(f, async (source, filename, o) => { activated++; return { v: (source.match(/"version": "([^"]+)"/) || [])[1], filename, o }; }, { warn() {}, log() {} });
const file = v => 'const LORE_DATA = {\n  "version": "' + v + '",\n};';
const cody = 'https://raw.githubusercontent.com/cgstever/overwrite-st/refs/heads/main/x_change_world.js';
const plain = 'https://raw.githubusercontent.com/cgstever/overwrite-st/main/x_change_world.js';
const api = 'https://api.github.com/repos/cgstever/overwrite-st/contents/x_change_world.js?ref=main';
const g = mk(async () => ({}));
t("Cody's refs/heads URL -> right API URL", g._githubApiUrl(cody) === api, g._githubApiUrl(cody));
t('plain branch URL -> right API URL', g._githubApiUrl(plain) === api);
t('tag URL', g._githubApiUrl('https://raw.githubusercontent.com/o/r/refs/tags/v1.2/a/b.js') === 'https://api.github.com/repos/o/r/contents/a/b.js?ref=v1.2');
for (const url of [cody, plain]) {
  let calls = []; activated = 0;
  let f = mk(async (u, o) => { calls.push(u); return { ok: true, text: async () => file(u.startsWith('https://api.github.com') ? '7.29.7' : '7.29.6') }; });
  const r = await f.loadLoreFromUrl(url, '7.29.7');
  t('stale raw -> API head, stored URL unchanged (' + (url === cody ? 'refs/heads' : 'plain') + ')', r.v === '7.29.7' && calls[1] === api && r.o.sourceUrl === url && activated === 1);
}
// both stale -> reject, nothing activated
activated = 0;
let f = mk(async () => ({ ok: true, text: async () => file('7.29.6') })), err = null;
try { await f.loadLoreFromUrl(cody, '7.29.7'); } catch (e) { err = e.message; }
t('API also stale -> error, nothing activated or saved', err && /still serving v7\.29\.6 instead of v7\.29\.7/.test(err) && activated === 0, err);
activated = 0; err = null;
f = mk(async u => u.startsWith('https://api') ? { ok: false, status: 403 } : { ok: true, text: async () => file('7.29.6') });
try { await f.loadLoreFromUrl(cody, '7.29.7'); } catch (e) { err = e.message; }
t('API refused -> error, nothing activated or saved', !!err && activated === 0, err);
activated = 0; f = mk(async () => ({ ok: true, text: async () => file('7.29.6') }));
await f.loadLoreFromUrl(cody); t('From URL (no expected version) unchanged', activated === 1);

// Cody's legacy account entry (12/22): versionUrl null, refs/heads sourceUrl; the engine declares versionUrl inside data.
{
  const upd = src.slice(src.indexOf('async function checkForLoreUpdate'), src.indexOf('// -- Macro replacement'));
  const run = async (entry, rawV, apiV, remoteV) => {
    const info = []; let installed = null;
    const env = { settings: { active_lore: 'x_change_world', server_lores: { x_change_world: entry } },
      activeLore: { version: '7.29.6', data: { versionUrl: 'https://raw.githubusercontent.com/cgstever/overwrite-st/main/version.json', sourceUrl: plain } } };
    const fetchMock = async (u) => u.includes('version.json') ? { ok: true, json: async () => ({ version: remoteV }) }
      : { ok: true, text: async () => file(u.startsWith('https://api.github.com') ? apiV : rawV) };
    const fn = new Function('fetch', 'importAndActivateLore', 'console', 'showLoreInfo', 'env',
      'let { settings, activeLore } = env;' + body + upd + '; return checkForLoreUpdate;');
    const check = fn(fetchMock, async (source) => { installed = (source.match(/"version": "([^"]+)"/) || [])[1]; return {}; }, { warn() {}, log() {} }, (m) => info.push(m), env);
    const ok = await check(false);
    return { ok, installed, info };
  };
  const legacy = { path: '/user/files/x_change_world.lore.txt', name: 'X-Change World (Full Mechanics)', version: '7.29.6', sourceUrl: cody, versionUrl: null };
  let r = await run({ ...legacy }, '7.29.6', '7.29.7', '7.29.7');
  t('legacy entry (versionUrl null) + stale raw -> installs v7.29.7', r.ok === true && r.installed === '7.29.7', r.info.join(' / '));
  r = await run({ ...legacy }, '7.29.6', '7.29.6', '7.29.7');
  t('legacy entry, GitHub fully stale -> clear error, nothing installed', r.ok === false && r.installed === null && /still serving v7\.29\.6/.test(r.info.join(' ')), r.info.at(-1));
  r = await run({ ...legacy }, '7.29.6', '7.29.6', '7.29.6');
  t('already current -> no download', r.ok === false && r.installed === null && /Already up to date/.test(r.info.join(' ')));
}
const saveSrc = src.slice(src.indexOf('async function importAndActivateLore'), src.indexOf('async function importAndActivateLore') + 2500);
t('import saves versionUrl from lore.data', /entry\.versionUrl = lore\.versionUrl \|\| lore\.data\?\.versionUrl/.test(saveSrc));
t('loading a stored legacy entry backfills versionUrl', /versionUrl: prev\.versionUrl \|\| lore\.versionUrl \|\| lore\.data\?\.versionUrl/.test(src));
for (const url of [cody, plain]) {
  const live = await fetch(url + '?t=' + Date.now()); const lv = ((await live.text()).slice(0, 4000).match(/"version"\s*:\s*"([^"]+)"/) || [])[1];
  const la = await fetch(g._githubApiUrl(url), { headers: { Accept: 'application/vnd.github.raw' } }); const av = ((await la.text()).slice(0, 4000).match(/"version"\s*:\s*"([^"]+)"/) || [])[1];
  t('live ' + (url === cody ? 'refs/heads' : 'plain') + ': raw v' + lv + ', API v' + av, la.ok && /^\d+\.\d+\.\d+$/.test(av || ''));
}
console.log('RESULT: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
