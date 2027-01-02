// Undo for what the owner did to the names and the lines of a meeting: naming,
// joining and refusing speakers, moving a line, and checking or typing one.
//
// Kept in the memory of the hub only, for as long as it runs. What changes in
// the voice library (data/people) is kept by the engine in ITS memory
// (people.py, keep() and put_back()): a copy of a voiceprint is never written
// anywhere, and deleting a person forgets every one of them.

const MOST = 30;   // steps for each meeting

function createUndo({ store, mutate, call, libraryRev, changed }) {
  const steps = new Map();   // meeting id -> [{ kind, what, at, redo, ... }]
  let chain = Promise.resolve();
  // One at a time: a step remembers how things were before it.
  const inTurn = (run) => {
    const mine = chain.then(run);
    chain = mine.catch(() => {});
    return mine;
  };
  const of = (id) => steps.get(id) || [];
  const push = (id, step) => steps.set(id, [...of(id), { at: Date.now(), ...step }].slice(-MOST));
  const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  // Everything naming and joining may change on the meeting.
  const labelsOf = (m) => ({
    clusters: copy(m.clusters),
    lines: (m.segments || []).map((s) => [s.id, s.cluster, s.moved, s.unsure, s.mine]),
    turns: (m.turns || []).map((t) => t.cluster),
    labelledAt: m.v2 && m.v2.labelledAt,
  });

  // Run a change of the speakers so that it can be taken back. `dir` is the
  // meeting's audio folder when the change reaches the voice library.
  // `cuts`: the change makes other lines (give.js), so the lines are kept whole.
  function labels(id, { what, redo, dir, cuts }, run) {
    return inTurn(async () => {
      const meeting = store.get(id) || {};
      const before = labelsOf(meeting);
      if (cuts) before.whole = { segments: copy(meeting.segments), turns: copy(meeting.turns), silences: copy(meeting.silences), mutes: copy(meeting.mutes) };
      let kept = null;
      // An engine that cannot keep it does not stop the owner: only the undo is missing.
      if (dir) { try { kept = await call('POST', '/undo/keep', { dir }); } catch { kept = null; } }
      const result = await run();
      if (!dir || kept) push(id, { kind: 'labels', what, redo, before, dir, token: kept && kept.token, revBefore: kept && kept.rev, revAfter: dir ? libraryRev() : null });
      else steps.delete(id);
      return result;
    });
  }

  function line(id, segmentId, { what, redo }, run) {
    return inTurn(async () => {
      const seg = ((store.get(id) || {}).segments || []).find((s) => s.id === segmentId);
      const before = copy(seg && seg.review);
      const result = await run();
      push(id, { kind: 'line', what, redo, segmentId, before });
      return result;
    });
  }

  const back = (id) => inTurn(async () => {
    const step = of(id).at(-1);
    if (!step) throw Object.assign(new Error('There is nothing to undo.'), { status: 409 });
    const drop = () => steps.set(id, of(id).slice(0, -1));
    if (step.kind === 'line') {
      mutate(id, (m) => {
        const seg = (m.segments || []).find((s) => s.id === step.segmentId);
        if (!seg) return;
        if (step.before) seg.review = step.before;
        else delete seg.review;
      });
      drop();
      return step;
    }
    if (step.token) {
      if (libraryRev() !== step.revAfter) {
        // Possible again after the change in the other meeting is undone?
        const other = [...steps].some(([key, list]) => key !== id && list.some((s) => s.revAfter === libraryRev()));
        if (!other) drop();
        throw Object.assign(new Error(other ? 'A name was changed in another meeting after this. Undo that one first.' : 'The people nottee knows have changed since, so this can no longer be undone.'), { status: 409 });
      }
      let answer;
      try {
        answer = await call('POST', '/undo/restore', { token: step.token, dir: step.dir, rev: step.revAfter });
      } catch (err) {
        drop();
        throw Object.assign(new Error('This can no longer be undone.'), { status: 409, cause: err });
      }
      // The library is as it was, under a new number: steps before this one
      // that waited for the old number go on with the new one.
      for (const list of steps.values()) for (const s of list) {
        if (s === step) continue;
        if (s.revAfter === step.revBefore) s.revAfter = answer.rev;
        if (s.revBefore === step.revBefore) s.revBefore = answer.rev;
      }
    }
    mutate(id, (m) => {
      const { before } = step;
      m.clusters = copy(before.clusters);
      // What was not there before the change must not stay.
      for (const [key, value] of Object.entries(before.whole || {})) { if (value === undefined) delete m[key]; else m[key] = copy(value); }
      const was = new Map(before.lines.map(([key, cluster, moved, unsure, mine]) => [key, { cluster, moved, unsure, mine }]));
      for (const seg of m.segments || []) {
        const old = was.get(seg.id);
        if (!old) continue;
        seg.cluster = old.cluster;
        if (old.mine) seg.mine = true;
        else delete seg.mine;
        if (old.moved) seg.moved = old.moved;
        else delete seg.moved;
        if (old.unsure) seg.unsure = true;
        else delete seg.unsure;
      }
      (m.turns || []).forEach((turn, i) => { if (before.turns[i] !== undefined) turn.cluster = before.turns[i]; });
      if (m.v2) {
        if (before.labelledAt) m.v2.labelledAt = before.labelledAt;
        else delete m.v2.labelledAt;
      }
      m.matchedRev = -1;
    });
    drop();
    if (changed) await changed(id);
    return step;
  });

  return {
    labels, line, back,
    view(id) { const step = of(id).at(-1); return step ? { what: step.what, at: step.at } : null; },
    // Other lines or speaker groups: nothing of before fits any more.
    forget(id) { steps.delete(id); },
    // A person was deleted, joined or renamed on the People page.
    forgetPeople() { for (const [id, list] of steps) if (list.some((s) => s.kind === 'labels')) steps.delete(id); },
  };
}

module.exports = { createUndo };
