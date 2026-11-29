/**
 * Helpers for sn-plugin-lib element accessors. Elements come back as native
 * accessors: read them once into a plain JSON clone, then recycle() the
 * native side (native-side cache — leaking them slows the host down).
 * Accessor uuids are regenerated on every read: never an element identity —
 * numInPage is.
 */

/** Plain JSON clone of an element accessor (null if it can't be read). */
export function plain(el) {
  if (!el) {
    return null;
  }
  try {
    return JSON.parse(JSON.stringify(el));
  } catch (_) {
    return null;
  }
}

/** Release an element accessor's native side (no-op on plain objects). */
export function recycle(el) {
  try {
    if (el && typeof el.recycle === 'function') {
      el.recycle();
    }
  } catch (_) {}
}

/** recycle() every accessor of a list. */
export function recycleAll(els) {
  for (const el of els || []) {
    recycle(el);
  }
}
