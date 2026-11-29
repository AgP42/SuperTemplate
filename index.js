/**
 * SuperTemplate — header actions triggered by double-tapping (finger) the
 * S logo printed left of the title bar on the template page.
 * The toolbar button opens the config screen.
 * @format
 */

import {AppRegistry, Dimensions, Image, NativeModules, PixelRatio} from 'react-native';
import {screenPx} from './src/utils/screen';
import {PluginManager} from 'sn-plugin-lib';
import App from './App';
import {name as appName} from './app.json';
import {runHeaderActions} from './src/runHeaderActions';
import {loadConfig, getCachedConfig} from './src/config';
import {TRIGGER_SCREEN_ZONE} from './src/zones';
import {createDoubleTapDetector} from './src/utils/doubleTap';
import {bubbleHide} from './src/bubble';
import {ensureFilePermissions} from './src/utils/permissions';
import {log, flushLog, markT0} from './src/utils/logger';

const BUTTON_ID = 100;
let running = false;
let runGen = 0;

/** A run longer than this is considered hung (a host call that never
 * resolves — field case 2026-11-29: getCurrentFilePath right after boot
 * while other plugins were loading). The trigger is re-armed instead of
 * silently ignoring every later double-tap. */
const RUN_WATCHDOG_MS = 30000;

const triggerPipeline = async source => {
  if (running) {
    log(`trigger (${source}) ignored — previous run still in progress.`);
    return;
  }
  running = true;
  // A run abandoned by the watchdog becomes stale: if its hung call answers
  // later, it stops at its next checkpoint instead of writing to the page
  // alongside a newer run.
  const gen = ++runGen;
  let timer = null;
  try {
    markT0();
    log(`trigger (${source})`);
    await Promise.race([
      runHeaderActions(() => gen === runGen),
      new Promise(resolve => {
        timer = setTimeout(() => {
          runGen++;
          log(`WATCHDOG: run still pending after ${RUN_WATCHDOG_MS} ms — run marked stale, trigger re-armed.`);
          flushLog('WATCHDOG');
          resolve();
        }, RUN_WATCHDOG_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    running = false;
  }
};


/** Hit-test the S-logo trigger zone, in screen ratios. Notes of either
 * format are scaled to fill the screen (Chauvet), so the printed logo is at
 * the same screen ratio on every note — no per-format variant. (The old
 * 1:1-centered variant landed inside the title box and fired on finger
 * taps there: 74 such taps in the 2026-10/11 field log.) */
const isInsideTriggerZone = (x, y) => {
  const {width, height} = screenPx();
  return (
    x >= TRIGGER_SCREEN_ZONE.left * width &&
    x <= TRIGGER_SCREEN_ZONE.right * width &&
    y >= TRIGGER_SCREEN_ZONE.top * height &&
    y <= TRIGGER_SCREEN_ZONE.bottom * height
  );
};

const detector = createDoubleTapDetector({isInside: isInsideTriggerZone});

/** Track DOWN→UP pairs to qualify finger taps, then feed the detector. */
let down = null;
const onMotionMsg = msg => {
  try {
    const p = (msg.pointers && msg.pointers[0]) || msg;
    const tool = p.toolType != null ? p.toolType : msg.toolType;
    if (tool !== 1) {
      return; // finger only — never trigger from the EMR pen
    }
    const x = p.x != null ? p.x : msg.x;
    const y = p.y != null ? p.y : msg.y;
    if (msg.action === 0) {
      down = {x, y, t: Date.now()};
      return;
    }
    if (msg.action !== 1 || !down) {
      return;
    }
    const dt = Date.now() - down.t;
    const moved = Math.hypot(x - down.x, y - down.y);
    down = null;
    if (dt > 400 || moved > 40) {
      return; // drag/long-press, not a tap
    }
    // Calibration probe (debug only): log taps near the trigger corner.
    if (getCachedConfig().logging) {
      const {width, height} = screenPx();
      if (y < height / 4 && x < width * 0.3) {
        log(
          `tap probe: x=${Math.round(x)} y=${Math.round(y)} inZone=${isInsideTriggerZone(x, y)}`,
        );
        flushLog('TAP');
      }
    }
    if (detector(x, y, Date.now())) {
      triggerPipeline('double-tap');
    }
  } catch (e) {
    log(`motion handler error: ${e.message}`);
  }
};

const boot = async () => {
  try {
    AppRegistry.registerComponent(appName, () => App);
    log('registerComponent OK');

    PluginManager.init();
    log('PluginManager.init OK');
    {
      const dp = Dimensions.get('screen');
      const px = screenPx();
      log(
        `screen: ${dp.width}x${dp.height} dp × ratio ${PixelRatio.get()} = ${px.width}x${px.height} px`,
      );
    }

    // Chauvet permission model: the host gates shared-storage access (even raw
    // RNFS) behind FILE:READ/WRITE. Request them before loadConfig's RNFS read
    // so it doesn't hit a SecurityException.
    try {
      const ok = await ensureFilePermissions();
      log(`file permissions granted: ${ok}`);
    } catch (e) {
      log(`ensureFilePermissions failed: ${e.message}`);
    }

    try {
      await loadConfig();
      log('config preloaded');
    } catch (e) {
      log(`config preload failed: ${e.message}`);
    }

    // PluginHost never deletes old plugin versions (install artifacts stack
    // forever in the plugin dir). Clean everything but the running version.
    // Ref: user's report — reddit.com/r/Supernote_dev/comments/1uo2y0g/
    try {
      const dir = await PluginManager.getPluginDirPath();
      if (dir && NativeModules.PluginJanitor) {
        const r = await NativeModules.PluginJanitor.cleanupOldVersions(dir);
        log(
          `janitor: freed ${(r.freed / 1048576).toFixed(1)} MB, kept app_${
            r.kept
          } (${dir})`,
        );
      } else {
        log(
          `janitor skipped: dir=${dir} module=${!!NativeModules.PluginJanitor}`,
        );
      }
    } catch (e) {
      log(`janitor failed: ${e.message}`);
    }

    try {
      bubbleHide();
    } catch (_) {}

    let iconUri;
    try {
      const resolved = Image.resolveAssetSource(require('./assets/icon.png'));
      iconUri = resolved ? resolved.uri : undefined;
    } catch (e) {
      log(`icon resolve failed: ${e.message}`);
    }

    // Toolbar button opens the CONFIG screen (showType 1).
    try {
      const btnRes = await PluginManager.registerButton(1, ['NOTE'], {
        id: BUTTON_ID,
        name: JSON.stringify({
          en: 'SuperTemplate',
          zh_CN: 'SuperTemplate',
          zh_TW: 'SuperTemplate',
          ja: 'SuperTemplate',
        }),
        showType: 1,
        ...(iconUri ? {icon: iconUri} : {}),
      });
      log(`registerButton result: ${JSON.stringify(btnRes)}`);
    } catch (e) {
      log(`registerButton FAILED: ${e.message}`);
    }

    // Double-tap trigger on the template's S logo (left of the title box).
    try {
      if (typeof PluginManager.registerMotionListener === 'function') {
        PluginManager.registerMotionListener(1, {onMsg: onMotionMsg});
        log('registerMotionListener OK — double-tap on the S logo armed');
      } else {
        log('registerMotionListener NOT AVAILABLE — no double-tap trigger');
      }
    } catch (e) {
      log(`registerMotionListener failed: ${e.message}`);
    }
  } catch (e) {
    log(`BOOT CRASH: ${e.name}: ${e.message}\n${e.stack}`);
  } finally {
    await flushLog('BOOT');
  }
};

boot();
