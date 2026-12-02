/**
 * ASSOCIATION IS AN ASSIGNMENT PROBLEM, NOT A PER-ROW LOOKUP.
 *
 * A reading is a set of rows about a set of lessons, so the honest question is: which pairs can be true
 * *together*? We build the bipartite graph (rows x lesson heads) of pairs that do not contradict each
 * other, then reason about the set of maximum matchings:
 *
 *   - an edge is POSSIBLE  if it belongs to some maximum matching;
 *   - a row is SETTLED     if exactly one edge of it is possible (it can only ever describe that lesson);
 *   - a lesson is POSSIBLE-NAMED if some possible edge ends on it;
 *   - a lesson is UNLISTED only if NO possible edge ends on it.
 *
 * Two consequences the per-row matcher could not get: a slotless row is *eliminated* onto the remaining
 * lesson (order-independent, no guessing), and an ambiguous row protects every lesson it could describe
 * from being called absent. Two rows settled onto one lesson are kept as *contested*: both texts, no
 * silent winner, no non-injectivity.
 *
 * Exactness is bounded on purpose: past MAX_EDGES the answer is only the plain maximum matching
 * (settled = the matched edge, possible = matched endpoints) and `exact:false` is reported, so the
 * caller degrades to a conservative reading instead of a wrong claim.
 */

const MAX_EDGES = 1200;

function augment(adj, matchL, matchR, i, seen) {
  for (const j of adj[i] ?? []) {
    if (seen[j]) continue;
    seen[j] = true;
    if (matchR[j] === -1 || augment(adj, matchL, matchR, matchR[j], seen)) {
      matchL[i] = j;
      matchR[j] = i;
      return true;
    }
  }
  return false;
}

function maxMatching(adj, nRows, nViews, skipRow = -1, skipView = -1) {
  // skipView must be removed from EVERY row's list, not only the row being augmented: otherwise the
  // 'removed' lesson is still reachable by another row and every possibility test is inflated.
  const g = skipView < 0 ? adj : adj.map((list) => list.filter((j) => j !== skipView));
  const matchL = new Array(nRows).fill(-1);
  const matchR = new Array(nViews).fill(-1);
  let size = 0;
  for (let i = 0; i < nRows; i++) {
    if (i === skipRow) continue;
    const seen = new Array(nViews).fill(false);
    if (augment(g, matchL, matchR, i, seen)) size++;
  }
  return { size, matchL, matchR };
}

/**
 * @param {number} nRows
 * @param {number} nViews
 * @param {number[][]} adj  adj[i] = view indices row i may describe (already contradiction-free)
 * @param {number[][]} pin  pin[i] = [viewIndex] when a human/source statement already binds the row
 */
export function assign(nRows, nViews, adj, pin = []) {
  const freeRows = [];
  const pinned = new Map();
  for (let i = 0; i < nRows; i++) {
    if (pin[i] && pin[i].length) pinned.set(i, pin[i][0]);
    else freeRows.push(i);
  }
  const rest = adj.map((list, i) => (pinned.has(i) ? [] : list.filter((j) => ![...pinned.values()].includes(j))));
  const base = maxMatching(rest, nRows, nViews);
  const total = base.size + pinned.size;
  const pinnedViews = new Set(pinned.values());
  const edges = rest.reduce((n, l) => n + l.length, 0);
  const exact = edges <= MAX_EDGES;

  const possibleEdges = new Map(); // row -> Set(view)
  const possibleViews = new Set(pinned.values());
  const necessaryViews = new Set(pinned.values());
  for (const [i, j] of pinned) { possibleEdges.set(i, new Set([j])); possibleViews.add(j); }

  if (exact) {
    for (let i = 0; i < nRows; i++) {
      if (pinned.has(i)) continue;
      const set = new Set();
      for (const j of rest[i]) {
        if (pinnedViews.has(j)) continue;
        const m = maxMatching(rest, nRows, nViews, i, j);
        if (m.size + pinned.size + 1 === total) set.add(j);
      }
      possibleEdges.set(i, set);
      for (const j of set) possibleViews.add(j);
    }
  } else {
    // Conservative degradation: only the matched edges are claimed, and nothing is called absent
    // purely because the proof was truncated.
    for (let i = 0; i < nRows; i++) {
      if (pinned.has(i)) continue;
      possibleEdges.set(i, base.matchL[i] >= 0 ? new Set([base.matchL[i]]) : new Set());
    }
    for (let j = 0; j < nViews; j++) if (base.matchR[j] >= 0) possibleViews.add(j);
  }

  // A lesson is NECESSARILY named when every maximum matching saturates it. Two contending rows can
  // leave *which* text open while still proving that the lesson is listed at all. That is a stronger
  // and more useful statement than "possible", and it is still not a guess.
  if (exact) {
    for (let j = 0; j < nViews; j++) {
      if (pinnedViews.has(j)) continue;
      const m = maxMatching(rest, nRows, nViews, -1, j);
      if (m.size < base.size) necessaryViews.add(j);
    }
  } else {
    for (let j = 0; j < nViews; j++) if (base.matchR[j] >= 0) necessaryViews.add(j);
  }

  return {
    exact, total, possibleEdges, possibleViews, necessaryViews,
    rowPossible: (i) => [...(possibleEdges.get(i) ?? [])],
    rowSettled: (i) => ((possibleEdges.get(i) ?? new Set()).size === 1 ? [...possibleEdges.get(i)][0] : -1),
    viewPossible: (j) => possibleViews.has(j),
    viewNecessary: (j) => necessaryViews.has(j),
  };
}
