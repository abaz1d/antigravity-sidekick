import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPeriodicWavePath, generateEmptyWavesHtml } from '../src/ui/empty_waves.mjs';

test('buildPeriodicWavePath generates seamless periodic curves across 0..600..1200', () => {
  const ys = Array.from({ length: 10 }, (_, i) => 100 + 20 * Math.sin((i / 10) * Math.PI * 2));
  const d = buildPeriodicWavePath(ys);
  assert.ok(d.startsWith('M0 100.0'));
  assert.ok(d.includes(',600 100.0'));
  assert.ok(d.endsWith(',1200 100.0'));
});

test('generateEmptyWavesHtml outputs two compact SVG dotted-mesh layers with Gemini palette', () => {
  const html = generateEmptyWavesHtml();
  assert.ok(html.includes('empty-wave-back'));
  assert.ok(html.includes('empty-wave-front'));
  assert.ok(html.includes('stroke-dasharray="0.05 3.6"'));
  assert.ok(html.includes('#3186FF'));
  assert.ok(html.includes('#9B72CB'));
  assert.ok(html.includes('#D96570'));
  assert.ok(html.includes('#24C1E0'));
  assert.ok(html.length < 68000, `Expected compact SVG HTML, got ${html.length} bytes`);
});
