'use strict';
/*
 * The Claude Code hooks that deliver a session's messages in every state it can be in.
 *
 *   start   SessionStart (every source): arms the watch on the session's signal file (watchPaths) and,
 *           when messages are already waiting, has a detached process re-touch the signal at 4, 12 and
 *           30 s, because the watcher only comes up after the start hooks return. After a resume, a
 *           clear or a compaction it also reminds the session of the Q markup, if it was told before.
 *   wake    FileChanged with asyncRewake: the signal was touched. Runs the idle tick (if configured),
 *           claims the batch and exits 2 with it on stderr, which wakes the session idle, busy, or before
 *           its first turn.
 *   vigia   Stop with asyncRewake: while the session sits idle, looks every 2 s and wakes it the same way.
 *           The fallback for a watcher that went down. Only in a session in use, or in every one with
 *           vigia.everySession. The next Stop starts a new vigia and this one leaves; so it does when the
 *           session is gone. It also runs the configured idle tick, every tick.everyMs.
 *   prompt  UserPromptSubmit: what was waiting rides along with what the person typed, as context, under
 *           a header (config.piggybackHeader; '' for none).
 *   end     SessionEnd: the session stops listening; its undelivered messages stay (or go back, onEnd).
 *
 * A session stuck in a turn the person interrupted (transcript.stuckAt) only offers to do what a wake brings it.
 * With `onStuck: 'hold'`, wake and vigia leave the messages in the inbox while it is stuck: they ride along with
 * the next prompt typed there, or an app hands them over as a turn of the person's own (README, "A stuck session").
 *
 * No hook does anything in a process started with AI_THREADS_HOOKS=off: the way an app that runs such a turn
 * itself keeps the prompt hook from attaching the same messages to it.
 *
 * Never in a subagent (the input has agent_id). A hook never returns watchPaths outside SessionStart and
 * never removes or renames a watched file: Claude Code keeps one watcher per session, shared by every tool.
 */
const fs = require('fs');
const util = require('../util');
const transcript = require('./transcript');

const PIGGYBACK_HEADER = 'Messages for this session that were waiting (ai-threads):';

function makeHooks(api, { env = process.env, sleep = util.sleep } = {}) {
  const cfg = api.config;

  /** The batch a hook wakes the session with. */
  const wakeWith = (sid, msgs) => ({ stderr: api.formatDelivery(sid, msgs), code: 2 });

  /**
   * True when the session's messages wait instead of waking it: `onStuck: 'hold'`, something is waiting, and
   * the session is stuck in a turn the person interrupted. The transcript's tail is only read with something
   * waiting.
   */
  function held(input, sid) {
    if (cfg.onStuck !== 'hold' || !api.pending(sid).length) return false;
    return transcript.stuckAt(input.transcript_path || api.transcriptOf(sid)) !== null;
  }

  /** The batch a hook may wake the session with: what is waiting, less the messages sent with `hold`. */
  function take(sid, via) {
    const waiting = api.pending(sid);
    if (!waiting.some((m) => m.hold)) return api.claim(sid, { via });
    const ids = waiting.filter((m) => !m.hold).map((m) => m.id);
    return ids.length ? api.claim(sid, { via, ids }) : [];
  }

  /** True when this hook has nothing to do here: no session, a subagent, hooks turned off, or an entrypoint not chosen. */
  function skip(input) {
    if (!input || !util.validSession(input.session_id) || input.agent_id) return true;
    if (String(env.AI_THREADS_HOOKS || '').toLowerCase() === 'off') return true;
    const eps = cfg.entrypoints;
    return Array.isArray(eps) && eps.length > 0 && !eps.includes(env.CLAUDE_CODE_ENTRYPOINT);
  }

  function start(input) {
    if (skip(input)) return null;
    const sid = input.session_id;
    const signal = api.arm(sid, {
      source: input.source || null, transcript_path: input.transcript_path || null, cwd: input.cwd || null,
      entrypoint: env.CLAUDE_CODE_ENTRYPOINT || null,
    });
    const out = { hookEventName: 'SessionStart', watchPaths: [signal] };
    const remind = input.source && input.source !== 'startup' ? api.reminder(sid) : null;
    if (remind) out.additionalContext = remind;
    if (api.pending(sid).length) api.retouch(sid);
    return { stdout: JSON.stringify({ hookSpecificOutput: out }) };
  }

  function wake(input) {
    if (skip(input)) return null;
    const sid = input.session_id;
    if (!util.samePath(input.file_path, api.layout(sid).signal)) return null; // another tool's file
    api.tick(sid, { via: 'wake' });
    if (held(input, sid)) return null;
    const msgs = take(sid, 'wake');
    if (!msgs.length) return null;
    return wakeWith(sid, msgs);
  }

  async function vigia(input) {
    if (skip(input)) return null;
    const sid = input.session_id;
    // A process that stays while the session sits idle is only worth it in a session ai-threads is used in
    // (registered, or sent a message once), unless vigia.everySession: an app that can send to any session
    // (a list of every open one, say) cannot count on the watch alone, which can be down by the time the
    // first message comes. The tick stays with the sessions in use.
    const every = cfg.vigia.everySession === true;
    if (!every && !api.known(sid)) return null;
    const tick = () => { if (!every || api.known(sid)) api.tick(sid, { via: 'vigia', throttle: true }); };
    const p = api.layout(sid);
    fs.mkdirSync(p.state, { recursive: true });
    const token = `${process.pid} ${Date.now()} ${Math.random()}`;
    fs.writeFileSync(p.vigia, token);
    const mine = () => { try { return fs.readFileSync(p.vigia, 'utf8') === token; } catch (_) { return false; } };
    const leave = () => { if (mine()) { try { fs.unlinkSync(p.vigia); } catch (_) { /* gone */ } } };
    const { stepMs, maxMs, aliveCheckMs } = cfg.vigia;
    const until = Date.now() + maxMs;
    let checked = Date.now();
    try {
      tick(); // the session just went idle
      while (Date.now() < until) {
        await sleep(stepMs);
        if (!mine()) return null; // a newer vigia took over, or the session ended
        const msgs = held(input, sid) ? [] : take(sid, 'vigia');
        if (msgs.length) return wakeWith(sid, msgs);
        tick();
        if (Date.now() - checked >= aliveCheckMs) {
          checked = Date.now();
          const info = api.liveness(sid) || {};
          if (!info.alive) return null;
        }
      }
      return null;
    } finally {
      leave(); // the mark says the session listens: it goes with the vigia, whatever ended it
    }
  }

  function prompt(input) {
    if (skip(input)) return null;
    const sid = input.session_id;
    const msgs = api.claim(sid, { via: 'prompt' });
    if (!msgs.length) return null;
    const header = typeof cfg.piggybackHeader === 'string' ? cfg.piggybackHeader : PIGGYBACK_HEADER;
    const batch = api.formatDelivery(sid, msgs);
    const ctx = header ? `${header}\n\n${batch}` : batch;
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ctx } }) };
  }

  function end(input) {
    if (skip(input)) return null;
    api.disarm(input.session_id, { reason: input.reason || null });
    return null;
  }

  /** The detached re-toucher: rewrites the signal in place until nothing is waiting, at most len(touches) times. */
  async function touch(sid) {
    if (!util.validSession(sid)) return;
    for (const s of cfg.touches) {
      await sleep(s * 1000);
      if (!api.pending(sid).length) return;
      api.touch(sid, 'retouch');
    }
  }

  return { start, wake, vigia, prompt, end, touch, skip };
}

const EVENTS = ['start', 'wake', 'vigia', 'prompt', 'end'];

module.exports = { makeHooks, EVENTS, PIGGYBACK_HEADER };
