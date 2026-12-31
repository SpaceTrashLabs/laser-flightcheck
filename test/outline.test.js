const test = require('node:test');
const assert = require('node:assert/strict');
const { createEngine } = require('../engine.js');

const E = createEngine();
const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: wanted ${b}, got ${a}`);
const area = (loop) => Math.abs(loop.reduce((s, [x, y], i) => { const [u, v] = loop[(i + 1) % loop.length]; return s + x * v - u * y; }, 0) / 2);
const box = (loop) => ({ left: Math.min(...loop.map((p) => p[0])), right: Math.max(...loop.map((p) => p[0])), top: Math.min(...loop.map((p) => p[1])), bottom: Math.max(...loop.map((p) => p[1])) });

/** Mask with 1 where inside(x, y) holds, at 10 dots per mm. */
const mask = (w, h, inside) => Float32Array.from({ length: w * h }, (_, i) => (inside((i % w) + 0.5, Math.floor(i / w) + 0.5) ? 1 : 0));

test('dragging a crop corner resizes from the opposite corner and stops at the photo edge', () => {
  const start = { x: 0.2, y: 0.2, w: 0.5, h: 0.5 };
  assert.deepEqual(E.moveCrop(start, 'se', 0.1, 0.05), { x: 0.2, y: 0.2, w: 0.6, h: 0.55 });
  const far = E.moveCrop(start, 'nw', -5, -5);
  near(far.x, 0, 1e-9, 'x'); near(far.y, 0, 1e-9, 'y'); near(far.w, 0.7, 1e-9, 'w');
  const tiny = E.moveCrop(start, 'e', -5, 0);
  assert.ok(tiny.w > 0.01 && tiny.x === 0.2 && tiny.h === 0.5);
});

test('moving a crop keeps its size and stays on the photo', () => {
  const c = E.moveCrop({ x: 0.2, y: 0.2, w: 0.5, h: 0.4 }, 'move', 9, -9);
  near(c.x, 0.5, 1e-9, 'x'); near(c.y, 0, 1e-9, 'y'); near(c.w, 0.5, 1e-9, 'w'); near(c.h, 0.4, 1e-9, 'h');
});

test('a fixed shape is kept from every corner, even against the photo edge', () => {
  for (const handle of ['nw', 'ne', 'sw', 'se']) for (const d of [-2, -0.1, 0.07, 2]) {
    const c = E.moveCrop({ x: 0.3, y: 0.3, w: 0.4, h: 0.2 }, handle, d, d / 3, 2);
    near(c.w / c.h, 2, 1e-6, `${handle} ${d} shape`);
    assert.ok(c.x >= -1e-9 && c.y >= -1e-9 && c.x + c.w <= 1 + 1e-9 && c.y + c.h <= 1 + 1e-9, `${handle} ${d} off the photo`);
  }
});

test('a fixed shape grows and shrinks when only one direction is dragged', () => {
  const start = { x: 0.2, y: 0.2, w: 0.4, h: 0.2 };
  near(E.moveCrop(start, 'se', -0.1, 0, 2).w, 0.3, 1e-9, 'narrower');
  near(E.moveCrop(start, 'se', 0, -0.05, 2).h, 0.15, 1e-9, 'shorter');
  near(E.moveCrop(start, 'nw', 0, -0.05, 2).h, 0.25, 1e-9, 'taller');
});

test('choosing a shape reshapes the crop around its middle and fits the photo', () => {
  const c = E.shapeCrop({ x: 0.4, y: 0.4, w: 0.2, h: 0.2 }, 4);
  near(c.w / c.h, 4, 1e-6, 'shape'); near(c.x + c.w / 2, 0.5, 1e-6, 'middle'); near(c.w * c.h, 0.04, 1e-6, 'area');
  const full = E.shapeCrop({ x: 0, y: 0, w: 1, h: 1 }, 0.5);
  near(full.h, 1, 1e-6, 'height'); near(full.w, 0.5, 1e-6, 'width');
});

test('rectangle outline sits the gap outside the picture, with a rounded corner that fits', () => {
  const o = E.outline({ shape: 'rect', width: 100, height: 60, gap: 5, corner: 8 });
  assert.deepEqual([o.left, o.top, o.right, o.bottom, o.corner], [-5, -5, 105, 65, 8]);
  assert.equal(E.outline({ shape: 'rect', width: 100, height: 20, gap: 0, corner: 500 }).corner, 10);
});

test('oval outline sits the gap outside the picture', () => {
  const o = E.outline({ shape: 'oval', width: 100, height: 60, gap: 2 });
  assert.deepEqual([o.left, o.top, o.right, o.bottom], [-2, -2, 102, 62]);
});

test('subject outline follows a disc at the asked distance', () => {
  for (const gap of [0, 3]) {
    const o = E.outline({ shape: 'subject', width: 60, height: 40, gap, alpha: mask(600, 400, (x, y) => Math.hypot(x - 300, y - 200) < 100), w: 600, h: 400 });
    assert.equal(o.loops.length, 1);
    const b = box(o.loops[0]), r = 10 + gap;
    near(b.left, 30 - r, 0.15, 'left'); near(b.right, 30 + r, 0.15, 'right'); near(b.top, 20 - r, 0.15, 'top'); near(b.bottom, 20 + r, 0.15, 'bottom');
    near(area(o.loops[0]), Math.PI * r * r, Math.PI * r * r * 0.02, 'area');
    for (const [x, y] of o.loops[0]) near(Math.hypot(x - 30, y - 20), r, 0.15, 'distance from the middle');
    near(o.left, b.left, 1e-9, 'bounds'); near(o.bottom, b.bottom, 1e-9, 'bounds');
    assert.ok(o.loops[0].length < 400, `${o.loops[0].length} points is too many for a circle`);
  }
});

test('a subject cut off by the photo edge still gets a closed outline outside the picture', () => {
  const o = E.outline({ shape: 'subject', width: 40, height: 40, gap: 4, alpha: mask(400, 400, (x, y) => y > 200 && x > 100 && x < 300), w: 400, h: 400 });
  near(o.bottom, 44, 0.2, 'bottom'); near(o.top, 16, 0.2, 'top'); near(o.left, 6, 0.2, 'left');
});

test('holes are ignored, separate subjects stay separate, and a wide enough gap joins them', () => {
  const ring = mask(400, 400, (x, y) => { const r = Math.hypot(x - 200, y - 200); return r < 150 && r > 80; });
  assert.equal(E.outline({ shape: 'subject', width: 40, height: 40, gap: 1, alpha: ring, w: 400, h: 400 }).loops.length, 1);
  const two = mask(400, 200, (x, y) => Math.min(Math.hypot(x - 100, y - 100), Math.hypot(x - 300, y - 100)) < 60);
  assert.equal(E.outline({ shape: 'subject', width: 40, height: 20, gap: 1, alpha: two, w: 400, h: 200 }).loops.length, 2);
  assert.equal(E.outline({ shape: 'subject', width: 40, height: 20, gap: 5, alpha: two, w: 400, h: 200 }).loops.length, 1);
});

test('an empty subject gives no outline', () => {
  assert.equal(E.outline({ shape: 'subject', width: 40, height: 40, gap: 2, alpha: new Float32Array(1600), w: 40, h: 40 }), null);
});

test('subject outline on a very large picture is quick', () => {
  const alpha = mask(4000, 4000, (x, y) => Math.hypot(x - 2000, y - 2000) < 1500), t0 = performance.now();
  E.outline({ shape: 'subject', width: 400, height: 400, gap: 5, alpha, w: 4000, h: 4000 });
  assert.ok(performance.now() - t0 < 2000);
});

test('the picture is trimmed to the shape being cut', () => {
  const at = (m, x, y) => m[y * 200 + x];
  const oval = E.trim({ shape: 'oval', width: 20, height: 10, gap: 3 }, 200, 100);
  assert.deepEqual([at(oval, 0, 0), at(oval, 199, 99), at(oval, 100, 50), at(oval, 100, 1)], [0, 0, 1, 1]);
  const round = E.trim({ shape: 'rect', width: 20, height: 10, gap: 1, corner: 3 }, 200, 100);
  assert.deepEqual([at(round, 0, 0), at(round, 20, 0), at(round, 0, 50)], [0, 1, 1]);
  // The gap already clears the corner, so nothing needs trimming.
  assert.equal(E.trim({ shape: 'rect', width: 20, height: 10, gap: 3, corner: 3 }, 200, 100), null);
  assert.equal(E.trim({ shape: 'subject', gap: 3 }, 200, 100), null);
});

const fired = new Uint8Array(100 * 50);
const base = { fired, w: 100, h: 50, dpi: 25.4, speed: 100, power: 20 };

test('LightBurn file cuts after engraving, on its own layer, lined up with the picture', async () => {
  const outline = E.outline({ shape: 'rect', width: 100, height: 50, gap: 5, corner: 4 });
  const xml = await E.lightburnFile({ ...base, cut: { outline, speed: 8, power: 90 } });
  const layer = xml.match(/<CutSetting type="Cut">[\s\S]*?<\/CutSetting>/)[0], val = (tag) => layer.match(new RegExp(`<${tag} Value="([^"]+)"`))[1];
  assert.deepEqual([val('index'), val('speed'), val('minPower'), val('maxPower'), val('priority')], ['1', '8', '90', '90', '1']);
  const place = (type) => xml.match(new RegExp(`<Shape Type="${type}"[^>]*>\\s*<XForm>1 0 0 1 ([\\d.]+) ([\\d.]+)<`)).slice(1).map(Number);
  assert.deepEqual(place('Rect'), place('Bitmap'));
  assert.match(xml, /<Shape Type="Rect" CutIndex="1" W="110" H="60" Cr="4">/);
  assert.ok(place('Rect')[0] - 55 >= 0 && place('Rect')[1] - 30 >= 0, 'outline runs off the bed');
});

test('LightBurn file writes ovals and closed paths the way LightBurn does, right way up', async () => {
  const oval = await E.lightburnFile({ ...base, cut: { outline: E.outline({ shape: 'oval', width: 100, height: 50, gap: 1 }), speed: 8, power: 90 } });
  assert.match(oval, /<Shape Type="Ellipse" CutIndex="1" Rx="51" Ry="26">/);
  const outline = { shape: 'subject', left: -2, top: -1, right: 30, bottom: 20, loops: [[[-2, -1], [30, -1], [30, 20]]] };
  const xml = await E.lightburnFile({ ...base, cut: { outline, speed: 8, power: 90 } });
  // LightBurn measures up from the bottom, so the top of the picture has the largest y.
  assert.match(xml, /<VertList>V10 61c0x1c1x1V42 61c0x1c1x1V42 40c0x1c1x1<\/VertList>\s*<PrimList>LineClosed<\/PrimList>/);
  assert.match(xml, /<Shape Type="Bitmap"[^>]*>\s*<XForm>1 0 0 1 62 35</);
});

test('LightBurn file refuses missing cut settings, and has no cut layer without an outline', async () => {
  const outline = E.outline({ shape: 'oval', width: 10, height: 10, gap: 0 });
  await assert.rejects(E.lightburnFile({ ...base, cut: { outline, speed: 0, power: 50 } }), RangeError);
  await assert.rejects(E.lightburnFile({ ...base, cut: { outline, speed: 5, power: 101 } }), RangeError);
  assert.doesNotMatch(await E.lightburnFile(base), /type="Cut"/);
});

test('SVG holds the picture and the cut line at true size in the same place', async () => {
  const svg = await E.svgFile({ fired, w: 100, h: 50, dpi: 25.4, outline: E.outline({ shape: 'rect', width: 100, height: 50, gap: 5, corner: 4 }) });
  assert.match(svg, /<svg [^>]*width="110mm" height="60mm" viewBox="-5 -5 110 60"/);
  assert.match(svg, /<image x="0" y="0" width="100" height="50"[^>]*xlink:href="data:image\/png;base64,/);
  assert.match(svg, /xmlns:xlink="http:\/\/www.w3.org\/1999\/xlink"/);
  assert.match(svg, /<rect x="-5" y="-5" width="110" height="60" rx="4"[^>]*stroke="#ff0000"/);
  const path = await E.svgFile({ fired, w: 100, h: 50, dpi: 25.4, outline: { shape: 'subject', left: 1, top: 1, right: 9, bottom: 9, loops: [[[1, 1], [9, 1], [9, 9]], [[2, 2], [3, 2], [3, 3]]] } });
  assert.match(path, /d="M1 1L9 1L9 9ZM2 2L3 2L3 3Z"/);
  // The page can be wider than the outline, but never cuts the picture off.
  assert.match(path, /viewBox="0 0 100 50"/);
  assert.match(await E.svgFile({ fired, w: 100, h: 50, dpi: 25.4, outline: E.outline({ shape: 'oval', width: 100, height: 50, gap: 1 }) }), /<ellipse cx="50" cy="25" rx="51" ry="26"/);
});
