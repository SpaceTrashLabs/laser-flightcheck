const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createEngine } = require('../engine.js');
const { createBackground } = require('../background.js');

const B = createBackground(createEngine());
const model = fs.readFileSync(path.join(__dirname, '../model/u2netp.js'), 'utf8').match(/BACKGROUND_MODEL = '([^']+)'/)[1];

test('the network gives the same answer as the original model', async () => {
  // disc.json holds every 20th pixel of ONNX Runtime's answer for this picture.
  const expected = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/disc.json'))), n = 320;
  const rgb = Float32Array.from({ length: 3 * n * n }, (_, i) => {
    const c = Math.floor(i / (n * n)), y = Math.floor(i / n) % n, x = i % n;
    return Math.hypot(x - 170, y - 150) < 90 ? 0.85 - 0.25 * c : 0.35 + 0.15 * Math.sin(x / 9) * Math.cos(y / 13);
  });
  const got = await B.predict(rgb, model);
  expected.forEach((v, i) => {
    const at = (10 + 20 * Math.floor(i / 16)) * n + 10 + 20 * (i % 16);
    assert.ok(Math.abs(got[at] - v) < 0.02, `pixel ${at}: wanted ${v}, got ${got[at]}`);
  });
});

/** A bright ball on a dull, slightly uneven background. */
function ball(w, h, cx, cy, r) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = Math.hypot(x - cx, y - cy), v = d < r ? 235 - (d / r) * 60 : 70 + 12 * Math.sin(x / 17) * Math.cos(y / 23);
    data.set(d < r ? [v, v * 0.6, v * 0.3, 255] : [v, v, v, 255], (y * w + x) * 4);
  }
  return { width: w, height: h, data };
}

test('the subject is kept and the background goes, with the edge in the right place', async () => {
  const photo = ball(900, 600, 500, 300, 160), mask = await B.findSubject(photo, undefined, 450, 300, model);
  let wrong = 0;
  for (let y = 0; y < 300; y++) for (let x = 0; x < 450; x++) wrong += (mask[y * 450 + x] > 127) !== (Math.hypot(x - 250, y - 150) < 80);
  assert.ok(wrong < 450 * 300 * 0.004, `${wrong} pixels on the wrong side`);
});

test('a crop is searched on its own', async () => {
  const mask = await B.findSubject(ball(900, 600, 500, 300, 160), { x: 1 / 3, y: 0, w: 2 / 3, h: 1 }, 300, 300, model);
  assert.ok(mask[150 * 300 + 100] > 250 && mask[10 * 300 + 10] < 5 && mask[150 * 300 + 290] < 5);
});
