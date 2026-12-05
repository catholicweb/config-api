// ⚠️⚠️⚠️ CRITICAL INTER-DEPENDENCY WARNING ⚠️⚠️⚠️
//
// MIRRORED FILE. Everything after this comment block MUST stay byte-for-byte
// identical in BOTH repos (the editor computes ops, the server applies them):
//   editor     https://github.com/catholicweb/editor/blob/main/docs/.vitepress/theme/lib/patch.js      ("diff" half)
//   config-api https://github.com/catholicweb/config-api/blob/main/src/patch.js                         ("apply" half)
//
// A divergence silently corrupts concurrent saves (id addressing, op ordering
// or value shape stop agreeing) and nothing fails loudly at runtime.
//
// RULES for ANY change, by a human or an AI tool:
//   1. Change BOTH files in the same piece of work: the same branch name in
//      both repos, one PR each, merged together. Never touch just one side.
//   2. If a tool rewrites whole files (e.g. the GitHub API), re-read the other
//      repo's file afterwards and compare it; do not trust a retyped copy.
//   3. Run `npm test`: tests/parity.test.js compares this file with the other
//      one (sibling clone, else the same-named branch, else main). It FAILS,
//      never skips, when the counterpart can't be read; PARITY_SKIP=1 is the
//      only deliberate opt-out.
//   4. config-api deploys on every push to main WITHOUT running tests, so the
//      check above is the only gate: run it before merging.
//
// Same pattern as codec.js (see ../CLAUDE.md for the cross-repo picture).
//
// The shared convention is 100% data-guided (no schema needed on the server):
//   A "keyed" array is an array whose every item is a plain object carrying a
//   non-empty string `id`. Keyed arrays are diffed/addressed by that stable
//   id, so per-field edits survive concurrent saves (last-edit-wins) and a
//   concurrent removal never resurrects an item.
//   ANY OTHER array (scalars, or objects lacking an id) is "keyless" and is
//   replaced wholesale on any change.
//
// The schema's hidden `id` default (see schema.js ID_KEY / injectUuid)
// guarantees every object-list and block-list in an edited config is keyed, so
// per-field granularity holds where it matters; scalar lists stay keyless.
//
// ID_KEY here MUST equal ID_KEY in editor docs/.vitepress/theme/lib/schema.js.
//
// Op vocabulary (a `path` is an array of string keys and/or `{ id }` segments):
//   - set    { op:'set',    path, value }        absolute-assign at `path`
//   - remove { op:'remove', path }               delete object key, or (when the
//                                                last segment is `{ id }`) remove
//                                                that keyed list item; no-op if absent
//   - listAdd    { op:'listAdd',    path, id, index, value }  insert a new keyed item
//   - listReorder{ op:'listReorder', path, ids }              set the list's id order
//
// Values are ABSOLUTE (the server applies them onto its *current* stored doc),
// so per-field edits are truly last-edit-wins even when the patch was computed
// from stale data.
//
// `diff` is pure and synchronous; `applyPatch` mutates `doc` in place and is
// kept well under 5 ms on ~100 KB docs (a WeakMap id→index cache makes
// repeated {id} segments O(1) rather than O(n)).
export const ID_KEY = 'id';

function isPlainObject(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

function isIdSegment(seg) {
  return isPlainObject(seg) && typeof seg[ID_KEY] === 'string';
}

// A plain key segment must be a string and never `__proto__` (assigning it would
// swap the node's prototype instead of creating a key, and silently "succeed").
function isSafeKey(seg) {
  return typeof seg === 'string' && seg !== '__proto__';
}

// A path is valid when it is non-empty and every segment is a safe string key
// or an `{ id }` segment. Numbers/arrays/objects-without-id would otherwise be
// coerced into junk keys such as "[object Object]".
function isValidPath(path) {
  if (!Array.isArray(path) || path.length === 0) return false;
  for (const seg of path) {
    if (!isIdSegment(seg) && !isSafeKey(seg)) return false;
  }
  return true;
}

function genUuid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  // Fallback for environments without crypto.randomUUID.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// An array is KEYED when every item is a plain object with a non-empty string
// `id`. Empty arrays are NOT keyed (treated as keyless) so a scalar list that
// starts empty and gains plain values (e.g. [] -> ["a","b"]) diffs as a
// wholesale `set` instead of wrapping each scalar into { id, value }. A
// genuinely keyed array paired with an empty one still routes to diffKeyedArray,
// because at least one side then has real id-bearing items.
export function isKeyedArray(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return false;
  for (const item of arr) {
    if (!isPlainObject(item) || typeof item[ID_KEY] !== 'string' || item[ID_KEY].length === 0) {
      return false;
    }
  }
  return true;
}

function deepClone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    if (ak.length !== bk.length) return false;
    for (const k of ak) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// diff (pure)
// ---------------------------------------------------------------------------

export function diff(baseline, current) {
  const ops = [];
  diffNode(baseline ?? {}, current ?? {}, [], ops);
  return ops;
}

// Coarse JSON kind of a value: 'array' | 'object' | 'scalar'.
function kindOf(v) {
  return Array.isArray(v) ? 'array' : isPlainObject(v) ? 'object' : 'scalar';
}

// null / undefined / '' / [] / {}: "nothing there". Swapping one empty-ish value
// for another is deliberately NOT a change (e.g. '' vs [] for an empty list
// field), otherwise the editor would stay dirty forever.
function isEmptyish(v) {
  if (v === null || v === undefined || v === '') return true;
  if (Array.isArray(v)) return v.length === 0;
  if (isPlainObject(v)) return Object.keys(v).length === 0;
  return false;
}

function sameOrder(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function diffNode(base, cur, path, ops) {
  // A kind change the structural branches below cannot express: container ->
  // scalar (object -> null would otherwise just empty the object to {}, and
  // array -> null to []), or array <-> object. Replace the value wholesale.
  // scalar -> container keeps going through the per-field / per-item path.
  const bKind = kindOf(base);
  const cKind = kindOf(cur);
  if (bKind !== cKind && (cKind === 'scalar' || bKind !== 'scalar')) {
    if (!(isEmptyish(base) && isEmptyish(cur))) {
      ops.push({ op: 'set', path, value: deepClone(cur) });
    }
    return;
  }
  const bArr = Array.isArray(base);
  const cArr = Array.isArray(cur);
  if (bArr || cArr) {
    // Only pass a REAL array through; a non-null, non-array leftover (a
    // stray string/number from an older, differently-shaped config) must
    // not reach diffArray as-is — e.g. Object.keys()/for...of on a string
    // silently iterates its characters as if they were array items.
    diffArray(bArr ? base : [], cArr ? cur : [], path, ops);
    return;
  }
  const bObj = isPlainObject(base);
  const cObj = isPlainObject(cur);
  if (bObj || cObj) {
    diffObject(bObj ? base : {}, cObj ? cur : {}, path, ops);
    return;
  }
  // scalar leaf
  if (!deepEqual(base, cur)) {
    ops.push({ op: 'set', path, value: deepClone(cur) });
  }
}

function diffObject(base, cur, path, ops) {
  const keys = new Set([...Object.keys(base), ...Object.keys(cur)]);
  for (const k of keys) {
    const inB = Object.prototype.hasOwnProperty.call(base, k);
    const inC = Object.prototype.hasOwnProperty.call(cur, k);
    if (inB && inC) {
      diffNode(base[k], cur[k], path.concat(k), ops);
    } else if (inB) {
      // key dropped in current -> delete it server-side
      ops.push({ op: 'remove', path: path.concat(k) });
    } else {
      ops.push({ op: 'set', path: path.concat(k), value: deepClone(cur[k]) });
    }
  }
}

function diffArray(base, cur, path, ops) {
  const baseKeyed = isKeyedArray(base);
  const curKeyed = isKeyedArray(cur);
  if (!baseKeyed && !curKeyed) {
    if (!deepEqual(base, cur)) {
      ops.push({ op: 'set', path, value: deepClone(cur) });
    }
    return;
  }
  diffKeyedArray(base, cur, path, ops);
}

function diffKeyedArray(base, cur, path, ops) {
  const hasId = (item) =>
    isPlainObject(item) && typeof item[ID_KEY] === 'string' && item[ID_KEY].length > 0;

  const bMap = new Map();
  for (const item of base) {
    if (hasId(item)) bMap.set(item[ID_KEY], item);
  }
  const baseOrder = base.filter(hasId).map((item) => item[ID_KEY]);
  const inCurIds = new Set();
  for (const item of cur) {
    if (hasId(item)) inCurIds.add(item[ID_KEY]);
  }

  // 1. Removals FIRST. A listAdd's `index` is the position in the NEW list, so
  //    it only lands correctly once the removed items are already gone;
  //    otherwise "remove the first item + append one" inserts the new item
  //    before the last survivors.
  for (const uuid of bMap.keys()) {
    if (!inCurIds.has(uuid)) ops.push({ op: 'remove', path: path.concat({ [ID_KEY]: uuid }) });
  }

  // 2. Survivors recurse per field; new items become listAdd. An item whose id
  //    was already used earlier in `cur` (duplicate id, e.g. from a careless
  //    clone) is treated as new and gets a fresh id, instead of being re-added
  //    with the SAME id on every save.
  const curIds = [];
  const seen = new Set();
  for (let i = 0; i < cur.length; i++) {
    const item = cur[i];
    let uuid = hasId(item) ? item[ID_KEY] : '';
    const bItem = uuid && !seen.has(uuid) ? bMap.get(uuid) : undefined;
    if (bItem !== undefined) {
      // existing item -> recurse per-field at {...path, {id}}
      diffNode(bItem, item, path.concat({ [ID_KEY]: uuid }), ops);
    } else {
      // new item (assign a uuid if it lacks one or reuses one; the op's value
      // carries it, and the editor adopts the server's merged config back, so
      // it self-heals).
      if (!uuid || seen.has(uuid)) uuid = genUuid();
      const value = isPlainObject(item) ? { ...item, [ID_KEY]: uuid } : { [ID_KEY]: uuid, value: item };
      ops.push({ op: 'listAdd', path, id: uuid, index: i, value: deepClone(value) });
    }
    seen.add(uuid);
    curIds.push(uuid);
  }

  // 3. Emit a reorder only when the resulting uuid order can't be reached by the
  //    ops above (survivors were moved, or an insert happens mid-list). Pure
  //    tail appends (survivors keep relative order, new uuids at the end) need
  //    no reorder.
  const inCur = new Set(curIds);
  const expected = [];
  const placed = new Set();
  for (const u of baseOrder) {
    if (inCur.has(u) && !placed.has(u)) {
      expected.push(u); // survivors in base order
      placed.add(u);
    }
  }
  for (const u of curIds) {
    if (!placed.has(u)) {
      expected.push(u); // new uuids in cur order
      placed.add(u);
    }
  }
  if (curIds.length > 1 && !sameOrder(curIds, expected)) {
    ops.push({ op: 'listReorder', path, ids: curIds.slice() });
  }
}

// ---------------------------------------------------------------------------
// applyPatch (mutates doc in place; sub-5ms)
// ---------------------------------------------------------------------------

export function applyPatch(doc, ops) {
  let skipped = 0;
  for (const op of ops || []) {
    if (!applyOp(doc, op)) skipped++;
  }
  return { data: doc, skipped };
}

function applyOp(root, op) {
  if (!op || typeof op !== 'object') return false;
  switch (op.op) {
    case 'set':
      return applySet(root, op.path, op.value);
    case 'remove':
      return applyRemove(root, op.path);
    case 'listAdd':
      return applyListAdd(root, op.path, op.id, op.index, op.value);
    case 'listReorder':
      return applyListReorder(root, op.path, op.ids);
    default:
      return false;
  }
}

// Resolve every segment before the last, returning the container (`node`) that
// holds the final segment. `create` controls whether a missing OR unusable
// (null, wrong type — e.g. a legacy field that predates this nesting)
// intermediate is auto-built (`true` for set/listAdd, so a wholesale
// set/add can build the doc as it goes, the same way a genuinely absent key
// would be built). Whether a rebuilt segment becomes `{}` or `[]` is decided
// by what the *next* segment needs: an `{ id }` segment always addresses an
// array, so the container just before it must be an array, not an object.
// `{ id }` segments themselves are always resolved strictly regardless of
// `create`: if the item is absent (removed concurrently) the resolve fails
// and the op becomes a no-op — last-edit-wins, never resurrects.
function resolveToParent(root, path, create) {
  if (!isValidPath(path)) return null;
  let node = root;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    if (isIdSegment(seg)) {
      if (!Array.isArray(node)) return null;
      const idx = indexById(node, seg[ID_KEY]);
      if (idx === -1) return null;
      node = node[idx];
    } else {
      if (!isPlainObject(node)) return null;
      const wantArray = isIdSegment(path[i + 1]);
      const existing = Object.prototype.hasOwnProperty.call(node, seg) ? node[seg] : undefined;
      const usable = wantArray ? Array.isArray(existing) : isPlainObject(existing);
      if (!usable) {
        if (!create) return null;
        node[seg] = wantArray ? [] : {};
      }
      node = node[seg];
    }
  }
  const last = path[path.length - 1];
  if (isIdSegment(last)) {
    if (!Array.isArray(node)) return null;
    return { node, lastUuid: last[ID_KEY] };
  }
  if (!isPlainObject(node)) return null;
  return { node, lastKey: last };
}

// id -> index cache keyed by array identity, so repeated {id} segments and
// list ops are O(1). Invalidated whenever an array is structurally mutated.
const idIndexCache = new WeakMap();
function indexById(arr, id) {
  let map = idIndexCache.get(arr);
  if (!map) {
    map = new Map();
    for (let i = 0; i < arr.length; i++) {
      const u = arr[i] && arr[i][ID_KEY];
      if (typeof u === 'string') map.set(u, i);
    }
    idIndexCache.set(arr, map);
  }
  const idx = map.get(id);
  return idx === undefined ? -1 : idx;
}

function applySet(root, path, value) {
  const p = resolveToParent(root, path, true);
  if (!p) return false;
  // Never keep a reference to the op's own value: the same op object may be
  // applied to more than one doc (e.g. a validation copy, then the real one).
  value = deepClone(value);
  if (p.lastUuid !== undefined) {
    // A keyed item must stay a plain object and keep its identity, otherwise
    // the id -> index cache (and every later {id} segment) would go stale.
    if (!isPlainObject(value)) return false;
    const idx = indexById(p.node, p.lastUuid);
    if (idx === -1) return false;
    if (value[ID_KEY] !== p.lastUuid) value[ID_KEY] = p.lastUuid;
    p.node[idx] = value;
    idIndexCache.delete(p.node);
    return true;
  }
  p.node[p.lastKey] = value;
  return true;
}

function applyRemove(root, path) {
  const p = resolveToParent(root, path, false);
  if (!p) return false;
  if (p.lastUuid !== undefined) {
    const idx = indexById(p.node, p.lastUuid);
    if (idx === -1) return false;
    p.node.splice(idx, 1);
    idIndexCache.delete(p.node);
    return true;
  }
  if (!Object.prototype.hasOwnProperty.call(p.node, p.lastKey)) return false;
  delete p.node[p.lastKey];
  return true;
}

function applyListAdd(root, path, id, index, value) {
  // create=true: a listAdd's whole point is to add to a list, so a missing
  // parent object (site hasn't been fully backfilled yet) should be built,
  // same as applySet does. Id-segments inside the path are still resolved
  // strictly by resolveToParent regardless of this flag, so this can never
  // resurrect a concurrently-removed keyed item — only plain object
  // containers get auto-created.
  // Work on a private copy (never alias/mutate the op) and settle the item's id
  // up front, so a malformed op can't create parents or insert an id-less item.
  value = deepClone(value);
  if (!isPlainObject(value)) value = { [ID_KEY]: id, value };
  if (typeof value[ID_KEY] !== 'string' || value[ID_KEY] === '') value[ID_KEY] = id;
  if (typeof value[ID_KEY] !== 'string' || value[ID_KEY] === '') return false;
  const p = resolveToParent(root, path, true);
  if (!p || p.lastUuid !== undefined) return false;
  let arr = p.node[p.lastKey];
  if (!Array.isArray(arr)) {
    // The field is absent, null, or otherwise not yet a real array (e.g. an
    // older config saved before this list field existed). A listAdd's job is
    // to add an item to *a* list, so treat "not an array yet" as "empty
    // list" and initialize it, rather than silently dropping the op — that
    // silent drop is what makes newly-added items vanish after a save whose
    // target list was empty/missing/malformed.
    arr = [];
    p.node[p.lastKey] = arr;
  }
  // Idempotent: a replayed listAdd (lost response, overlapping autosave/flush)
  // must not insert a second item with the same id, nor overwrite later edits.
  if (indexById(arr, value[ID_KEY]) !== -1) return false;
  const pos =
    typeof index === 'number' && index >= 0 && index <= arr.length ? Math.floor(index) : arr.length;
  arr.splice(pos, 0, value);
  idIndexCache.delete(arr);
  return true;
}

function applyListReorder(root, path, uuids) {
  const p = resolveToParent(root, path, false);
  if (!p || p.lastUuid !== undefined) return false;
  const arr = p.node[p.lastKey];
  if (!Array.isArray(arr) || !Array.isArray(uuids)) return false;
  const byUuid = new Map();
  for (const el of arr) {
    if (isPlainObject(el) && typeof el[ID_KEY] === 'string') byUuid.set(el[ID_KEY], el);
  }
  const rebuilt = [];
  for (const u of uuids) {
    if (byUuid.has(u)) {
      rebuilt.push(byUuid.get(u));
      byUuid.delete(u);
    }
  }
  // Preserve items not named in the order (concurrent adds are never dropped).
  for (const el of arr) {
    if (isPlainObject(el) && typeof el[ID_KEY] === 'string' && byUuid.has(el[ID_KEY])) {
      rebuilt.push(el);
      byUuid.delete(el[ID_KEY]);
    }
  }
  arr.length = 0;
  for (const el of rebuilt) arr.push(el);
  idIndexCache.delete(arr);
  return true;
}