(() => {
  'use strict';

  const engine = createEngine();
  const $ = (id) => document.getElementById(id);
  const all = (query, root = document) => [...root.querySelectorAll(query)];
  const MAX_DOTS = 30e6, MAX_SOURCE = 6000, STORE = 'laser-photo-prep';
  const COLOURS = {
    dark: { bare: [220, 191, 147], mark: [70, 48, 31] },
    light: { bare: [54, 60, 62], mark: [179, 184, 182] },
  };

  /* Laser settings are remembered between visits. Photos never are. */
  const guess = () => ({ dotMm: 0.14, lightest: 0.06, fromCard: false });
  const saved = Object.assign(
    { unit: 'mm', dpi: 254, marks: 'dark', burns: { dark: guess(), light: guess() }, speed: '', speedUnit: 's', power: '' },
    (() => { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } })(),
  );
  /* Wood and slate burn differently, so each kind of material keeps its own measurements. */
  const burns = () => saved.burns[saved.marks];
  /* Burn width is a fixed size on the material; the engine wants it in dot spacings. */
  const spacings = () => (burns().dotMm * saved.dpi) / 25.4;
  const dotWidth = () => Math.max(1, Math.min(3.5, spacings()));
  const remember = () => { try { localStorage.setItem(STORE, JSON.stringify(saved)); } catch { /* Private mode: settings last until the tab closes. */ } };

  let photo = null; // { name, bitmap, width, height }
  let widthMm = 100, tone = null, result = null, show = 'engraved', centre = { x: 0.5, y: 0.5 };
  const picks = { A: null, B: undefined }; // B is null when no square looks solid.

  const mmPer = () => (saved.unit === 'in' ? 25.4 : 1);
  const heightMm = () => (widthMm * photo.height) / photo.width;
  const round = (v, places) => String(+v.toFixed(places));

  /* ---------- Worker ---------- */

  function workerMain() {
    const E = createEngine();
    let source, light, lightKey;
    onmessage = ({ data: m }) => {
      if (m.source) { source = m.source; lightKey = ''; return; }
      const key = `${m.w}x${m.h}`;
      if (key !== lightKey) { light = E.toLightness(source, m.w, m.h); lightKey = key; }
      const tone = m.tone || E.autoAdjust(light);
      const cover = E.toCoverage(E.adjust(light, m.w, m.h, tone), { marks: m.marks, lightest: m.lightest });
      const { fired } = E.dither(cover, m.w, m.h, m.dot);
      const burn = Uint8Array.from(E.burnMap(fired, m.w, m.h, m.dot), (v) => Math.round(v * 255));
      postMessage({ ...m, tone, fired, burn }, [fired.buffer, burn.buffer]);
    };
  }
  const worker = new Worker(URL.createObjectURL(new Blob([`${createEngine};(${workerMain})()`], { type: 'text/javascript' })));
  let working = false, again = false, revision = 0;

  worker.onmessage = ({ data }) => {
    working = false;
    if (data.revision === revision) {
      result = data;
      if (!tone) { tone = data.tone; showTone(); }
      draw();
    }
    if (again) { again = false; render(); } else $('busy').textContent = '';
  };
  worker.onerror = () => { working = false; $('busy').textContent = ''; fail('Something went wrong while making the dots. Try a smaller size or a different photo.'); };

  /** Asks for fresh dots. While one request runs, only the newest later one is kept. */
  function render() {
    if (!photo) return;
    const ok = checkSize();
    $('savePng').disabled = $('saveLb').disabled = !ok;
    if (!ok) return;
    if (working) { again = true; return; }
    working = true;
    $('busy').textContent = 'Updating';
    worker.postMessage({ revision, ...engine.dotSize(widthMm, heightMm(), saved.dpi), dpi: saved.dpi, tone, marks: saved.marks, dot: dotWidth(), lightest: burns().lightest });
  }

  function checkSize() {
    const { w, h } = engine.dotSize(widthMm, heightMm(), saved.dpi);
    let text = '', ok = true;
    if (!(widthMm > 0) || !(saved.dpi >= 50 && saved.dpi <= 1200)) { ok = false; text = 'Enter a width above 0 and between 50 and 1200 dots per inch.'; }
    else if (w * h > MAX_DOTS) { ok = false; text = 'That is too many dots for a browser to work on. Make it smaller or use fewer dots per inch.'; }
    else if (w > photo.width * 1.5) text = `This photo is ${photo.width} pixels wide and the engraving needs ${w}. It will work, but may look soft.`;
    $('sizeNote').textContent = text;
    $('sizeNote').hidden = !text;
    return ok;
  }

  /* ---------- Opening a photo ---------- */

  function fail(text) { $('fileError').textContent = text; $('fileError').hidden = !text; }

  async function open(file) {
    if (!file) return;
    fail('');
    let bitmap;
    try { bitmap = await createImageBitmap(file); } catch { fail(`${file.name} could not be opened. Use a JPG, PNG or WebP photo.`); return; }
    const scale = Math.min(1, MAX_SOURCE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    photo = { name: file.name.replace(/\.[^.]+$/, '') || 'photo', bitmap, width: bitmap.width, height: bitmap.height };
    worker.postMessage({ source: { data, width, height } }, [data.buffer]);
    revision++;
    tone = null;
    result = null;
    centre = { x: 0.5, y: 0.4 };
    $('empty').hidden = true;
    $('preview').hidden = false;
    $('photoFields').disabled = false;
    showSize();
    draw();
    render();
  }

  $('file').addEventListener('change', (e) => { open(e.target.files[0]); e.target.value = ''; });
  addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dropping'); });
  addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
  addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dropping');
    if (e.dataTransfer.files[0]) { go('photo'); open(e.dataTransfer.files[0]); }
  });

  /* ---------- Settings ---------- */

  function showSize(skip) {
    const places = saved.unit === 'in' ? 2 : 1;
    if (skip !== 'width') $('width').value = round(widthMm / mmPer(), places);
    if (skip !== 'height') $('height').value = photo ? round(heightMm() / mmPer(), places) : '';
    $('unit').value = saved.unit;
    if (skip !== 'dpi') $('dpi').value = saved.dpi;
    const gap = saved.dpi > 0 ? round(25.4 / saved.dpi, 4) : '';
    $('spacing').textContent = gap && `${gap} mm between lines`;
    $('pngNote').textContent = `In your laser software, keep the image at this size, set ${round(saved.dpi, 2)} DPI (${gap} mm interval) and turn off its own dithering. That option may be called pass-through or threshold.${saved.marks === 'light' ? ' It is already reversed for this material, so leave any negative setting off.' : ''}`;
    $('cardDpi').textContent = round(saved.dpi, 2);
  }

  const label = (id, text) => { $(id).closest('label').querySelector('output').textContent = text; };
  const TONES = ['brightness', 'shadows', 'contrast', 'sharpness'];

  function showTone() {
    for (const id of TONES) { $(id).value = tone[id]; label(id, tone[id]); }
  }
  function showLaser() {
    const { dotMm, lightest, fromCard } = burns(), wide = spacings();
    $('dot').value = dotMm;
    $('lightest').value = lightest;
    label('dot', `${round(dotMm, 3)} mm`);
    label('lightest', `${round(lightest * 100, 1)}% covered`);
    $('laserSource').textContent = fromCard ? 'Measured from your test card.' : 'These are estimates. Burn a test card to measure your own laser.';
    const advice = wide < 0.98 ? 'Your dots are narrower than the space between lines, so dark areas will show gaps. Use more dots per inch.'
      : wide > 2.3 ? 'Your dots are more than twice as wide as the space between lines. Fewer dots per inch will look cleaner and burn faster.' : '';
    $('laserAdvice').textContent = advice;
    $('laserAdvice').hidden = !advice;
    for (const r of all('[name="marks"]')) r.checked = r.value === saved.marks;
    for (const b of all('[data-marks]')) b.setAttribute('aria-pressed', String(b.dataset.marks === saved.marks));
  }

  $('width').addEventListener('input', () => { widthMm = $('width').value * mmPer(); showSize('width'); render(); });
  $('height').addEventListener('input', () => { widthMm = ($('height').value * mmPer() * photo.width) / photo.height; showSize('height'); render(); });
  $('unit').addEventListener('change', () => { saved.unit = $('unit').value; remember(); showSize(); });
  $('dpi').addEventListener('input', () => {
    saved.dpi = +$('dpi').value;
    if (saved.dpi >= 50 && saved.dpi <= 1200) { remember(); drawCard(); }
    showSize('dpi');
    showLaser();
    render();
  });
  for (const id of TONES) $(id).addEventListener('input', () => { if (!tone) return; tone = { ...tone, [id]: +$(id).value }; label(id, tone[id]); render(); });
  $('auto').addEventListener('click', () => { tone = null; render(); });
  for (const [id, key] of [['dot', 'dotMm'], ['lightest', 'lightest']]) $(id).addEventListener('input', () => { Object.assign(burns(), { [key]: +$(id).value, fromCard: false }); remember(); showLaser(); render(); });
  const material = (marks) => { saved.marks = marks; Object.assign(picks, { A: null, B: undefined }); $('noneSolid').checked = false; remember(); showSize(); showLaser(); draw(); drawCard(); render(); };
  for (const r of all('[name="marks"]')) r.addEventListener('change', () => material(r.value));
  for (const b of all('[data-marks]')) b.addEventListener('click', () => material(b.dataset.marks));
  all('form').forEach((f) => f.addEventListener('submit', (e) => e.preventDefault()));

  /* Speed and power appear in both views and stay in step. */
  for (const box of all('[data-burn]')) {
    box.append($('burnFields').content.cloneNode(true));
    for (const input of all('[data-key]', box)) {
      input.value = saved[input.dataset.key];
      input.addEventListener('input', () => {
        saved[input.dataset.key] = input.value;
        remember();
        for (const other of all(`[data-key="${input.dataset.key}"]`)) { if (other !== input) other.value = input.value; other.removeAttribute('aria-invalid'); }
        all('[data-burn] .problem').forEach((p) => { p.hidden = true; });
      });
    }
  }

  function burnSettings(box) {
    const speed = +saved.speed / (saved.speedUnit === 'min' ? 60 : 1), power = +saved.power;
    const bad = [];
    if (!(speed > 0 && speed <= 20000)) bad.push('speed');
    if (!(power > 0 && power <= 100)) bad.push('power');
    if (!bad.length) return { speed, power };
    const problem = box.querySelector('.problem');
    problem.textContent = bad.length === 2 ? 'Enter a speed, and a power from 1 to 100.' : bad[0] === 'speed' ? 'Enter a speed above 0.' : 'Enter a power from 1 to 100.';
    problem.hidden = false;
    for (const key of bad) box.querySelector(`[data-key="${key}"]`).setAttribute('aria-invalid', 'true');
    box.querySelector(`[data-key="${bad[0]}"]`).focus();
    return null;
  }

  /* ---------- Preview ---------- */

  const linear = (v) => ((v / 255) <= 0.04045 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  const screen = (v) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);

  /** 256 steps from bare to burned, mixed as light so small dots look right from a distance. */
  function ramp({ bare, mark }) {
    const out = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      const [r, g, b] = [0, 1, 2].map((c) => Math.round(screen(linear(bare[c]) + (linear(mark[c]) - linear(bare[c])) * (i / 255))));
      out[i] = (255 << 24) | (b << 16) | (g << 8) | r;
    }
    return out;
  }

  /** Averages the burn map down to the canvas. */
  function paint(canvas, burn, w, h, colours) {
    const W = canvas.width, H = canvas.height, ctx = canvas.getContext('2d'), img = ctx.createImageData(W, H);
    const px = new Uint32Array(img.data.buffer), ramped = ramp(colours);
    // Whole-number sampling would beat against the dots and draw a grid that is not there.
    const across = engine.axis(w, W), sums = new Float32Array(W);
    engine.axis(h, H).forEach(({ at, weight }, y) => {
      sums.fill(0);
      at.forEach((row, k) => {
        for (let x = 0; x < W; x++) {
          const tap = across[x];
          let s = 0;
          for (let i = 0; i < tap.at.length; i++) s += burn[row * w + tap.at[i]] * tap.weight[i];
          sums[x] += s * weight[k];
        }
      });
      for (let x = 0; x < W; x++) px[y * W + x] = ramped[Math.min(255, Math.round(sums[x]))];
    });
    ctx.putImageData(img, 0, 0);
  }

  const css = ([r, g, b]) => `rgb(${r} ${g} ${b})`;
  const DOT_PX = 7;

  function draw() {
    if (!photo) return;
    const canvas = $('view'), bed = canvas.parentElement, style = getComputedStyle(bed);
    const roomW = bed.clientWidth - parseFloat(style.paddingLeft) * 2, roomH = bed.clientHeight - parseFloat(style.paddingTop) * 2;
    if (roomW <= 0 || roomH <= 0) return;
    const fit = Math.min(roomW / photo.width, roomH / photo.height), density = Math.min(2, devicePixelRatio || 1);
    const zoomed = show === 'dots' && result;
    const cssW = zoomed ? Math.min(roomW, (result.w * DOT_PX)) : photo.width * fit, cssH = zoomed ? Math.min(roomH, (result.h * DOT_PX)) : photo.height * fit;
    canvas.style.width = `${Math.round(cssW)}px`;
    canvas.style.height = `${Math.round(cssH)}px`;
    canvas.width = Math.max(1, Math.round(cssW * density));
    canvas.height = Math.max(1, Math.round(cssH * density));
    canvas.classList.toggle('pan', Boolean(zoomed));
    canvas.classList.toggle('enter', show === 'engraved' && Boolean(result));
    const ctx = canvas.getContext('2d'), colours = COLOURS[saved.marks];

    if (show === 'original' || !result) {
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(photo.bitmap, 0, 0, canvas.width, canvas.height);
      canvas.setAttribute('aria-label', 'Original photo');
      $('viewNote').textContent = '';
    } else if (show === 'engraved') {
      paint(canvas, result.burn, result.w, result.h, COLOURS[result.marks]);
      canvas.setAttribute('aria-label', 'Estimate of the engraved photo');
      $('viewNote').textContent = `Estimate of how it will look from arm’s length. ${result.w} × ${result.h} dots. Click anywhere to see them up close.`;
    } else {
      const cell = DOT_PX * density, across = canvas.width / cell, down = canvas.height / cell;
      const left = Math.max(0, Math.min(result.w - across, centre.x * result.w - across / 2)), topRow = Math.max(0, Math.min(result.h - down, centre.y * result.h - down / 2));
      centre = { x: (left + across / 2) / result.w, y: (topRow + down / 2) / result.h };
      ctx.fillStyle = css(colours.bare);
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = css(colours.mark);
      ctx.beginPath();
      const radius = (result.dot * cell) / 2;
      for (let y = Math.max(0, Math.floor(topRow) - 2); y < Math.min(result.h, topRow + down + 2); y++) for (let x = Math.max(0, Math.floor(left) - 2); x < Math.min(result.w, left + across + 2); x++) {
        if (!result.fired[y * result.w + x]) continue;
        const cx = (x + 0.5 - left) * cell, cy = (y + 0.5 - topRow) * cell;
        ctx.moveTo(cx + radius, cy);
        ctx.arc(cx, cy, radius, 0, 7);
      }
      ctx.fill();
      canvas.setAttribute('aria-label', 'Close view of the dots. Use the arrow keys to move around.');
      $('viewNote').textContent = 'Every dot at the width it should burn. Drag to look around.';
    }
  }

  function view(name) {
    show = name;
    for (const b of all('[data-show]')) b.setAttribute('aria-pressed', String(b.dataset.show === name));
    draw();
  }
  for (const b of all('[data-show]')) b.addEventListener('click', () => view(b.dataset.show));
  $('view').addEventListener('click', (e) => {
    if (show !== 'engraved' || !result) return;
    const box = $('view').getBoundingClientRect();
    centre = { x: (e.clientX - box.left) / box.width, y: (e.clientY - box.top) / box.height };
    view('dots');
  });

  let drag = null;
  const move = (dx, dy) => { centre = { x: centre.x - dx / DOT_PX / result.w, y: centre.y - dy / DOT_PX / result.h }; draw(); };
  $('view').addEventListener('pointerdown', (e) => { if (show === 'dots' && result) { drag = { x: e.clientX, y: e.clientY }; $('view').setPointerCapture(e.pointerId); } });
  $('view').addEventListener('pointermove', (e) => { if (drag) { move(e.clientX - drag.x, e.clientY - drag.y); drag = { x: e.clientX, y: e.clientY }; } });
  for (const t of ['pointerup', 'pointercancel']) $('view').addEventListener(t, () => { drag = null; });
  $('view').addEventListener('keydown', (e) => {
    const step = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[e.key];
    if (step && show === 'dots' && result) { e.preventDefault(); move(...step); }
  });

  /* ---------- Test card ---------- */

  let card = null;

  function drawCard() {
    if ($('card').hidden) { card = null; return; }
    card = engine.testCard(saved.dpi);
    const canvas = $('cardView');
    canvas.width = Math.round(canvas.clientWidth * Math.min(2, devicePixelRatio || 1));
    canvas.height = Math.round((canvas.width * card.h) / card.w);
    const colours = COLOURS[saved.marks];
    $('blank').style.background = css(colours.bare);
    paint(canvas, card.fired.map((v) => v * 255), card.w, card.h, colours);
    $('squares').replaceChildren(...card.squares.map((s) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('aria-label', `Square ${s.label}`);
      b.setAttribute('aria-pressed', String(picks[s.row] === s.share));
      Object.assign(b.style, { left: `${(s.x / card.w) * 100}%`, top: `${(s.y / card.h) * 100}%`, width: `${(s.size / card.w) * 100}%`, height: `${(s.size / card.h) * 100}%` });
      b.addEventListener('click', () => {
        picks[s.row] = s.share;
        if (s.row === 'B') $('noneSolid').checked = false;
        for (const [i, o] of all('#squares button').entries()) if (card.squares[i].row === s.row) o.setAttribute('aria-pressed', String(o === b));
        readCard();
      });
      return b;
    }));
    readCard();
  }

  $('noneSolid').addEventListener('change', (e) => {
    picks.B = e.target.checked ? null : undefined;
    for (const [i, o] of all('#squares button').entries()) if (card.squares[i].row === 'B') o.setAttribute('aria-pressed', 'false');
    readCard();
  });

  let measured = null;
  function readCard() {
    const ready = picks.A !== null && picks.B !== undefined;
    measured = null;
    $('useCard').disabled = !ready;
    if (!ready) {
      $('reading').textContent = picks.A !== null ? 'Now pick a square in row B.' : picks.B !== undefined ? 'Now pick a square in row A.' : 'Pick a square in each row to see your results.';
      return;
    }
    const dot = engine.dotWidthFromCard(picks.B);
    const patch = engine.burnMap(engine.plainDots(96, 96, picks.A), 96, 96, dot);
    measured = { dotMm: Math.round(((dot * 25.4) / saved.dpi) * 1000) / 1000, lightest: Math.min(0.3, Math.round((patch.reduce((s, v) => s + v, 0) / patch.length) * 200) / 200) };
    $('reading').textContent = `Your dots burn about ${round(measured.dotMm, 2)} mm wide, and the faintest mark that shows covers ${round(measured.lightest * 100, 1)}% of the surface.`;
  }

  $('useCard').addEventListener('click', () => {
    Object.assign(burns(), measured, { fromCard: true });
    remember();
    showLaser();
    go('photo');
    render();
  });

  /* ---------- Saving ---------- */

  function download(content, type, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  /** The dots for the current settings, once any update in progress has landed. */
  async function finished() {
    while (working || again) await new Promise((r) => setTimeout(r, 30));
    return result;
  }
  const savePng = async (d, dpi, name) => download(await engine.encodePng(d.fired, d.w, d.h, dpi), 'image/png', `${name}.png`);
  const saveLightburn = async (d, dpi, name, box) => {
    const burn = burnSettings(box);
    if (burn) download(await engine.lightburnFile({ fired: d.fired, w: d.w, h: d.h, dpi, ...burn }), 'application/xml', `${name}.lbrn2`);
  };

  $('savePng').addEventListener('click', async () => { const r = await finished(); if (r) savePng(r, r.dpi, `${photo.name}-engrave`); });
  $('saveLb').addEventListener('click', async () => { const r = await finished(); if (r) saveLightburn(r, r.dpi, `${photo.name}-engrave`, $('photo').querySelector('[data-burn]')); });
  $('cardPng').addEventListener('click', () => savePng(card, saved.dpi, 'laser-test-card'));
  $('cardLb').addEventListener('click', () => saveLightburn(card, saved.dpi, 'laser-test-card', $('card').querySelector('[data-burn]')));

  /* ---------- Views ---------- */

  function go(view) {
    for (const id of ['photo', 'card']) $(id).hidden = id !== view;
    for (const b of all('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === view));
    drawCard();
    draw();
    scrollTo(0, 0);
  }
  for (const b of all('[data-view]')) b.addEventListener('click', () => go(b.dataset.view));

  /** Real dots for the empty state: bare where the words sit, solid at the bottom. */
  function drawEmpty() {
    const canvas = $('emptyDots');
    if (!canvas.clientWidth) return;
    const w = Math.ceil(canvas.clientWidth / 3), h = Math.ceil(canvas.clientHeight / 3), words = $('empty').querySelector('.intro').offsetHeight / canvas.clientHeight;
    const cover = Float32Array.from({ length: w * h }, (_, i) => {
      const x = (i % w) / w, y = Math.floor(i / w) / h, start = Math.min(0.92, words - 0.02) - 0.55 * Math.max(0, x - 0.55);
      return y < start ? 0 : Math.min(1, ((y - start) / (1 - start)) ** 1.6 * 1.05 + 0.01);
    });
    const { fired } = engine.dither(cover, w, h, 1);
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d'), img = ctx.createImageData(w, h);
    fired.forEach((v, i) => { if (v) img.data.set([...COLOURS.dark.mark, 255], i * 4); });
    ctx.putImageData(img, 0, 0);
  }

  let settle;
  addEventListener('resize', () => { clearTimeout(settle); settle = setTimeout(() => { drawEmpty(); draw(); drawCard(); }, 120); });

  showSize();
  showLaser();
  drawEmpty();
  document.fonts.ready.then(drawEmpty);
})();
