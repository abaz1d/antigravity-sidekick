import assert from 'node:assert/strict';
import test from 'node:test';
import { wireSashDrag } from '../src/ui/sash_drag.mjs';

function fakeSash() {
  const classes = new Set();
  const el = { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) }, classes };
  const log = [];
  wireSashDrag(el, { move: (e) => log.push(e.clientX), end: () => log.push('end') });
  return { el, log };
}

test('sash stops following the mouse when pointerup is never delivered', () => {
  const { el, log } = fakeSash();
  el.onpointerdown({ button: 0, pointerId: 1 });
  el.onpointermove({ buttons: 1, clientX: 10 });
  el.onpointermove({ buttons: 0, clientX: 50 });
  el.onpointermove({ buttons: 0, clientX: 90 });
  assert.deepEqual(log, [10, 'end']);
  assert.equal(el.classes.has('dragging'), false);
});

test('lost capture / cancel end the drag once, and other buttons never start it', () => {
  const { el, log } = fakeSash();
  el.onpointerdown({ button: 2, pointerId: 1 });
  el.onpointermove({ buttons: 2, clientX: 10 });
  el.onpointerdown({ button: 0, pointerId: 1 });
  el.onlostpointercapture({});
  el.onpointerup({});
  el.onpointermove({ buttons: 1, clientX: 20 });
  assert.deepEqual(log, ['end']);
});
