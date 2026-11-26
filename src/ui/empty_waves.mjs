const WIDTH = 1200;
const PERIOD = 600;
const STEPS_PER_PERIOD = 6;

function sampleWaveHeights({ t, yStart, yEnd, amplitude, phase1, phase2 }) {
  const yBase = yStart + (yEnd - yStart) * Math.pow(t, 1.08);
  const amp = amplitude * (0.45 + 0.55 * Math.sin(t * Math.PI * 0.85 + 0.2));
  const ys = [];
  for (let i = 0; i < STEPS_PER_PERIOD; i++) {
    const u = (i / STEPS_PER_PERIOD) * Math.PI * 2;
    const primary = u + phase1 + t * 2.4;
    const h =
      Math.sin(primary) -
      0.22 * Math.sin(primary * 2) +
      0.46 * Math.cos(u * 2 - phase2 - t * 2.8);
    ys.push(yBase + amp * h);
  }
  return ys;
}

/**
 * Convert periodic Y samples across 600px into a seamless 0..1200px cubic Bezier SVG path.
 */
export function buildPeriodicWavePath(ys) {
  const n = ys.length;
  const dx = PERIOD / n;
  const totalSegs = (WIDTH / PERIOD) * n;
  const parts = [`M0 ${ys[0].toFixed(1)}`];

  for (let i = 0; i < totalSegs; i++) {
    const p0 = ys[(i - 1 + n) % n];
    const p1 = ys[i % n];
    const p2 = ys[(i + 1) % n];
    const p3 = ys[(i + 2) % n];
    const x0 = i * dx;
    const x1 = (i + 1) * dx;
    const cp1x = x0 + dx / 3;
    const cp1y = p1 + (p2 - p0) / 6;
    const cp2x = x1 - dx / 3;
    const cp2y = p2 - (p3 - p1) / 6;
    parts.push(
      `C${cp1x.toFixed(1)} ${cp1y.toFixed(1)},${cp2x.toFixed(1)} ${cp2y.toFixed(1)},${x1.toFixed(0)} ${p2.toFixed(1)}`,
    );
  }
  return parts.join('');
}

function buildDotRows({ rows, yStart, yEnd, amplitude, phase1, phase2, strokeId, dash, minDot, maxDot }) {
  const out = [];
  for (let r = 0; r < rows; r++) {
    const t = rows === 1 ? 0.5 : r / (rows - 1);
    const ys = sampleWaveHeights({ t, yStart, yEnd, amplitude, phase1, phase2 });
    const d = buildPeriodicWavePath(ys);
    const edgeFade = Math.sin(t * Math.PI * 0.92 + 0.12);
    const opacity = (0.03 + 0.22 * edgeFade).toFixed(2);
    const dotSize = (minDot + (maxDot - minDot) * t).toFixed(2);
    out.push(`<path d="${d}" stroke-opacity="${opacity}" stroke-width="${dotSize}"/>`);
  }
  return `<g fill="none" stroke="url(#${strokeId})" stroke-dasharray="${dash}" stroke-linecap="round">\n${out.join('\n')}\n</g>`;
}

/**
 * Generate lightweight 3D perspective dotted-mesh SVG layers matching the Gemini aurora wave aesthetic.
 */
export function generateEmptyWavesHtml() {
  const backRows = buildDotRows({
    rows: 72,
    yStart: 32,
    yEnd: 230,
    amplitude: 23,
    phase1: 0.4,
    phase2: 1.1,
    strokeId: 'skDotGradBack',
    dash: '0.05 3.6',
    minDot: 0.50,
    maxDot: 0.78,
  });

  const frontRows = buildDotRows({
    rows: 58,
    yStart: 48,
    yEnd: 234,
    amplitude: 21,
    phase1: 2.6,
    phase2: 0.3,
    strokeId: 'skDotGradFront',
    dash: '0.05 4.0',
    minDot: 0.54,
    maxDot: 0.84,
  });

  return `<div class="empty-wave-swell empty-wave-swell-back"><svg class="empty-wave empty-wave-back" viewBox="0 0 1200 240" preserveAspectRatio="none">
  <defs>
    <linearGradient id="skDotGradBack" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#3186FF"/>
      <stop offset="16%" stop-color="#9B72CB"/>
      <stop offset="32%" stop-color="#24C1E0"/>
      <stop offset="44%" stop-color="#6FA8FF"/>
      <stop offset="50%" stop-color="#3186FF"/>
      <stop offset="66%" stop-color="#9B72CB"/>
      <stop offset="82%" stop-color="#24C1E0"/>
      <stop offset="94%" stop-color="#6FA8FF"/>
      <stop offset="100%" stop-color="#3186FF"/>
    </linearGradient>
  </defs>
  ${backRows}
</svg></div>
<div class="empty-wave-swell empty-wave-swell-front"><svg class="empty-wave empty-wave-front" viewBox="0 0 1200 240" preserveAspectRatio="none">
  <defs>
    <linearGradient id="skDotGradFront" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#24C1E0"/>
      <stop offset="15%" stop-color="#3186FF"/>
      <stop offset="30%" stop-color="#9B72CB"/>
      <stop offset="42%" stop-color="#D96570"/>
      <stop offset="50%" stop-color="#24C1E0"/>
      <stop offset="65%" stop-color="#3186FF"/>
      <stop offset="80%" stop-color="#9B72CB"/>
      <stop offset="92%" stop-color="#D96570"/>
      <stop offset="100%" stop-color="#24C1E0"/>
    </linearGradient>
  </defs>
  ${frontRows}
</svg></div>`;
}
