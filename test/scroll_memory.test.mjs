import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { installScrollMemory } from '../src/ui/scroll_memory.mjs';

const GRID = '<div class="db-grid-wrap scroller"></div>';

function setup() {
  const { window } = new JSDOM('<div id="view" data-scroll-scope="tab-a" data-scroll-page="0"></div>');
  // JSDOM has no layout: give every element a 100x100 box and a stored scroll position
  const pos = new WeakMap();
  const P = window.Element.prototype;
  for (const [prop, size] of [['clientHeight', 100], ['clientWidth', 100], ['scrollHeight', 1000], ['scrollWidth', 1000]]) {
    Object.defineProperty(P, prop, { configurable: true, get: () => size });
  }
  for (const axis of ['scrollTop', 'scrollLeft']) {
    Object.defineProperty(P, axis, {
      configurable: true,
      get() { return pos.get(this)?.[axis] || 0; },
      set(v) { pos.set(this, { ...pos.get(this), [axis]: v }); },
    });
  }
  const doc = window.document;
  installScrollMemory(doc);
  const view = doc.getElementById('view');
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const render = async (scope, page = '0') => {
    view.dataset.scrollScope = scope;
    view.dataset.scrollPage = page;
    view.innerHTML = GRID;
    await tick();
    return view.firstElementChild;
  };
  const scroll = (el, left, top) => {
    el.scrollLeft = left;
    el.scrollTop = top;
    el.dispatchEvent(new window.Event('scroll'));
  };
  const at = (el) => [el.scrollLeft, el.scrollTop];
  return { render, scroll, at };
}

test('a re-render of the same view (sort, refresh) keeps both scroll axes', async () => {
  const { render, scroll, at } = setup();
  scroll(await render('tab-a'), 500, 250);
  assert.deepEqual(at(await render('tab-a')), [500, 250]);
});

test('another page or filter keeps the columns in view and starts at the top', async () => {
  const { render, scroll, at } = setup();
  scroll(await render('tab-a'), 500, 250);
  assert.deepEqual(at(await render('tab-a', '100')), [500, 0]);
  assert.deepEqual(at(await render('tab-a', '0')), [500, 0]);
});

test('each view keeps its own position when switching away and back', async () => {
  const { render, scroll, at } = setup();
  scroll(await render('tab-a'), 500, 250);
  const other = await render('tab-b');
  assert.deepEqual(at(other), [0, 0]);
  scroll(other, 30, 40);
  assert.deepEqual(at(await render('tab-a')), [500, 250]);
  assert.deepEqual(at(await render('tab-b')), [30, 40]);
});

test('scrolling back to the start on purpose is remembered too', async () => {
  const { render, scroll, at } = setup();
  const grid = await render('tab-a');
  scroll(grid, 500, 250);
  scroll(grid, 0, 0);
  assert.deepEqual(at(await render('tab-a')), [0, 0]);
});

test('a view that moves its scroller back to the start on purpose is not overridden', async () => {
  const { render, scroll, at } = setup();
  scroll(await render('tab-a'), 500, 250);
  const grid = await render('tab-a');
  grid.scrollTop = 0;
  grid.innerHTML = '<p>rows</p>';
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(at(grid), [500, 0]);
});
