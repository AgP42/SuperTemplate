import {PluginCommAPI, PluginFileAPI, PluginNoteAPI} from 'sn-plugin-lib';
import {resolveHeadingFontPath} from '../config';
import {classifyMarkup, styleForMarkup} from '../utils/markup';
import {looksLikeStamp} from '../utils/datetime';
import {toast} from '../utils/toast';
import {log} from '../utils/logger';
import {toInsertRect, toInsertFont, bothSpaces} from '../utils/space';

/**
 * Convert the page's title (handwriting or typed text) into a native
 * Supernote heading.
 *
 * Strategy (v0.13.5, user's spec): every stroke TOUCHING the printed title
 * box is title ink; the selection rect GROWS to contain those strokes
 * fully, and conversion is refused when the grown rect collides with other
 * writing. No ink in the box but a typed text box → that box is converted.
 *
 * Firmware rules this code is built on (all field-proven):
 * - Coordinate spaces (see src/utils/space.js): element reads are DISPLAY
 *   space; lassoElements and insertText (rect + font size) are NOTE space.
 *   They differ only on a note of the other format (A5X note on a
 *   Manta, or the reverse).
 * - lassoElements selects strokes by FULL containment, rejects rects
 *   exceeding the page (result:false).
 * - TEXT BOXES ignore containment and enter any overlapping selection →
 *   every text box in the selection is rescued (captured, temporarily
 *   file-deleted, re-inserted identically after the conversion).
 * - deleteLassoElements is a CUT (loads the ghost paste buffer) and does
 *   not persist — never used; file-level deleteElements + reloadFile is.
 * - setLassoTitle consumes the lasso (further lasso calls fail with 904).
 * - A loaded lasso COPY buffer is pasted into the page on EVERY lasso
 *   creation (Ratta-confirmed bug); pasted strokes get absorbed by a
 *   title created afterwards. Fixed on the Chauvet firmware; the end-pass
 *   paste-guard in runHeaderActions remains as a safety net.
 *
 * @param {{path:string,pageNum:number,pageSize:object,config:object,toNote:{x:number,y:number},titleBoxPage:object}} ctx
 * @returns {Promise<{converted:boolean, ocrText:string|null, strokeNums:number[], deleteHandwriting:boolean}>}
 */
export async function runHeadingAction(ctx) {
  const out = {
    converted: false,
    ocrText: null,
    strokeNums: [],
    deleteHandwriting: false,
    lassoConsumed: false,
    markupStyle: 0,
    selfDeleted: 0,
    intendedNums: [],
  };

  // ── 0. Idempotence: a heading already overlapping the title box means
  // the page is done — re-triggering must be a no-op. This is the ONLY
  // reliable signal: converted titles vanish from element enumeration
  // after save/reload and the lasso never reports titleNum, so re-runs
  // used to stack a second title element on the same strokes.
  try {
    const tRes = await PluginFileAPI.getTitles(ctx.path, [ctx.pageNum]);
    const titles = (tRes && Array.isArray(tRes.result) && tRes.result) || [];
    for (const t of titles) {
      let m = t;
      try {
        m = JSON.parse(JSON.stringify(t));
      } catch (_) {}
      // Telemetry: the exact shape of existing titles (esp. TEXT titles)
      // teaches us how to file-insert them — see insertTitleFileLevel.
      log(`title on page: ${JSON.stringify(m).slice(0, 300)}`);
      // Title.page is 0-based while getCurrentPageNum is 1-based on this
      // firmware (field dump: title.page 13 on ctx.pageNum 14) — accept
      // both bases.
      if (
        m &&
        m.X != null &&
        (m.page == null ||
          m.page === ctx.pageNum ||
          m.page === ctx.pageNum - 1)
      ) {
        const r = {
          left: m.X,
          top: m.Y,
          right: m.X + (m.width || 0),
          bottom: m.Y + (m.height || 0),
        };
        if (bothSpaces(ctx.titleBoxPage, ctx).some(z => rectsOverlap(r, z))) {
          log(
            `HEADING: existing title at ${JSON.stringify(r)} (style ${m.style}) — skipping (idempotent).`,
          );
          toast('SuperTemplate: this page already has its heading.');
          return out;
        }
      }
    }
    log(`getTitles: ${titles.length} title(s) on page, none in the title box.`);
  } catch (e) {
    log(`getTitles failed (continuing): ${e.message}`);
  }

  // ── 1. Find the title cluster from the page's own strokes ──────────────
  const cluster = await findTitleCluster(ctx);
  if (!cluster) {
    return out; // reason already logged
  }
  const fitted = cluster.rect;
  out.fittedRect = fitted; // for the end-guard title repair

  // fitted is the tight envelope of the title strokes, in DISPLAY coords
  // (the space element reads speak). On a scaled note (the other format)
  // the lasso rect must be converted to NOTE space — and the selection is
  // VERIFIED against the title strokes the scan found (see selectTitle).
  // Always verify against the strokes found on the box (bbox-less strokes
  // can't be listed, but must not disable the check for the others).
  const expected = Array.isArray(cluster.memberNums) ? cluster.memberNums : [];

  // ── 2. Select it (fitted rect ⇒ containment holds by construction) ────
  const picked = await selectTitle(
    ctx,
    fitted,
    expected,
    cluster.unboxed === 0,
    out,
  );
  if (!picked) {
    if (out.lassoFailure === 'mismatch') {
      log('HEADING: no lasso caught exactly the title — nothing converted.');
      toast('SuperTemplate: could not select the title exactly — no heading applied.');
    } else {
      log('HEADING: nothing selectable in the title box — skipping.');
      toast('SuperTemplate: title box is empty.');
    }
    return out;
  }
  const lassoRect = picked.rect;
  ctx.insertScale = insertScale(ctx); // follow the space the lasso just proved
  let lassoRes;

  try {
    let selection = picked.selection;
    if (out.strokeNums.length === 0) {
      // No ink in the box — but a typed title (e.g. left by a previous OCR
      // run) must still become a heading (user's spec 2026-07-14).
      return await headTypedTitle(ctx, out, selection);
    }

    // The END CONTRACT (verified in runHeaderActions after conversion):
    // the created heading must contain exactly these strokes. The scan's
    // members are the intent when trustworthy; the lasso selection is the
    // fallback (bbox-less strokes make the scan incomplete).
    out.intendedNums =
      Array.isArray(cluster.memberNums) &&
      cluster.memberNums.length > 0 &&
      cluster.unboxed === 0
        ? cluster.memberNums.slice()
        : out.strokeNums.slice();

    // ── 3. Rescue EVERY text box out of the selection ────────────────────
    // Rescue re-inserts each box from its READ rect and font; on a scaled
    // note the read space of text boxes is unproven, so a re-insert could
    // move/resize the user's text. Refuse instead of guessing.
    if (selection.boxes.length > 0 && ctx.foreign) {
      log(
        `HEADING: ${selection.boxes.length} text box(es) in the title selection on a scaled note — rescue unsupported, nothing converted.`,
      );
      toast('SuperTemplate: a text box touches the title — no heading applied on this note format.');
      return out;
    }
    if (selection.boxes.length > 0) {
      log(
        `HEADING: rescuing ${selection.boxes.length} text box(es) out of the selection (nums ${JSON.stringify(selection.boxes.map(b => b.num))}).`,
      );
      try {
        await PluginCommAPI.setLassoBoxState(2);
      } catch (_) {}
      const delRes = await PluginFileAPI.deleteElements(
        ctx.path,
        ctx.pageNum,
        selection.boxes.map(b => b.num),
      );
      log(`rescue deleteElements → ${JSON.stringify(delRes)}`);
      const rl = await PluginCommAPI.reloadFile();
      log(`rescue reloadFile → ${JSON.stringify(rl)}`);
      out.rescued = selection.boxes;

      lassoRes = await PluginCommAPI.lassoElements(lassoRect);
      log(`re-lasso after rescue → ${JSON.stringify(lassoRes)}`);
      if (!lassoRes || lassoRes.result !== true) {
        log('HEADING: re-lasso after rescue caught nothing — aborting.');
        out.lassoConsumed = true;
        return out;
      }
      await hideLassoUi();
      for (const stale of selection.elements) {
        try {
          if (stale && typeof stale.recycle === 'function') {
            stale.recycle();
          }
        } catch (_) {}
      }
      selection = await readSelection(out); // fresh nums (page renumbered)
      if (selection.boxes.length > 0) {
        log('HEADING: text boxes still present after rescue — aborting.');
        try {
          await PluginCommAPI.setLassoBoxState(2);
        } catch (_) {}
        out.lassoConsumed = true;
        return out;
      }
    }
    if (out.strokeNums.length === 0) {
      log('HEADING: no strokes in the selection — nothing to convert.');
      return out;
    }

    // ── 4. Markup (underline → style) + OCR ──────────────────────────────
    const {underlineIdx} = selection.bboxes.every(Boolean)
      ? classifyMarkup(selection.bboxes)
      : {underlineIdx: []};
    log(
      `markup: ${selection.bboxes.length} stroke(s), underlines=${underlineIdx.length}`,
    );
    out.markupStyle = styleForMarkup(underlineIdx.length, ctx.config);
    const skipIdx = new Set(underlineIdx);
    const ocrInput = selection.elements.filter((_, i) => !skipIdx.has(i));
    try {
      const ocrRes = await PluginCommAPI.recognizeElements(
        ocrInput,
        ctx.pageSize,
      );
      log(`OCR probe recognizeElements → ${JSON.stringify(ocrRes)}`);
      if (ocrRes && ocrRes.success && typeof ocrRes.result === 'string') {
        out.ocrText = ocrRes.result;
      }
    } catch (e) {
      log(`OCR probe failed (non-fatal): ${e.message}`);
    } finally {
      for (const el of selection.elements) {
        try {
          if (el && typeof el.recycle === 'function') {
            el.recycle();
          }
        } catch (_) {}
      }
    }

    // ── 5. Optional OCR replacement (guarded) ────────────────────────────
    const looksLikeTitle =
      !!out.ocrText &&
      out.ocrText.trim().split('\n').length <= 2 &&
      out.strokeNums.length <= 40;
    if (ctx.config.headingOcr && out.ocrText && !looksLikeTitle) {
      log(
        `HEADING: selection does not look like a title (${out.ocrText.trim().split('\n').length} line(s), ${out.strokeNums.length} strokes) — OCR replacement refused.`,
      );
      toast(
        'SuperTemplate: selection looks bigger than a title — OCR replacement skipped for safety.',
      );
    }
    if (ctx.config.headingOcr && out.ocrText && looksLikeTitle) {
      // Typed text FIRST, ink deleted only once the text is confirmed on
      // the page, heading applied to the CLEAN text — never to the mixed
      // strokes+text pair (that produced partially-rendered headings in
      // the device's heading overview).
      try {
        await PluginCommAPI.setLassoBoxState(2);
      } catch (_) {}
      const fontPath = resolveHeadingFontPath(ctx.config.headingFont);
      // Size the text rect to the TEXT, not to the lasso band: a text box
      // spanning the whole band converts into a huge heading with a small
      // top-left caption (field screenshot 2026-07-14). Estimated glyph
      // width ≈ 0.55 em (same heuristic as the datetime stamp), vertically
      // centered in the printed box.
      const boxRect = ctx.titleBoxPage;
      const boxW = boxRect.right - boxRect.left;
      const boxHh = boxRect.bottom - boxRect.top;
      let fontSize = ctx.config.headingFontSize || 90;
      const lines = out.ocrText.split('\n');
      const longest = lines.reduce((m, l) => Math.max(m, l.length), 1);
      if (Math.ceil(longest * 0.55 * fontSize) + fontSize > boxW) {
        fontSize = Math.max(24, Math.floor(boxW / (longest * 0.55 + 1)));
        log(`OCR: heading font auto-fit (width) → ${fontSize}`);
      }
      // Large sizes (Supernote scale, up to 180) don't fit the printed box
      // height — the text may flow into the whitespace below it (one box
      // height deep, same band the stroke selection uses), never further.
      const maxH = Math.min(
        2 * boxHh,
        ctx.pageSize.height - boxRect.top,
      );
      if (Math.round(fontSize * 1.4) * lines.length > maxH) {
        fontSize = Math.max(
          24,
          Math.floor(maxH / (1.4 * lines.length)),
        );
        log(`OCR: heading font auto-fit (height) → ${fontSize}`);
      }
      const estW = Math.min(
        Math.ceil(longest * 0.55 * fontSize) + fontSize,
        boxW,
      );
      const textH = Math.round(fontSize * 1.4) * lines.length;
      const textTop =
        textH <= boxHh
          ? boxRect.top + Math.round((boxHh - textH) / 2)
          : boxRect.top;
      // Sized in DISPLAY space above; insertText speaks NOTE space.
      const noteRect = toInsertRect(
        {
          left: boxRect.left,
          top: textTop,
          right: boxRect.left + estW,
          bottom: textTop + textH,
        },
        ctx,
      );
      const insRes = await PluginNoteAPI.insertText({
        textContentFull: out.ocrText,
        textRect: noteRect,
        fontSize: toInsertFont(fontSize, ctx),
        textBold: 1,
        ...(fontPath ? {fontPath} : {}),
      });
      log(
        `insertText(heading "${out.ocrText}", note rect ${JSON.stringify(noteRect)}) → ${JSON.stringify(insRes)}`,
      );
      if (insRes && insRes.success) {
        const delRes = await PluginFileAPI.deleteElements(
          ctx.path,
          ctx.pageNum,
          out.strokeNums,
        );
        log(
          `OCR: delete handwriting ${JSON.stringify(out.strokeNums)} → ${JSON.stringify(delRes)}`,
        );
        if (delRes && delRes.success) {
          const rl = await PluginCommAPI.reloadFile();
          log(`OCR: reloadFile → ${JSON.stringify(rl)}`);
          out.deleteHandwriting = true;
          // The paste-guard's stroke-delta cap must know how many strokes
          // WE removed mid-pipeline, or firmware ghosts sneak under it (22
          // ghosts vs delta 15 = 22-7, field case 2026-07-14 18:09).
          out.selfDeleted = out.strokeNums.length;
          out.strokeNums = []; // already gone — nothing left for the end pass
          out.intendedNums = []; // the intent is now the inserted TEXT BOX
        } else {
          log('OCR: handwriting deletion FAILED — ink and typed text both on page, converting the pair.');
        }
      } else {
        log('OCR: insertText failed — keeping the ink, converting it natively.');
      }
      // Re-select what now occupies the box: the typed text on success
      // (text boxes enter any overlapping selection), the untouched ink
      // otherwise. The conversion below applies to either.
      const relasso = await PluginCommAPI.lassoElements(lassoRect);
      log(`re-lasso for heading → ${JSON.stringify(relasso)}`);
      if (!relasso || relasso.result !== true) {
        log('HEADING: re-lasso caught nothing — no heading applied.');
        out.lassoConsumed = true;
        return out;
      }
      await hideLassoUi();
    }

    // ── 6. Convert to a native heading ───────────────────────────────────
    // The firmware pastes a loaded copy buffer on this very call (lasso
    // consumption) and the new title ABSORBS the pasted strokes — they are
    // unregistered from the title and deleted afterwards by the end-of-run
    // guard (title repair in runHeaderActions), file-level, lasso-free.
    const style = out.markupStyle || ctx.config.headingStyle || 1;
    const titleRes = await PluginNoteAPI.setLassoTitle({style});
    log(`setLassoTitle({style:${style}}) → ${JSON.stringify(titleRes)}`);
    out.converted = !!(titleRes && titleRes.success);
    out.lassoConsumed = true;
  } finally {
    if (!out.lassoConsumed) {
      try {
        const clearRes = await PluginCommAPI.setLassoBoxState(2);
        log(`setLassoBoxState(2) → ${JSON.stringify(clearRes)}`);
      } catch (e) {
        log(`setLassoBoxState(2) failed: ${e.message}`);
      }
      out.lassoConsumed = true;
    }
    // ── 7. Re-insert rescued text boxes, identically ─────────────────────
    if (out.rescued && out.rescued.length > 0) {
      await reinsertBoxes(out.rescued);
    }
  }

  return out;
}

/**
 * Title selection rect (user's spec 2026-07-14): every stroke TOUCHING the
 * printed box belongs to the title, wherever it ends — the rect GROWS to
 * contain those strokes fully (the firmware selects by full containment),
 * and the conversion is refused only when the grown rect collides with
 * OTHER writing on the page. No ink touching the box → the box verbatim
 * (typed-title path).
 */
async function findTitleCluster(ctx) {
  const box = ctx.titleBoxPage;
  if (!box) {
    log('HEADING: no title box configured — skipping.');
    return null;
  }
  const members = [];
  const others = [];
  let unboxed = 0;
  const classify = m => {
    if (m.type === 0) {
      const b = strokeBBox(m);
      if (!b) {
        unboxed++;
      } else if (rectsOverlap(b, box)) {
        members.push({num: m.numInPage, b});
      } else {
        others.push({num: m.numInPage, b});
      }
    }
  };
  try {
    if (Array.isArray(ctx.pageScan)) {
      // Shared per-element fallback scan (bulk getElements empty on this
      // page — see runHeaderActions).
      for (const m of ctx.pageScan) {
        classify(m);
      }
    } else {
      const els = await PluginFileAPI.getElements(ctx.pageNum, ctx.path);
      const arr = (els && Array.isArray(els.result) && els.result) || [];
      for (const el of arr) {
        try {
          classify(JSON.parse(JSON.stringify(el)));
        } catch (_) {}
        try {
          if (el && typeof el.recycle === 'function') {
            el.recycle();
          }
        } catch (_) {}
      }
    }
  } catch (e) {
    log(`HEADING page-scan failed (${e.message}) — using the box verbatim.`);
  }

  const boxH = box.bottom - box.top;
  const clampW = ctx.pageSize.width;
  const clampH = ctx.pageSize.height;
  // Lasso rect: it must HUG the actual title strokes (their tight envelope),
  // not the wide printed box. lassoElements selects by full containment and
  // rejects/balloons a rect that reaches the native page bound, so a box-wide
  // rect breaks on Chauvet foreign pages (bug 2026-09-04). With strokes on the
  // box, start from their envelope; with none (typed-title path), fall back to
  // the box — text boxes enter the selection by overlap, not containment.
  const rect =
    members.length > 0
      ? {
          left: Math.max(0, Math.floor(members[0].b.left)),
          top: Math.max(0, Math.floor(members[0].b.top)),
          right: Math.min(clampW, Math.ceil(members[0].b.right)),
          bottom: Math.min(clampH, Math.ceil(members[0].b.bottom)),
        }
      : {
          left: Math.max(0, box.left),
          top: Math.max(0, box.top),
          right: Math.min(clampW, box.right),
          bottom: Math.min(clampH, box.bottom),
        };
  const extend = b => {
    rect.left = Math.max(0, Math.min(rect.left, Math.floor(b.left)));
    rect.top = Math.max(0, Math.min(rect.top, Math.floor(b.top)));
    rect.right = Math.min(clampW, Math.max(rect.right, Math.ceil(b.right)));
    rect.bottom = Math.min(clampH, Math.max(rect.bottom, Math.ceil(b.bottom)));
  };
  for (const mb of members) {
    extend(mb.b);
  }

  // Closure: a stroke that does not touch the box itself but overlaps the
  // grown rect within the DESCENDER BAND (from the box top down to one box
  // height below it) is title ink too — deep descenders, t-bars and
  // underlines drawn as separate strokes (field case 2026-07-15: two such
  // strokes aborted the conversion as false colliders). Anything reaching
  // deeper stays a collider: body lines are never absorbed.
  const pool = others.slice();
  if (members.length > 0) {
    for (let pass = 0; pass < 4; pass++) {
      let absorbed = false;
      for (let i = pool.length - 1; i >= 0; i--) {
        const o = pool[i];
        if (
          rectsOverlap(o.b, rect) &&
          o.b.top >= box.top &&
          o.b.bottom <= box.bottom + boxH
        ) {
          members.push(o);
          extend(o.b);
          pool.splice(i, 1);
          absorbed = true;
        }
      }
      if (!absorbed) {
        break;
      }
    }
  }

  if (members.length > 0) {
    if (rect.bottom > box.bottom + 2 * boxH) {
      log(
        `HEADING: grown rect reaches too deep (${JSON.stringify(rect)}) — runaway stroke? Aborting.`,
      );
      toast('SuperTemplate: the title reaches too far down — nothing converted.');
      return null;
    }
    const colliders = pool.filter(o => rectsOverlap(o.b, rect));
    if (colliders.length > 0) {
      log(
        `HEADING: grown title rect ${JSON.stringify(rect)} collides with ${colliders.length} other stroke(s) — aborting. Colliders: ${JSON.stringify(colliders.slice(0, 3))}`,
      );
      toast('SuperTemplate: the title area touches other writing — nothing converted.');
      return null;
    }
    if (unboxed > 0) {
      log(
        `HEADING: ${unboxed} stroke(s) without a bbox — collisions not verifiable for them.`,
      );
    }
  }
  log(
    `HEADING: title rect ${JSON.stringify(rect)} (${members.length} stroke(s) anchored on the box)`,
  );
  if (members.length > 0) {
    log(`members: ${JSON.stringify(members.slice(0, 25))}`);
  }
  return {rect, memberNums: members.map(m => m.num), unboxed};
}

/** Materialize the current lasso selection: stroke nums/bboxes + text boxes. */
async function readSelection(out) {
  const els = await PluginCommAPI.getLassoElements();
  const arr = (els && els.result) || [];
  out.strokeNums = [];
  const bboxes = [];
  const elements = [];
  const boxes = [];
  for (const el of arr) {
    try {
      const m = JSON.parse(JSON.stringify(el));
      if (m.type === 0) {
        if (m.numInPage != null) {
          out.strokeNums.push(m.numInPage);
        }
        bboxes.push(strokeBBox(m));
        elements.push(el);
      } else if (m.type === 500 && m.textBox) {
        boxes.push({num: m.numInPage, tb: m.textBox});
        try {
          if (el && typeof el.recycle === 'function') {
            el.recycle();
          }
        } catch (_) {}
      }
    } catch (_) {}
  }
  log(
    `selection: ${out.strokeNums.length} stroke(s) ${JSON.stringify(out.strokeNums)}, ${boxes.length} text box(es)`,
  );
  return {bboxes, elements, boxes};
}

/** Re-insert rescued text boxes identically (content, frame, style). */
async function reinsertBoxes(boxes) {
  for (const b of boxes) {
    try {
      const tb = b.tb || {};
      const res = await PluginNoteAPI.insertText({
        textContentFull: tb.textContentFull || '',
        textRect: tb.textRect,
        fontSize: tb.fontSize || 40,
        textAlign: tb.textAlign != null ? tb.textAlign : 1,
        textBold: tb.textBold || 0,
        ...(tb.fontPath ? {fontPath: tb.fontPath} : {}),
      });
      log(`rescue re-insert "${(tb.textContentFull || '').slice(0, 30)}" → ${JSON.stringify(res)}`);
    } catch (e) {
      log(`rescue re-insert failed: ${e.message}`);
    }
  }
}

/**
 * No ink in the box: convert a typed title text box (e.g. left by a
 * previous OCR run) into the native heading. Date-stamp-like boxes are
 * never converted; if one shares the selection with the title, abort
 * rather than risk converting it (log + toast, next trigger after the
 * user moves it works).
 */
async function headTypedTitle(ctx, out, selection) {
  // Text boxes may be read back in either space on a scaled note.
  const boxes = bothSpaces(ctx.titleBoxPage, ctx);
  const isTitle = b => {
    const content = (b.tb && b.tb.textContentFull) || '';
    if (!content.trim() || looksLikeStamp(content)) {
      return false;
    }
    const tr = b.tb && b.tb.textRect;
    return !tr || boxes.some(z => rectsOverlap(tr, z));
  };
  const titles = selection.boxes.filter(isTitle);
  if (titles.length === 0) {
    log('HEADING: title box is empty — nothing to convert.');
    toast('SuperTemplate: nothing to convert in the title box.');
    return out;
  }
  if (titles.length < selection.boxes.length) {
    log(
      `HEADING: ${selection.boxes.length - titles.length} non-title box(es) share the selection — typed-title conversion aborted for safety.`,
    );
    toast('SuperTemplate: another text box is in the way — no heading applied.');
    return out;
  }
  const style = ctx.config.headingStyle || 1;
  out.titleTextNum = titles[0].num; // repoint target for the hijack repair
  const titleRes = await PluginNoteAPI.setLassoTitle({style});
  log(
    `setLassoTitle(typed title "${(titles[0].tb.textContentFull || '').slice(0, 30)}", {style:${style}}) → ${JSON.stringify(titleRes)}`,
  );
  out.converted = !!(titleRes && titleRes.success);
  out.lassoConsumed = true;
  if (!out.converted) {
    toast('SuperTemplate: the device refused to heading the typed title.');
  }
  return out;
}

/**
 * Lasso-space rule that worked last time on a scaled note ('note' or
 * 'display'); tried first on the next trigger. Firmware changed it once
 * already (display values in Sept 2026, note space since 3.30), so it is
 * learned, never assumed.
 */
let preferredLassoMode = 'note';

/**
 * Lasso rect candidates for a DISPLAY-space rect:
 * - 'note': scaled into the note's own pixel space (current firmware);
 * - 'display': display values clamped inside the note bounds (Sept 2026
 *   firmware behaviour, kept as a fallback).
 * On a native page both are the same rect → one candidate.
 */
function lassoCandidates(fitted, ctx) {
  const display = {mode: 'display', rect: clampRectForLasso(fitted, ctx)};
  if (!ctx.foreign || !ctx.toNote) {
    return [display];
  }
  const s = ctx.toNote;
  const nb = ctx.nativeSize;
  const note = {
    mode: 'note',
    rect: {
      left: Math.max(1, Math.floor(fitted.left * s.x) - 1),
      top: Math.max(1, Math.floor(fitted.top * s.y) - 1),
      right: Math.min(nb.width - 1, Math.ceil(fitted.right * s.x) + 1),
      bottom: Math.min(nb.height - 1, Math.ceil(fitted.bottom * s.y) + 1),
    },
  };
  return preferredLassoMode === 'display' ? [display, note] : [note, display];
}

/**
 * Space used by insertText on a scaled note. It follows the learned lasso
 * mode: the firmware moved lasso and inserts to note space together (3.30
 * coordinate unification); on earlier Chauvet firmware both were display.
 */
export function insertScale(ctx) {
  return ctx.foreign && preferredLassoMode === 'display'
    ? {x: 1, y: 1}
    : ctx.toNote || {x: 1, y: 1};
}

/**
 * Lasso the title and CHECK the catch. A candidate is accepted only when it
 * holds every title stroke the scan found and — when the scan is complete
 * (no bbox-less stroke) — nothing else: a wrong-space rect can be larger
 * than the title and swallow body ink. No accepted candidate → null with
 * out.lassoFailure set; never a partial heading.
 * @returns {Promise<{rect:object, selection:object}|null>}
 */
async function selectTitle(ctx, fitted, expected, exact, out) {
  const want = new Set(expected);
  for (const c of lassoCandidates(fitted, ctx)) {
    const res = await PluginCommAPI.lassoElements(c.rect);
    log(
      `lassoElements[${c.mode}](${JSON.stringify(c.rect)} ⇐ display ${JSON.stringify(fitted)}) → ${JSON.stringify(res)}`,
    );
    if (!res || res.success !== true || res.result !== true) {
      continue;
    }
    await hideLassoUi();
    const selection = await readSelection(out);
    const got = new Set(out.strokeNums);
    const missing = expected.filter(n => !got.has(n)).length;
    const extra = exact ? out.strokeNums.filter(n => !want.has(n)).length : 0;
    if (missing === 0 && extra === 0) {
      if (ctx.foreign) {
        preferredLassoMode = c.mode;
      }
      log(`lasso[${c.mode}]: exact — all ${expected.length} title stroke(s), nothing else.`);
      return {rect: c.rect, selection};
    }
    log(
      `lasso[${c.mode}]: REJECTED — ${missing}/${expected.length} title stroke(s) missed, ${extra} foreign stroke(s) caught.`,
    );
    out.lassoFailure = 'mismatch';
    for (const el of selection.elements) {
      try {
        if (el && typeof el.recycle === 'function') {
          el.recycle();
        }
      } catch (_) {}
    }
    try {
      await PluginCommAPI.setLassoBoxState(2);
    } catch (_) {}
  }
  out.strokeNums = [];
  return null;
}

/**
 * Clamp a lasso rect inside the note's bounds. lassoElements VALIDATES the
 * rect against the NATIVE page size — a rect exceeding it returns error 905,
 * and a rect whose edge lands exactly on the native bound makes the selection
 * balloon over the whole page (bug 2026-09-04, foreign A5X on Manta). Values
 * are kept as given ('display' lasso mode, see lassoCandidates).
 */
function clampRectForLasso(r, ctx) {
  const nb = (ctx && ctx.nativeSize) || {width: Infinity, height: Infinity};
  const clamped = {
    left: Math.max(1, Math.round(r.left)),
    top: Math.max(1, Math.round(r.top)),
    right: Math.min(nb.width - 1, Math.round(r.right)),
    bottom: Math.min(nb.height - 1, Math.round(r.bottom)),
  };
  if (r.right > nb.width - 1 || r.bottom > nb.height - 1) {
    log(
      `lasso rect clamped to native bounds ${nb.width}x${nb.height}: ${JSON.stringify(r)} → ${JSON.stringify(clamped)} (wide title may be partially selected)`,
    );
  }
  return clamped;
}

/** True when two rects overlap (touching edges count as overlap). */
function rectsOverlap(a, b) {
  return !(
    b.left > a.right ||
    b.right < a.left ||
    b.top > a.bottom ||
    b.bottom < a.top
  );
}

/** Extract a stroke bounding box from a materialized element (multi-path). */
function strokeBBox(m) {
  const rr =
    m.recognizeResult ||
    (m.angles && m.angles.contoursSrc && m.angles.contoursSrc.recognizeResult);
  if (rr && rr.up_left_point_x != null) {
    return {
      left: rr.up_left_point_x,
      top: rr.up_left_point_y,
      right: rr.down_right_point_x,
      bottom: rr.down_right_point_y,
    };
  }
  if (m.minX != null && m.maxX != null && m.minY != null && m.maxY != null) {
    return {left: m.minX, top: m.minY, right: m.maxX, bottom: m.maxY};
  }
  if (m.rect && m.rect.left != null) {
    return m.rect;
  }
  return null;
}

/** Hide the lasso overlay while we work (state 3 keeps the lasso alive). */
async function hideLassoUi() {
  try {
    const res = await PluginCommAPI.setLassoBoxState(3);
    log(`setLassoBoxState(3) hide UI → ${JSON.stringify(res)}`);
  } catch (e) {
    log(`setLassoBoxState(3) failed (non-fatal): ${e.message}`);
  }
}
