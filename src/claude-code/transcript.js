'use strict';
/*
 * Reads a Claude Code transcript (<claude dir>/projects/<project>/<session id>.jsonl) into thread
 * messages, a little at a time: each call reads only what the file grew since the last one.
 *
 *   a person's turn with marks       a delivered batch: one message per mark ([Q3 · title] text)
 *   a person's turn without marks    text typed straight into the session: thread key `ide`
 *   the session's text               split by the marks it wrote (markup.parseReply)
 *
 * Skipped: subagents (isSidechain), meta entries, tool results, what Claude Code says did not come from the
 * person (an entry whose `origin` is not `human`: a task notification, another session, a schedule) unless it
 * carries marks, the "[Request interrupted by user" marker, slash commands, synthetic replies. Tool calls become the activity of the reply that follows them,
 * by their description only, never the command (it may carry a secret). Nothing here calls a model.
 */
const fs = require('fs');
const path = require('path');
const markup = require('../markup');

const INTERRUPTED = /^\[Request interrupted by user/;
/**
 * Whether Claude Code recorded the entry as something other than the person's own input: it stamps what a hook, a
 * background task, another session or a schedule put into the session with an `origin` of that kind. What the
 * person types carries `human`, or no origin at all (older versions, a headless prompt).
 */
const foreign = (j) => !!(j && j.origin && j.origin.kind && j.origin.kind !== 'human');
const IDE_TAGS = /<((?:ide_|system-reminder|command-|local-command-|task-notification)[a-z_-]*)[^>]*>[\s\S]*?<\/\1>/gi;
const MAX_ACTIVITY = 200;

/** A new reading state. `messages` grows as the transcript does; `newWords` as in markup.parseReply. */
function newState({ newWords = null } = {}) {
  return {
    newWords,
    offset: 0,
    current: null, // the thread of the last message delivered or typed
    reply: null, // the thread the session's text is in now (marks move it until the next turn)
    messages: [],
    renames: new Map(),
    activity: [],
    title: null,
    firstAt: null,
    lastAt: null,
  };
}

function describe(block) {
  const inp = block.input || {};
  if (block.name === 'Skill') return String(inp.skill || '');
  const target = inp.file_path || inp.notebook_path;
  return markup.oneLine(inp.description || (target ? path.basename(String(target)) : '') || inp.pattern || '', 120);
}

function batch(st, j, items, via) {
  items.forEach((it, k) => {
    const key = markup.threadId(it.n);
    st.messages.push({ id: k ? `${j.uuid}:${k}` : j.uuid, key, from: 'person', at: j.timestamp, text: it.text, title: it.title, via });
  });
  st.current = markup.threadId(items[items.length - 1].n);
  st.reply = st.current;
  st.activity = [];
}

function onUser(st, j) {
  const ct = j.message && j.message.content;
  if (Array.isArray(ct) && ct.some((x) => x && x.type === 'tool_result')) return;
  if (j.isMeta) return;
  const raw = typeof ct === 'string' ? ct : Array.isArray(ct) ? ct.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : '';
  if (!raw) return;
  const woke = foreign(j) || raw.includes('<task-notification>');
  const items = markup.parseDelivered(raw);
  if (items.length) return batch(st, j, items, woke ? 'rewake' : 'turn');
  if (woke) return;
  const text = raw.replace(IDE_TAGS, '').replace(/<\/?pasted_content[^>]*>/gi, '').trim();
  // the marker Claude Code writes when a turn is cut short is not something the person said
  if (!text || /^<(command|local-command)/.test(text) || INTERRUPTED.test(text)) return;
  st.messages.push({ id: j.uuid, key: 'ide', from: 'person', at: j.timestamp, text, via: 'ide' });
  st.current = 'ide';
  st.reply = 'ide';
  st.activity = [];
}

/** What the prompt hook added as context (piggybacked messages) is a delivered batch too. */
function onAttachment(st, j) {
  const a = j.attachment || {};
  if (a.type !== 'hook_additional_context' || a.hookEvent === 'SessionStart') return;
  for (const c of [].concat(a.content || [])) {
    const items = markup.parseDelivered(String(c || ''));
    if (items.length) batch(st, { ...j, uuid: j.uuid || `${j.timestamp}` }, items, 'prompt');
  }
}

function onAssistant(st, j) {
  const msg = j.message || {};
  if (msg.model === '<synthetic>') return;
  let k = 0; // parts of this entry
  let opened = 0; // threads this entry opened: their key is new:<entry uuid>:<count>
  for (const b of Array.isArray(msg.content) ? msg.content : []) {
    if (!b) continue;
    if (b.type === 'tool_use') {
      st.activity.push({ name: b.name, text: describe(b) });
      if (st.activity.length > MAX_ACTIVITY) st.activity.shift();
      continue;
    }
    if (b.type !== 'text' || !String(b.text || '').trim()) continue;
    const r = markup.parseReply(b.text, st.reply || st.current || 'q1', { newWords: st.newWords });
    for (const rn of r.renames) st.renames.set(rn.n, { title: rn.title, at: j.timestamp });
    for (const part of r.parts) {
      const id = `${j.uuid}:${k++}`;
      if (part.opens) {
        st.messages.push({ id, key: `new:${j.uuid}:${opened++}`, from: 'session', at: j.timestamp, text: part.text, opens: part.opens, parent: part.parent, actions: [] });
        continue;
      }
      st.messages.push({ id, key: part.key, from: 'session', at: j.timestamp, text: part.text, actions: st.activity });
      st.activity = [];
    }
    st.reply = r.current;
  }
}

function onEntry(st, j) {
  if (!j || j.isSidechain) return;
  if (j.timestamp) { st.lastAt = j.timestamp; st.firstAt = st.firstAt || j.timestamp; }
  if (j.type === 'user') onUser(st, j);
  else if (j.type === 'assistant') onAssistant(st, j);
  else if (j.type === 'attachment') onAttachment(st, j);
  else if (j.type === 'custom-title' && j.customTitle) st.title = j.customTitle;
  else if (j.type === 'ai-title' && j.aiTitle && !st.title) st.title = j.aiTitle;
}

const CACHE = new Map();

/**
 * Reads what `file` grew since the last call and returns the state. `opts.state` keeps your own state
 * instead of the module's cache; `opts.onEntry(entry)` sees every parsed line too, for an app that
 * wants more from the same pass (cost, files touched); `opts.newWords` as in markup.parseReply, taken
 * when the state is made.
 */
function read(file, opts = {}) {
  let st = opts.state || CACHE.get(file);
  let size;
  try { size = fs.statSync(file).size; } catch (_) { return st || newState(opts); }
  if (!st || size < st.offset) { st = newState(opts); if (!opts.state) CACHE.set(file, st); }
  if (size > st.offset) {
    const fd = fs.openSync(file, 'r');
    let buf;
    try {
      buf = Buffer.alloc(size - st.offset);
      buf = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, st.offset));
    } finally { fs.closeSync(fd); }
    const cut = buf.lastIndexOf(0x0a);
    if (cut >= 0) {
      st.offset += cut + 1;
      for (const line of buf.toString('utf8', 0, cut).split('\n')) {
        if (!line) continue;
        let j;
        try { j = JSON.parse(line); } catch (_) { continue; }
        if (opts.onEntry) { try { opts.onEntry(j); } catch (_) { /* the app's own */ } }
        onEntry(st, j);
      }
    }
  }
  return st;
}

const TAIL_BYTES = 512 * 1024;

/**
 * The cut the session is stopped in: `{ at, entrypoint }` when the person's last turn was interrupted and they
 * have not typed a prompt since, else null. `at` is the time of Claude Code's "[Request interrupted by user"
 * marker ('' when the entry has none) and `entrypoint` the host that wrote it (`claude-vscode`, `sdk-cli`...).
 * The last entry from the person counts: tool results, meta entries, compaction summaries and what did not come
 * from them (a task notification, another session) aside. Reads only the file's last `TAIL_BYTES`; a missing
 * file, or no turn of the person in them, is null.
 */
function interruption(file) {
  if (!file) return null;
  let buf;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, TAIL_BYTES);
      buf = Buffer.alloc(len);
      buf = buf.subarray(0, fs.readSync(fd, buf, 0, len, size - len));
    } finally { fs.closeSync(fd); }
  } catch (_) { return null; }
  const lines = buf.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    let j;
    try { j = JSON.parse(lines[i]); } catch (_) { continue; } // the first, cut line, or one being written
    if (!j || j.type !== 'user' || j.isSidechain || j.isMeta || j.isCompactSummary || foreign(j)) continue;
    const ct = j.message && j.message.content;
    if (Array.isArray(ct) && ct.some((x) => x && x.type === 'tool_result')) continue;
    const raw = typeof ct === 'string' ? ct : Array.isArray(ct) ? ct.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : '';
    if (!raw.trim() || raw.includes('<task-notification>')) continue;
    return INTERRUPTED.test(raw.trim()) ? { at: String(j.timestamp || ''), entrypoint: j.entrypoint || null } : null;
  }
  return null;
}

/** The time of the cut the session is stopped in (see interruption), or null. */
function interruptedAt(file) {
  const cut = interruption(file);
  return cut ? cut.at : null;
}

/** True when the person's last turn was interrupted and they have not typed a prompt since (see interruption). */
const interrupted = (file) => interruption(file) !== null;

/**
 * Since when the session is stuck in that cut, or null. Where a person attends the session (the IDE tab), Claude
 * Code tells the model on every turn something else opens (a hook's wake, another session's message) that the
 * person has not written since they stopped it, and that it must offer, not do: what an app sends from then on is
 * not acted on until a prompt of the person's own reaches the session. A run through the SDK (`sdk-cli`,
 * `sdk-ts`, `sdk-py`) gets no such reminder, so a cut there holds nothing. `cut`: the interruption, when the
 * caller has read it already.
 */
function stuckAt(file, cut = interruption(file)) {
  return cut && !/^sdk-/.test(cut.entrypoint || '') ? cut.at : null;
}

/** The transcript file of a session under <claude dir>/projects, or null. */
function find(claudeDir, sid) {
  const proj = path.join(claudeDir, 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(proj); } catch (_) { return null; }
  for (const d of dirs) {
    const f = path.join(proj, d, `${sid}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

module.exports = { newState, read, find, onEntry, interruption, interrupted, interruptedAt, stuckAt, CACHE };
