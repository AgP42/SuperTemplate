import {
  toNoteRect,
  toInsertRect,
  toInsertFont,
  overlaps,
  overlapsEither,
} from '../src/utils/space';

// A5X/A6X/Nomad note (1404x1872) shown on a Manta screen (1920x2560).
const A5X_ON_MANTA = {toNote: {x: 1404 / 1920, y: 1872 / 2560}};
const NATIVE = {toNote: {x: 1, y: 1}};
// Datetime zone of the template, in display px (field log 2026-11-29).
const DATE_ZONE = {left: 776, top: 16, right: 1317, bottom: 126};

describe('display → note space', () => {
  it('maps the date zone of an A5X note shown on a Manta (field values)', () => {
    expect(toNoteRect(DATE_ZONE, A5X_ON_MANTA)).toEqual({
      left: 567,
      top: 12,
      right: 963,
      bottom: 92,
    });
    expect(toInsertFont(40, A5X_ON_MANTA)).toBe(29);
  });

  it('is the identity on a native page', () => {
    expect(toInsertRect(DATE_ZONE, NATIVE)).toEqual(DATE_ZONE);
    expect(toInsertFont(40, NATIVE)).toBe(40);
  });

  it('inserts follow the learned space (display on pre-3.30 firmware)', () => {
    const ctx = {...A5X_ON_MANTA, insertScale: {x: 1, y: 1}};
    expect(toInsertRect(DATE_ZONE, ctx)).toEqual(DATE_ZONE);
    expect(toInsertFont(40, ctx)).toBe(40);
  });
});

describe('overlap tests', () => {
  it('counts touching edges as overlap', () => {
    const a = {left: 0, top: 0, right: 10, bottom: 10};
    expect(overlaps(a, {left: 10, top: 10, right: 20, bottom: 20})).toBe(true);
    expect(overlaps(a, {left: 11, top: 0, right: 20, bottom: 10})).toBe(false);
  });

  it('finds a rect read back in either space on a scaled note', () => {
    // Read back in display space (field: 775..1544 x 16..296).
    const readDisplay = {left: 775, top: 16, right: 1544, bottom: 296};
    // A rect that only exists in note space, left of the display zone.
    const readNote = {left: 570, top: 20, right: 700, bottom: 80};
    expect(overlapsEither(readDisplay, DATE_ZONE, A5X_ON_MANTA)).toBe(true);
    expect(overlapsEither(readNote, DATE_ZONE, A5X_ON_MANTA)).toBe(true);
    expect(overlapsEither(readNote, DATE_ZONE, NATIVE)).toBe(false);
  });
});
