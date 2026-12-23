// v2.3.12 — the hidden question after a reply: saved result, untouched text, failure, swipe or new message while it is
// running, follow-up text included, and a lore without questions. Mocked endpoint. Usage: node _reply_question_test.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const source = readFileSync(new URL('core.js', import.meta.url), 'utf8');
let n = 0;
async function scene({ answer, during, followUp = false, asks = true }) {
  const hooks = {}, saves = [], sent = [], hud = [];
  const chat = [{ is_user: true, mes: 'hello '.repeat(100) }], reply = { mes: 'I smile.', swipe_id: 0, swipes: ['I smile.'] };
  const lore = { _config: {},
    processTurn: async i => ({ ok: true, state: { ...i.state, outfit: i.followUp ? 'coat' : 'old' }, systemPrompt: 'sys', inject: [], events: {} }),
    handleResponse: async i => ({ state: { ...i.state }, followUp: !i.followUp && followUp ? { reason: 'x' } : null, ask: !i.followUp && asks ? { n: 1 } : null }),
    replyQuestion: i => ({ messages: [{ role: 'user', content: 'Q:' + i.reply }], schema: { type: 'object' }, maxTokens: 50 }),
    applyAnswer: i => (i.answer === 'bad' ? null : { ...i.state, outfit: i.answer }), updateHud: s => hud.push(s.outfit) };
  const ctx = { chat, mainApi: 'openai', name1: 'P', name2: 'C', characters: [{ name: 'C' }], characterId: 0, getCurrentChatId: () => 'c' + n, extensionSettings: {},
    eventSource: { on: (e, f) => (hooks[e] ??= []).push(f) }, event_types: { MESSAGE_RECEIVED: 'recv', GENERATION_STARTED: 'gen', MESSAGE_SWIPED: 'swipe' },
    saveChat: async () => saves.push(structuredClone(chat)), extractMessageFromData: r => r.text, getRequestHeaders: () => ({}) };
  const fetch = async (_u, o) => {
    const b = JSON.parse(o.body); sent.push(b);
    if (b.json_schema) { await during?.({ hooks, chat, reply, w }); if (answer === 'HTTP') return { ok: false, status: 500 }; if (answer === 'THROW') throw new Error('gone'); }
    return { ok: true, json: async () => ({ text: b.json_schema ? answer : sent.length === 1 ? reply.mes : 'More.' }) };
  };
  const w = vm.createContext({ console: { log() {}, warn() {}, error() {} }, window: { fetch }, performance, structuredClone, document: { getElementById: () => null },
    SillyTavern: { getContext: () => ctx }, lore, setTimeout, AbortSignal });
  await vm.runInContext(source, w);
  vm.runInContext('activeLore = lore; settings.enabled = true; settings.characterFollowUps = true;', w);
  await w.window.fetch('/generate', { method: 'POST', body: JSON.stringify({ model: 'm', temperature: 0.9, tools: [1], messages: [{ role: 'system', content: 's' }, { role: 'user', content: chat[0].mes }] }) });
  chat.push(reply);
  for (const f of hooks.recv) await f(1, 'normal');
  n++;
  return { sent, saves, hud, reply, state: reply.variables?.[0]?.state };
}
let r = await scene({ answer: 'new' });
assert.equal(r.state.outfit, 'new'); assert.equal(r.saves.length, 2); assert.equal(r.reply.mes, 'I smile.'); assert.equal(r.reply.swipes[0], 'I smile.');
assert.equal(r.hud.at(-1), 'new'); assert.equal(r.saves.at(-1)[1].variables[0].state.outfit, 'new');
const q = r.sent.at(-1);
assert.equal(q.temperature, 0); assert.equal(q.stream, false); assert.ok(!('tools' in q)); assert.deepEqual(q.json_schema.value, { type: 'object' });
for (const bad of ['HTTP', 'THROW', 'bad']) { r = await scene({ answer: bad }); assert.equal(r.state.outfit, 'old', bad); assert.equal(r.reply.mes, 'I smile.'); assert.equal(r.saves.length, 1); }
r = await scene({ answer: 'new', during: ({ reply }) => { reply.swipe_id = 1; } }); assert.equal(r.state.outfit, 'old', 'swiped away'); assert.equal(r.saves.length, 1);
r = await scene({ answer: 'new', during: ({ hooks }) => { for (const f of hooks.gen) f(); } }); assert.equal(r.state.outfit, 'old', 'new generation');
r = await scene({ answer: 'new', during: ({ chat }) => { chat.push({ is_user: true, mes: 'next' }); } }); assert.equal(r.state.outfit, 'old', 'new message');
r = await scene({ answer: 'new', during: ({ reply }) => { reply.mes = 'Edited.'; } }); assert.equal(r.state.outfit, 'old', 'edited'); assert.equal(r.reply.mes, 'Edited.');
r = await scene({ answer: 'new', during: ({ w }) => vm.runInContext('writePersonaState({ reset: true })', w) });   // ChatGPT's review
assert.equal(r.reply.variables[0].personaState.reset, true, 'a persona reset stays'); assert.equal(r.state.outfit, 'old');
r = await scene({ answer: 'new', followUp: true });
assert.equal(r.reply.mes, 'I smile.\n\nMore.'); assert.equal(r.sent.at(-1).messages[0].content, 'Q:I smile.\n\nMore.'); assert.equal(r.state.outfit, 'new'); assert.equal(r.sent.length, 3);
r = await scene({ answer: 'HTTP', followUp: true }); assert.equal(r.state.outfit, 'coat'); assert.equal(r.reply.mes, 'I smile.\n\nMore.');
r = await scene({ answer: 'new', asks: false }); assert.equal(r.sent.length, 1); assert.equal(r.state.outfit, 'old');
console.log(n + ' reply-question cases passed');
