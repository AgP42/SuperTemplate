import {PluginCommAPI, PluginFileAPI, PluginNoteAPI} from 'sn-plugin-lib';
import {zoneToRect} from './zones';
import {screenPx} from './utils/screen';
import {toast} from './utils/toast';
import {loadConfig, getActiveZones} from './config';
import {ensureFilePermissions} from './utils/permissions';
import {runHeadingAction, insertScale} from './actions/HeadingAction';
import {runDateTimeAction} from './actions/DateTimeAction';
import {log, flushLog} from './utils/logger';
import {overlapsEither, toInsertRect} from './utils/space';
import {plain, recycle} from './utils/elements';

/**
 * Bound a host call: right after boot (other plugins still loading) the
 * host may never answer. Rejects after `ms` so the run aborts with a log
 * and a toast instead of hanging.
 */
function withTimeout(promise, label, ms = 5000) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} did not answer within ${ms} ms`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The two Supernote note formats, by pixel size. */
function formatName(size) {
  const near = (a, b) => Math.abs(a - b) <= 2;
  if (near(size.width, 1404) && near(size.height, 1872)) {
    return 'A5X/A6X/Nomad';
  }
  if (near(size.width, 1920) && near(size.height, 2560)) {
    return 'Manta';
  }
  return 'unknown';
}

/** Element numbers currently on the page (this lib: (notePath, page)). */
async function elementNums(ctx, label) {
  const res = await PluginFileAPI.getElementNumList(ctx.path, ctx.pageNum);
  log(`getElementNumList ${label} → ${JSON.stringify(res).slice(0, 300)}`);
  return (res && Array.isArray(res.result) && res.result) || [];
}

/** One element by number, as a plain clone (null if unreadable). */
async function readElement(ctx, n) {
  const res = await PluginFileAPI.getElement(ctx.path, ctx.pageNum, n);
  const el = res && res.result;
  const m = plain(el);
  recycle(el);
  return m;
}

/**
 * Read the page ONCE: every element as a plain clone (ctx.pageScan, shared
 * by the title scan and the date guard — each bulk read costs ~0.5 s on a
 * full page). Some pages return EMPTY from bulk getElements while per-num
 * getElement works (field case 2026-07-15, ~150 elements): those are read
 * element by element.
 */
async function readPage(ctx, nums) {
  const res = await PluginFileAPI.getElements(ctx.pageNum, ctx.path);
  const raw = (res && Array.isArray(res.result) && res.result) || [];
  let scan = [];
  for (const el of raw) {
    const m = plain(el);
    recycle(el);
    if (m && m.type != null) {
      scan.push(m);
    }
  }
  if (scan.length === 0 && nums.length > 0) {
    log(
      `getElements EMPTY with ${nums.length} element(s) listed — per-element scan.`,
    );
    scan = [];
    for (const n of nums) {
      try {
        const m = await readElement(ctx, n);
        if (m && m.type != null) {
          if (m.numInPage == null) {
            m.numInPage = n;
          }
          scan.push(m);
        }
      } catch (_) {}
    }
  }
  const byType = {};
  for (const m of scan) {
    byType[m.type] = (byType[m.type] || 0) + 1;
  }
  log(`page scan: total=${scan.length} byType=${JSON.stringify(byType)}`);
  return scan;
}

/**
 * END PASS — THE CONTRACT. Every title created during the run must hold
 * exactly what the user meant: the selected strokes (handwritten mode) or
 * the title text box (OCR / typed mode). A wrong one is repointed
 * (modifyElements, file-level) or, failing that, deleted — never a monster
 * heading, never an empty recap entry. New elements = numInPage diff.
 */
async function verifyNewTitles(ctx, numsBefore, heading) {
  try {
    const numsAfter = await elementNums(ctx, 'END');
    const before = new Set(numsBefore);
    const newTitleNums = [];
    let newTitleTextNum = null; // fresh text box sitting in the title box
    for (const n of numsAfter.filter(x => !before.has(x))) {
      try {
        const m = await readElement(ctx, n);
        const type = m && m.type;
        log(`end pass: new element num=${n} type=${type}`);
        if (type === 100) {
          newTitleNums.push(n);
        } else if (
          type === 500 &&
          newTitleTextNum == null &&
          m.textBox &&
          m.textBox.textRect &&
          overlapsEither(m.textBox.textRect, ctx.titleBox, ctx)
        ) {
          newTitleTextNum = n; // the OCR-inserted heading text
        }
      } catch (e) {
        log(`end pass: getElement(${n}) failed: ${e.message}`);
      }
    }
    if (newTitleNums.length === 0) {
      return;
    }
    const cancelled = [];
    let repaired = 0;
    for (const tn of newTitleNums) {
      const verdict = await verifyTitleContract(ctx, tn, heading, newTitleTextNum);
      if (verdict === 'repaired') {
        repaired++;
      } else if (verdict === 'delete') {
        cancelled.push(tn);
      }
    }
    if (cancelled.length > 0) {
      heading.converted = false;
      const delRes = await PluginFileAPI.deleteElements(
        ctx.path,
        ctx.pageNum,
        cancelled,
      );
      log(`contract: deleting title(s) ${JSON.stringify(cancelled)} → ${JSON.stringify(delRes)}`);
      toast(
        'SuperTemplate: the conversion went wrong (firmware) — no heading applied. Trigger again.',
      );
    }
    if (repaired > 0 || cancelled.length > 0) {
      const reload = await PluginCommAPI.reloadFile();
      log(`contract reloadFile → ${JSON.stringify(reload)}`);
    }
  } catch (e) {
    log(`end pass failed: ${e.message}`);
  }
}

/** Set equality over element-num arrays. */
function sameNums(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  const s = new Set(a);
  return b.every(n => s.has(n));
}

/**
 * THE END CONTRACT, per created title: its members must be exactly the
 * intended ones — the user's title strokes (handwritten mode) or the
 * title text box (OCR / typed mode). Anything else gets the title
 * REPOINTED at file level; if the firmware refuses, the title is handed
 * back for deletion.
 * @returns {Promise<'healthy'|'repaired'|'delete'>}
 */
async function verifyTitleContract(ctx, titleNum, heading, newTitleTextNum) {
  let el = null;
  try {
    // What the heading SHOULD contain: the lasso capture (strokeNums), which
    // selectTitle verified to be exactly the title strokes. OCR / typed
    // titles have no strokes: they fall through to the text path.
    let expected =
      Array.isArray(heading.strokeNums) && heading.strokeNums.length > 0
        ? heading.strokeNums
        : null;
    let expectText = false;
    if (!expected && heading.titleTextNum != null) {
      expected = [heading.titleTextNum];
      expectText = true;
    }
    if (!expected && newTitleTextNum != null) {
      expected = [newTitleTextNum];
      expectText = true;
    }

    // Keep the accessor: a repoint writes it back with modifyElements.
    const elRes = await PluginFileAPI.getElement(ctx.path, ctx.pageNum, titleNum);
    el = elRes && elRes.result;
    if (!el) {
      log(`contract: getElement(${titleNum}) returned nothing.`);
      return 'healthy';
    }
    const m = plain(el);
    const ctn =
      m && m.title && Array.isArray(m.title.controlTrailNums)
        ? m.title.controlTrailNums
        : [];
    log(
      `contract: title ${titleNum} members ${JSON.stringify(ctn.slice(0, 30))}, expected ${expected ? JSON.stringify(expected.slice(0, 30)) : 'unknown'}.`,
    );

    if (!expected) {
      log('contract: no intent recorded — leaving the title alone.');
      return 'healthy';
    }
    if (sameNums(ctn, expected)) {
      log('contract: fulfilled.');
      return 'healthy';
    }
    if (expectText && ctn.length === 0) {
      // Text titles may legitimately carry no controlTrailNums — the
      // firmware shape for them is still unconfirmed. Observe, don't touch.
      log('contract: text title with no members — assumed healthy (telemetry).');
      return 'healthy';
    }

    // Contract violation → repoint to the intent.
    // fittedRect is DISPLAY space; file-level writes speak the insert space.
    const rect = heading.fittedRect
      ? toInsertRect(heading.fittedRect, ctx)
      : null;
    try {
      el.title.controlTrailNums = expected;
      if (rect) {
        el.title.X = rect.left;
        el.title.Y = rect.top;
        el.title.width = rect.right - rect.left;
        el.title.height = rect.bottom - rect.top;
      }
    } catch (_) {}
    const res = await PluginFileAPI.modifyElements(ctx.path, ctx.pageNum, [el]);
    log(
      `contract: REPOINTED title ${titleNum} (${ctn.length} → ${expected.length} member(s)) → ${JSON.stringify(res)}`,
    );
    if (res && res.success === true) {
      return 'repaired';
    }
    log('contract: repoint refused — the title will be deleted.');
    return 'delete';
  } catch (e) {
    log(`contract verification failed: ${e.message}`);
    return 'healthy';
  } finally {
    recycle(el);
  }
}

/**
 * Note size, screen size and the scale between them. A note is either
 * A5X/A6X/Nomad (1404x1872) or Manta (1920x2560); the host scales a note of
 * the other format to fill the screen with ONE uniform factor. Element READS
 * come back in DISPLAY space; lassoElements and insertText speak NOTE space
 * (field logs 2026-11-25/29) — see src/utils/space.js. Returns null (after a
 * log + toast) when the page can't be mapped.
 */
async function resolveSpaces(ctx) {
  const sizeRes = await PluginFileAPI.getPageSize(ctx.path, ctx.pageNum);
  log(`getPageSize → ${JSON.stringify(sizeRes)}`);
  if (!sizeRes || sizeRes.success !== true || !sizeRes.result) {
    log('ABORT: cannot resolve page size.');
    return null;
  }
  const noteSize = sizeRes.result;
  let disp = null;
  try {
    const dispRes = await PluginCommAPI.getPageDisplaySize();
    log(`getPageDisplaySize → ${JSON.stringify(dispRes)}`);
    const r = dispRes && dispRes.success === true && dispRes.result;
    if (r && r.width > 0 && r.height > 0) {
      disp = r;
    }
  } catch (e) {
    log(`getPageDisplaySize failed: ${e.message}`);
  }
  if (!disp) {
    // No display size: only a native page is safe (display == note).
    const screen = screenPx();
    if (
      Math.abs(screen.width - noteSize.width) > 2 ||
      Math.abs(screen.height - noteSize.height) > 2
    ) {
      log(
        `ABORT: no display size and page ${noteSize.width}x${noteSize.height} differs from screen ${Math.round(screen.width)}x${Math.round(screen.height)}.`,
      );
      toast('SuperTemplate: cannot map this page to the screen — nothing done.');
      return null;
    }
    disp = {width: noteSize.width, height: noteSize.height};
  }
  const sx = noteSize.width / disp.width;
  const sy = noteSize.height / disp.height;
  if (Math.abs(sx - sy) > 0.01) {
    log(
      `ABORT: page ${noteSize.width}x${noteSize.height} vs display ${disp.width}x${disp.height} — non-uniform scale (${sx.toFixed(4)} / ${sy.toFixed(4)}), unknown note format.`,
    );
    toast('SuperTemplate: unknown note format on this screen — nothing done.');
    return null;
  }
  const foreign = Math.abs(sx - 1) > 0.002;
  log(
    `note format: ${formatName(noteSize)} ${noteSize.width}x${noteSize.height} on ${formatName(disp)} screen ${disp.width}x${disp.height}${foreign ? ` — scaled note, note/display factor ${sx.toFixed(5)}` : ' — native'}`,
  );
  return {noteSize, displaySize: disp, toNote: {x: sx, y: sy}, foreign};
}

/**
 * Full one-tap pipeline, executed on the currently displayed NOTE page:
 *   1. resolve context (file, page, note/display sizes)
 *   2. save the note (required before file-level reads), read the page once
 *   3. HEADING action on the title zone (+ OCR probe)
 *   4. DATETIME action on the datetime zone
 *   5. end pass: verify every created title
 * Every SDK response is logged (MyStyle/Plugins/SuperTemplate/…_Log.txt).
 * @param {() => boolean} [isCurrent] false once the trigger watchdog gave up
 *   on this run: a run whose hung host call finally answers must not write
 *   to the page while a newer run does.
 */
export async function runHeaderActions(isCurrent = () => true) {
  const alive = stage => {
    if (!isCurrent()) {
      throw new Error(`stale run (watchdog fired) — stopped before ${stage}`);
    }
  };
  try {
    const pathRes = await withTimeout(
      PluginCommAPI.getCurrentFilePath(),
      'getCurrentFilePath',
    );
    const pageRes = await withTimeout(
      PluginCommAPI.getCurrentPageNum(),
      'getCurrentPageNum',
    );
    log(
      `context: path=${JSON.stringify(pathRes)} page=${JSON.stringify(
        pageRes,
      )}`,
    );
    if (!pathRes || pathRes.success !== true || !pathRes.result) {
      log('ABORT: no active file (is a note open?).');
      return;
    }
    if (!String(pathRes.result).endsWith('.note')) {
      log('ABORT: active file is not a .note — actions are NOTE-only.');
      return;
    }

    const ctx = {path: pathRes.result, pageNum: pageRes.result || 0};
    alive('permissions');

    // FILE:WRITE gate (Chauvet permission model): every action below writes
    // to the note (title, datetime, keyword, contract repair).
    if (!(await ensureFilePermissions())) {
      log('ABORT: file permission denied by user.');
      toast(
        'SuperTemplate: file permission denied — grant it to stamp headings and dates.',
      );
      return;
    }

    // Only run where the view accepts handwriting. Abort ONLY on an explicit
    // `false` so an unexpected shape never blocks the plugin.
    try {
      const hw = await PluginCommAPI.canHandwrite();
      log(`canHandwrite → ${JSON.stringify(hw)}`);
      if (hw && hw.success === true && hw.result === false) {
        log('ABORT: current view does not accept handwriting.');
        toast('SuperTemplate: this view does not accept handwriting here.');
        return;
      }
    } catch (e) {
      log(`canHandwrite check failed (continuing): ${e.message}`);
    }

    try {
      const saveRes = await PluginNoteAPI.saveCurrentNote();
      log(`saveCurrentNote → ${JSON.stringify(saveRes)}`);
    } catch (e) {
      log(`saveCurrentNote failed (continuing): ${e.message}`);
    }

    const spaces = await resolveSpaces(ctx);
    if (!spaces) {
      return;
    }
    Object.assign(ctx, spaces);
    ctx.config = await loadConfig();
    const zones = getActiveZones(ctx.config);
    log(
      `config: template=${ctx.config.activeTemplate} format=${ctx.config.dateFormat} size=${ctx.config.fontSize} keyword=${ctx.config.keyword} headingStyle=${ctx.config.headingStyle}`,
    );

    let numsBefore = [];
    ctx.pageScan = [];
    try {
      numsBefore = await elementNums(ctx, 'START');
      ctx.pageScan = await readPage(ctx, numsBefore);
    } catch (e) {
      log(`page read failed: ${e.message}`);
    }

    // Zones in DISPLAY space; lasso/inserts convert (src/utils/space.js).
    ctx.titleBox = zoneToRect(zones.title, ctx.displaySize);
    const datetimeZone = zoneToRect(zones.datetime, ctx.displaySize);
    ctx.insertScale = insertScale(ctx);
    alive('heading');
    const heading = await runHeadingAction(ctx);
    log(`HEADING result: ${JSON.stringify(heading)}`);

    // The heading may have (re)learned the firmware's lasso space.
    ctx.insertScale = insertScale(ctx);
    alive('datetime');
    const datetime = await runDateTimeAction(ctx, datetimeZone);
    log(`DATETIME result: ${JSON.stringify(datetime)}`);

    try {
      await PluginNoteAPI.saveCurrentNote();
    } catch (_) {}
    alive('end pass');
    await verifyNewTitles(ctx, numsBefore, heading);

    log(
      `DONE. heading=${heading.converted ? 'OK' : 'no'} ocr=${
        heading.ocrText !== null ? `"${heading.ocrText}"` : 'n/a'
      } datetime=${datetime.inserted ? 'OK' : 'no'}`,
    );
  } catch (e) {
    log(`FATAL: ${e.message}\n${e.stack}`);
    if (/did not answer/.test(e.message)) {
      toast('SuperTemplate: the device is busy — double-tap again.');
    }
  } finally {
    await flushLog('TRIGGER');
  }
}
