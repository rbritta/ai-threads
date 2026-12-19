'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { SID, api, T, writeTranscript } = require('./helpers');

/** A session with a transcript where the start hook said. */
function setup(t, lines, opts) {
  const ctx = api(t, opts);
  const file = path.join(ctx.root, 'claude', 'projects', 'p', `${SID}.jsonl`);
  if (lines) writeTranscript(file, lines);
  ctx.at.arm(SID, { source: 'startup', transcript_path: file });
  ctx.live.set(SID, { alive: true, busy: false, startedAt: Date.now() - 60000 });
  return { ...ctx, file };
}

test('threads come out in the shape chat-thread\'s createThreads takes', (t) => {
  const { at, file } = setup(t);
  const q1 = at.deliverSync(SID, 'Is the deploy fixed?');
  const delivered = at.claim(SID, { via: 'wake' });
  writeTranscript(file, [
    T.rewake('u1', 's', at.formatDelivery(SID, delivered, { instruct: false })),
    T.assistant('a1', [T.text('Yes, fixed and deployed.')]),
  ]);
  const v = at.view(SID);
  assert.equal(v.threads.length, 1);
  const th = v.threads[0];
  assert.deepEqual(
    { id: th.id, n: th.n, title: th.title, status: th.status, tone: th.tone, state: th.state, origin: th.origin, parent: th.parent },
    { id: 'q1', n: 1, title: 'Is the deploy fixed?', status: 'open', tone: 'wait', state: 'waiting', origin: '', parent: null },
  );
  // the delivered record stands for the batch in the transcript: one message, its id, read once answered
  assert.deepEqual(th.messages.map((m) => [m.id, m.from, m.text, m.state]), [
    [q1.id, 'me', 'Is the deploy fixed?', 'read'],
    ['a1:0', 'other', 'Yes, fixed and deployed.', undefined],
  ]);
  assert.deepEqual([v.session.state, v.session.alive, v.session.listening], ['waiting', true, true]);
});

test('states: queued, sent, working (with the activity), stopped, resolved', (t) => {
  const { at, live, file } = setup(t, []);
  at.deliverSync(SID, 'first');
  assert.equal(at.view(SID).threads[0].state, 'queued');
  assert.deepEqual(at.view(SID).threads[0].messages[0].state, 'queued');
  const got = at.claim(SID);
  writeTranscript(file, [T.rewake('u1', 's', at.formatDelivery(SID, got, { instruct: false }))], { append: true });
  assert.equal(at.view(SID).threads[0].state, 'sent');
  writeTranscript(file, [T.assistant('a1', [T.tool('Bash', { command: 'npm test', description: 'Run the tests' })])], { append: true });
  live.set(SID, { alive: true, busy: true, startedAt: Date.now() - 60000 });
  const w = at.view(SID).threads[0];
  assert.deepEqual([w.state, w.tone, w.activity], ['working', 'busy', 'Bash · Run the tests']);
  live.set(SID, { alive: false, busy: false, startedAt: Date.now() - 60000 });
  assert.deepEqual([at.view(SID).threads[0].state, at.view(SID).threads[0].label], ['stopped', 'Session closed']);
  at.resolve(SID, 1);
  assert.deepEqual([at.view(SID).threads[0].status, at.view(SID).threads[0].state], ['resolved', 'resolved']);
  assert.equal(at.view(SID, { labels: { stopped: 'Tab closed' } }).session.state, 'stopped');
});

test('threads the session opened and the IDE thread get numbers; persist keeps them', (t) => {
  const { at } = setup(t, [
    T.user('u0', 'typed straight in the IDE'),
    T.assistant('a0', [T.text('Answer in the IDE thread.\n[Q new · Side question]\nShould I also bump the version?')]),
  ]);
  at.deliverSync(SID, 'From the app');
  const v = at.view(SID);
  // numbers go in the order threads are first seen: the app's was registered before this view
  assert.deepEqual(v.threads.map((x) => [x.n, x.title, x.origin, x.parent && x.parent.n]), [
    [1, 'From the app', '', null],
    [2, '', 'typed in the IDE', null],
    [3, 'Side question', 'opened by the session', 2],
  ]);
  assert.equal(v.threads[2].titleByAI, true);
  // not persisted: the registry still has only the app's thread, and a second view numbers the same
  assert.deepEqual(at.threads(SID).map((x) => x.n), [1]);
  assert.deepEqual(at.view(SID).threads.map((x) => x.n), [1, 2, 3]);
  at.view(SID, { persist: true });
  assert.deepEqual(at.threads(SID).map((x) => [x.n, x.key ? x.key.split(':')[0] : null]), [[1, null], [2, 'ide'], [3, 'new']]);
});

test('a word from the config\'s newWords opens a thread the way new does', (t) => {
  const { at } = setup(t, [
    T.user('u0', 'typed straight in the IDE'),
    T.assistant('a0', [T.text('In the IDE thread.\n[Q another · Side question]\nBump the version too?')]),
  ], { config: { newWords: ['another'] } });
  assert.deepEqual(at.view(SID).threads.map((x) => [x.n, x.title, x.origin]), [
    [1, '', 'typed in the IDE'],
    [2, 'Side question', 'opened by the session'],
  ]);
});

test('a title the session gives wins over the old one, unless the person renamed it later', (t) => {
  const { at, file } = setup(t, []);
  at.deliverSync(SID, 'vague');
  writeTranscript(file, [T.assistant('a1', [T.text('[Q1 → Login timeout on mobile]')], { timestamp: new Date(Date.now() - 60000).toISOString() })], { append: true });
  assert.deepEqual([at.view(SID).threads[0].title, at.view(SID).threads[0].titleByAI], ['Login timeout on mobile', true]);
  at.rename(SID, 1, 'Mine', { by: 'person' });
  assert.deepEqual([at.view(SID).threads[0].title, at.view(SID).threads[0].titleBy], ['Mine', 'person']);
});

test('a locked thread comes out with locked: true, and the session writing in it, marks included, keeps it locked', (t) => {
  const { at, file } = setup(t, []);
  at.deliverSync(SID, 'May I push?');
  assert.deepEqual([at.view(SID).threads[0].locked, at.view(SID).threads[0].lockedAt, at.view(SID).threads[0].lockedBy], [false, null, null]);
  at.lock(SID, 1, { by: 'Ana' });
  const got = at.claim(SID);
  writeTranscript(file, [
    T.rewake('u1', 's', at.formatDelivery(SID, got, { instruct: false })),
    T.assistant('a1', [T.text('[Q1 → Push v1.2]\nWaiting for your go.\n[Q new · Bump the version too?]\nShould I?')]),
  ], { append: true });
  const v = at.view(SID, { persist: true });
  const q1 = v.threads.find((x) => x.n === 1);
  assert.deepEqual([q1.locked, q1.lockedBy, typeof q1.lockedAt, q1.status, q1.state, q1.title], [true, 'Ana', 'string', 'open', 'waiting', 'Push v1.2']);
  assert.equal(v.threads.find((x) => x.n === 2).locked, false, 'the thread the session opened from it is not locked');
  assert.equal(at.thread(SID, 1).locked, true, 'persist keeps the lock');
  at.unlock(SID, 1);
  assert.deepEqual([at.view(SID).threads[0].locked, at.view(SID).threads[0].lockedAt, at.view(SID).threads[0].lockedBy], [false, null, null]);
});

test("the person's message sits after the reply it was not there for (ordered by delivery)", (t) => {
  const T0 = Date.parse('2026-11-14T05:00:00.000Z');
  const when = (dt) => new Date(T0 + dt).toISOString();
  let clock = T0;
  const { at, file } = setup(t, [], { now: () => clock });
  at.deliverSync(SID, 'm1');
  clock += 1000;
  const b1 = at.claim(SID);
  writeTranscript(file, [T.rewake('u1', 's', at.formatDelivery(SID, b1, { instruct: false }), { timestamp: when(1100) })], { append: true });
  clock += 1000;
  at.deliverSync(SID, 'm2', { thread: 1 }); // written while the session was answering m1
  writeTranscript(file, [T.assistant('a1', [T.text('answer to m1')], { timestamp: when(3000) })], { append: true });
  clock += 2000;
  at.claim(SID);
  const msgs = at.view(SID).threads[0].messages;
  assert.deepEqual(msgs.map((m) => [m.text, m.state]), [['m1', 'read'], ['answer to m1', undefined], ['m2', 'delivered']]);
  assert.equal(msgs[2].at, when(2000)); // shown with the time it was written
});

test('an ask opened by the session shows its message, with type, red flag and release key', (t) => {
  const { at } = setup(t, []);
  at.openThread(SID, { title: 'Push?', text: 'May I push?', by: 'session', type: 'authorization', alert: true, release: 'git' });
  const th = at.view(SID).threads[0];
  assert.deepEqual([th.origin, th.type, th.alert, th.release, th.state], ['opened by the session', 'authorization', true, 'git', 'waiting']);
  assert.deepEqual(th.messages.map((m) => [m.from, m.text]), [['other', 'May I push?']]);
});

test('a batch that reached the session some other way still shows from the transcript', (t) => {
  const { at } = setup(t, [
    T.rewake('u1', 'relay: start prompt', 'Instructions...\n\n[Q1 · Request] Build the thing'),
    T.assistant('a1', [T.text('Building.')]),
  ]);
  const th = at.view(SID).threads[0];
  assert.deepEqual(th.messages.map((m) => [m.from, m.text]), [['me', 'Build the thing'], ['other', 'Building.']]);
});

test('a message sent after an interrupted turn: the thread is stuck, with the notice, until a line is typed in the IDE', (t) => {
  const { at, file } = setup(t, [
    T.user('u1', 'fix the chicken', { timestamp: '2026-12-19T01:00:00.000Z' }),
    T.user('u2', [T.text('[Request interrupted by user]')], { timestamp: '2026-12-19T01:00:05.000Z' }),
  ]);
  assert.equal(at.view(SID).session.stuck, false, 'nothing sent since the cut: nothing stuck');
  at.deliverSync(SID, 'DEVE: do it now');
  const got = at.claim(SID, { via: 'wake' });
  writeTranscript(file, [
    T.rewake('u3', 's', at.formatDelivery(SID, got, { instruct: false }), { timestamp: new Date().toISOString() }),
    T.assistant('a1', [T.text('I can do it, shall I?')]),
  ], { append: true });
  const v = at.view(SID);
  assert.deepEqual([v.threads[0].stuck, v.threads[0].notice, v.session.stuck, v.session.interruptedAt, v.session.stuckAt],
    [true, 'The session is stuck after an interrupted turn: type a line in the IDE to unstick it.', true, '2026-12-19T01:00:05.000Z', '2026-12-19T01:00:05.000Z']);
  assert.equal(at.view(SID, { labels: { stuck: 'Travada' } }).threads[0].notice, 'Travada');
  writeTranscript(file, [T.user('u4', 'go ahead'), T.assistant('a2', [T.text('Done')])], { append: true });
  const after = at.view(SID);
  assert.deepEqual([after.threads[0].stuck, after.threads[0].notice, after.session.stuck, after.session.interruptedAt], [false, '', false, null]);
});

test('a message held in the inbox of a stuck session (onStuck: hold) is queued and its thread stuck', (t) => {
  const { at } = setup(t, [
    T.user('u1', 'fix the chicken', { timestamp: '2026-12-19T01:00:00.000Z' }),
    T.user('u2', [T.text('[Request interrupted by user]')], { timestamp: '2026-12-19T01:00:05.000Z', entrypoint: 'claude-vscode' }),
  ], { config: { onStuck: 'hold' } });
  at.deliverSync(SID, 'DEVE: do it now');
  const th = at.view(SID).threads.find((x) => x.messages.some((m) => m.text === 'DEVE: do it now'));
  assert.deepEqual([th.state, th.stuck, th.messages.at(-1).state], ['queued', true, 'queued']);
});

test('a cut in a run through the SDK leaves nothing stuck', (t) => {
  const { at } = setup(t, [
    T.user('u1', 'fix the chicken', { timestamp: '2026-12-19T01:00:00.000Z' }),
    T.user('u2', [T.text('[Request interrupted by user]')], { timestamp: '2026-12-19T01:00:05.000Z', entrypoint: 'sdk-cli' }),
  ]);
  at.deliverSync(SID, 'do it now');
  const v = at.view(SID);
  assert.deepEqual([v.session.stuck, v.session.stuckAt, v.session.interruptedAt, v.threads.some((x) => x.stuck)], [false, null, '2026-12-19T01:00:05.000Z', false]);
});

test('an interrupted turn + a message from the app, run as a turn of the person\'s own: it is theirs, once, and nothing is stuck', (t) => {
  const { at, file } = setup(t, [
    T.rewake('u1', 's', '[Q1 · chicken] fix the chicken', { timestamp: '2026-12-19T01:00:00.000Z' }),
    T.user('u2', [T.text('[Request interrupted by user]')], { timestamp: '2026-12-19T01:00:05.000Z', entrypoint: 'claude-vscode' }),
  ], { config: { onStuck: 'hold', instructions: false } });
  const a = at.deliverSync(SID, 'DEVE: do it now', { thread: 1, title: 'chicken' });
  const later = at.deliverSync(SID, 'and the rice', { thread: 1 });
  assert.equal(at.view(SID).session.stuck, true);
  // the app hands the first one over as the prompt of a headless turn, then claims what it saw arrive
  const batch = at.pending(SID).filter((m) => m.id === a.id);
  const prompt = at.formatDelivery(SID, batch);
  assert.equal(prompt, '[Q1 · chicken] DEVE: do it now');
  writeTranscript(file, [T.user('u3', prompt, { entrypoint: 'sdk-cli' }), T.assistant('a1', [T.text('Done.')])], { append: true });
  assert.deepEqual(at.claim(SID, { via: 'turn', ids: [a.id] }).map((m) => [m.id, m.via]), [[a.id, 'turn']]);
  assert.deepEqual(at.pending(SID).map((m) => m.id), [later.id], 'the one it did not hand over still waits');
  const v = at.view(SID);
  assert.deepEqual([v.session.stuck, v.session.interruptedAt], [false, null]);
  assert.deepEqual(v.threads[0].messages.map((m) => [m.from, m.text, m.state]), [
    ['me', 'fix the chicken', 'read'], ['me', 'DEVE: do it now', 'read'], ['other', 'Done.', undefined], ['me', 'and the rice', 'queued'],
  ]);
});

test('a footer, or a notice after the message, does not show the message twice', (t) => {
  const { at, file } = setup(t, null, { config: { instructions: false } });
  at.deliverSync(SID, 'first question', { footer: 'Reply in the app.' });
  at.notice(SID, 'CI is slow today');
  const got = at.claim(SID, { via: 'wake' });
  const text = at.formatDelivery(SID, got);
  assert.equal(text, '[Q1 · first question] first question\n\nCI is slow today\n\nReply in the app.');
  writeTranscript(file, [T.rewake('u1', 's', text), T.assistant('a1', [T.text('answer')])]);
  assert.deepEqual(at.view(SID).threads[0].messages.map((m) => [m.from, m.text]), [['me', 'first question'], ['other', 'answer']]);
});
