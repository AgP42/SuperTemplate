/**
 * Display ↔ note coordinate spaces, and rect geometry (Chauvet firmware).
 *
 * A note is either A5X/A6X/Nomad (1404x1872) or Manta (1920x2560). A note of
 * the other format is scaled to fill the screen by ONE uniform factor.
 * Field-proven on a Manta (2026-11-25/29, A5X notes; the device reports
 * itself as "Nomad"):
 * - element READS (getElements/getElement: stroke bboxes, text-box rects)
 *   → DISPLAY space;
 * - lassoElements rect → NOTE space;
 * - insertText rect AND fontSize → NOTE space (a display rect landed 1.367x
 *   too far right, in a 1.367x larger font).
 * Unproven: the X/Y of getTitles — checked in both spaces.
 * ctx.toNote = {x, y} = note px per display px (1 on a native page).
 */

function scaleRect(r, s) {
  return {
    left: Math.round(r.left * s.x),
    top: Math.round(r.top * s.y),
    right: Math.round(r.right * s.x),
    bottom: Math.round(r.bottom * s.y),
  };
}

/** Convert a display-space rect into note space. */
export function toNoteRect(r, ctx) {
  return scaleRect(r, (ctx && ctx.toNote) || {x: 1, y: 1});
}

/**
 * Display-space rect → the space insertText/modifyElements expect. That is
 * note space on current firmware, display space on Chauvet before 3.30;
 * ctx.insertScale follows the learned lasso mode (HeadingAction).
 */
export function toInsertRect(r, ctx) {
  return scaleRect(r, (ctx && (ctx.insertScale || ctx.toNote)) || {x: 1, y: 1});
}

/** Display-space font size (px) → the insertText space (see toInsertRect). */
export function toInsertFont(size, ctx) {
  const s = (ctx && (ctx.insertScale || ctx.toNote)) || {x: 1, y: 1};
  return Math.max(1, Math.round(size * s.y));
}

/** True when two rects overlap (touching edges count as overlap). */
export function overlaps(a, b) {
  return !(
    b.left > a.right ||
    b.right < a.left ||
    b.top > a.bottom ||
    b.bottom < a.top
  );
}

/**
 * True when rect `r` (read back from the firmware, space not always proven)
 * overlaps the DISPLAY-space zone `zone` in display space or in note space.
 * On a native page both spaces are the same.
 */
export function overlapsEither(r, zone, ctx) {
  return overlaps(r, zone) || overlaps(r, toNoteRect(zone, ctx));
}
