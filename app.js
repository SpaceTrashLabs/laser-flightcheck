(() => {
  'use strict';

  const engine = createEngine();
  const $ = (id) => document.getElementById(id);
  const all = (query, root = document) => [...root.querySelectorAll(query)];
  const MAX_DOTS = 30e6, MAX_SOURCE = 6000, MAX_MASK = 2000, STORE = 'laser-photo-prep';
  const COLOURS = {
    dark: { bare: [220, 191, 147], mark: [70, 48, 31] },
    light: { bare: [54, 60, 62], mark: [179, 184, 182] },
  };

  /* Laser settings are remembered between visits. Photos never are. */
  const guess = () => ({ dotMm: 0.14, lightest: 0.06, fromCard: false });
  const saved = Object.assign(
    { unit: 'mm', dpi: 254, marks: 'dark', burns: { dark: guess(), light: guess() }, speed: '', speedUnit: 's', power: '', gap: 3, corner: 3, cutSpeed: '', cutPower: '' },
    (() => { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } })(),
  );
  /* Wood and slate burn differently, so each kind of material keeps its own measurements. */
  const burns = () => saved.burns[saved.marks];
  /* Burn width is a fixed size on the material; the engine wants it in dot spacings. */
  const spacings = () => (burns().dotMm * saved.dpi) / 25.4;
  const dotWidth = () => Math.max(1, Math.min(3.5, spacings()));
  const remember = () => { try { localStorage.setItem(STORE, JSON.stringify(saved)); } catch { /* Private mode: settings last until the tab closes. */ } };

  const WHOLE = { x: 0, y: 0, w: 1, h: 1 };
  let photo = null; // { name, bitmap, width, height, clear }, where clear means it already has see-through parts.
  let crop = WHOLE, shape = '';
  let widthMm = 100, tone = null, autoTone = true, result = null, show = 'engraved', centre = { x: 0.5, y: 0.5 };
  const picks = { A: null, B: undefined }; // B is null when no square looks solid.

  const mmPer = () => (saved.unit === 'in' ? 25.4 : 1);
  const heightMm = () => (widthMm * crop.h * photo.height) / (crop.w * photo.width);
  const round = (v, places) => String(+v.toFixed(places));

  /* ---------- Worker ---------- */

  function workerMain() {
    const E = createEngine(), B = createBackground(E);
    let source, mask, light, clear, alpha, lightKey, alphaKey;
    const both = (a, b) => (a && b ? a.map((v, i) => v * b[i]) : a || b);
    onmessage = async ({ data: m }) => {
      if (m.source) { source = m.source; mask = null; lightKey = ''; return; }
      if ('mask' in m) { mask = m.mask; alphaKey = ''; return; }
      if (m.find) {
        let subject;
        try { subject = await B.findSubject(source, m.find.crop, m.find.w, m.find.h, m.find.model); } catch { /* Left undefined, which the page reports. */ }
        postMessage({ found: true, subject });
        return;
      }
      const { w, h, crop } = m, key = [w, h, crop.x, crop.y, crop.w, crop.h].join();
      if (key !== lightKey) { light = E.toLightness(source, w, h, crop); clear = E.toAlpha(source, w, h, crop); lightKey = key; alphaKey = ''; }
      if (key !== alphaKey) { alpha = both(clear, mask && E.resize(mask.data, mask.width, mask.height, w, h, crop).map((v) => v / 255)); alphaKey = key; }
      const tone = m.tone || E.autoAdjust(light, alpha);
      const cover = E.toCoverage(E.adjust(light, w, h, tone), { marks: m.marks, lightest: m.lightest });
      const cut = m.cut && { ...m.cut, width: m.widthMm, height: m.heightMm }, kept = both(alpha, cut && E.trim(cut, w, h));
      const { fired } = E.dither(kept ? E.keep(cover, kept) : cover, w, h, m.dot);
      const burn = Uint8Array.from(E.burnMap(fired, w, h, m.dot), (v) => Math.round(v * 255));
      const outline = cut && E.outline({ ...cut, alpha: alpha || new Float32Array(w * h).fill(1), w, h });
      postMessage({ ...m, tone, fired, burn, outline }, [fired.buffer, burn.buffer]);
    };
  }
  const worker = new Worker(URL.createObjectURL(new Blob([`${createEngine};${createBackground};(${workerMain})()`], { type: 'text/javascript' })));
  let working = false, again = false, revision = 0, found = null;

  const showBusy = () => { $('busy').textContent = found ? 'Finding the subject' : working ? 'Updating' : ''; };
  worker.onmessage = ({ data }) => {
    if (data.found) { found(data.subject); return; }
    working = false;
    if (data.revision === revision) {
      result = data;
      if (!tone) { tone = data.tone; showTone(); }
      showPiece();
      draw();
    }
    if (again) { again = false; render(); } else showBusy();
  };
  worker.onerror = () => { working = false; found?.(); showBusy(); fail('Something went wrong while making the dots. Try a smaller size or a different photo.'); };

  /** Asks for fresh dots. While one request runs, only the newest later one is kept. */
  function render() {
    if (!photo) return;
    const ok = checkSize();
    $('savePng').disabled = $('saveLb').disabled = $('saveSvg').disabled = !ok;
    if (!ok) return;
    if (working) { again = true; return; }
    working = true;
    showBusy();
    worker.postMessage({ revision, ...engine.dotSize(widthMm, heightMm(), saved.dpi), widthMm, heightMm: heightMm(), crop, dpi: saved.dpi, tone, marks: saved.marks, dot: dotWidth(), lightest: burns().lightest, cut: shape ? { shape, gap: saved.gap, corner: saved.corner } : null });
  }

  function checkSize() {
    const { w, h } = engine.dotSize(widthMm, heightMm(), saved.dpi);
    let text = '', ok = true;
    if (!(widthMm > 0) || !(saved.dpi >= 50 && saved.dpi <= 1200)) { ok = false; text = 'Enter a width above 0 and between 50 and 1200 dots per inch.'; }
    else if (w * h > MAX_DOTS) { ok = false; text = 'That is too many dots for a browser to work on. Make it smaller or use fewer dots per inch.'; }
    else if (w > crop.w * photo.width * 1.5) text = `${crop.w < 1 ? 'The cropped photo' : 'This photo'} is ${Math.round(crop.w * photo.width)} pixels wide and the engraving needs ${w}. It will work, but may look soft.`;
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
    let clear = false;
    for (let i = 3; i < data.length && !clear; i += 4) clear = data[i] < 250;
    photo = { name: file.name.replace(/\.[^.]+$/, '') || 'photo', bitmap, width: bitmap.width, height: bitmap.height, clear };
    worker.postMessage({ source: { data, width, height } }, [data.buffer]);
    crop = WHOLE;
    mask = searched = null;
    if (shape === 'subject' && !clear) shape = '';
    $('empty').hidden = true;
    stopEditing();
    showSubject();
    showOutline();
    changed();
  }

  /** Starts again from the current crop and mask. Sliders the person has moved stay where they are. */
  function changed() {
    revision++;
    if (autoTone) tone = null;
    result = null;
    centre = { x: 0.5, y: 0.4 };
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
    showOutline(skip);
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
  $('unit').addEventListener('change', () => { saved.unit = $('unit').value; remember(); showSize(); showPiece(); });
  $('dpi').addEventListener('input', () => {
    saved.dpi = +$('dpi').value;
    if (saved.dpi >= 50 && saved.dpi <= 1200) { remember(); drawCard(); }
    showSize('dpi');
    showLaser();
    render();
  });
  for (const id of TONES) $(id).addEventListener('input', () => { if (!tone) return; autoTone = false; tone = { ...tone, [id]: +$(id).value }; label(id, tone[id]); render(); });
  $('auto').addEventListener('click', () => { autoTone = true; tone = null; render(); });
  for (const [id, key] of [['dot', 'dotMm'], ['lightest', 'lightest']]) $(id).addEventListener('input', () => { Object.assign(burns(), { [key]: +$(id).value, fromCard: false }); remember(); showLaser(); render(); });
  const material = (marks) => { saved.marks = marks; Object.assign(picks, { A: null, B: undefined }); $('noneSolid').checked = false; remember(); showSize(); showLaser(); draw(); drawCard(); render(); };
  for (const r of all('[name="marks"]')) r.addEventListener('change', () => material(r.value));
  for (const b of all('[data-marks]')) b.addEventListener('click', () => material(b.dataset.marks));
  all('form').forEach((f) => f.addEventListener('submit', (e) => e.preventDefault()));

  /* Speed and power appear in both views and stay in step. */
  for (const box of all('[data-burn]')) box.append($('burnFields').content.cloneNode(true));
  const showCutUnit = () => { $('cutUnit').textContent = saved.speedUnit === 'min' ? 'mm/min' : 'mm/s'; };
  showCutUnit();
  for (const input of all('[data-key]')) {
    input.value = saved[input.dataset.key];
    input.addEventListener('input', () => {
      saved[input.dataset.key] = input.value;
      remember();
      showCutUnit();
      for (const other of all(`[data-key="${input.dataset.key}"]`)) { if (other !== input) other.value = input.value; other.removeAttribute('aria-invalid'); }
      all('.burn .problem').forEach((p) => { p.hidden = true; });
    });
  }

  /** Speed in mm/s and power from a box of fields, or null after pointing out what is missing. */
  function burnSettings(box, speedKey = 'speed', powerKey = 'power') {
    const speed = +saved[speedKey] / (saved.speedUnit === 'min' ? 60 : 1), power = +saved[powerKey], cutting = speedKey === 'cutSpeed' ? 'cutting ' : '';
    const bad = [];
    if (!(speed > 0 && speed <= 20000)) bad.push(speedKey);
    if (!(power > 0 && power <= 100)) bad.push(powerKey);
    if (!bad.length) return { speed, power };
    const problem = box.querySelector('.problem');
    problem.textContent = bad.length === 2 ? `Enter a ${cutting}speed, and a power from 1 to 100.` : bad[0] === speedKey ? `Enter a ${cutting}speed above 0.` : `Enter a ${cutting}power from 1 to 100.`;
    problem.hidden = false;
    for (const key of bad) box.querySelector(`[data-key="${key}"]`).setAttribute('aria-invalid', 'true');
    box.querySelector(`[data-key="${bad[0]}"]`).focus();
    return null;
  }

  /* ---------- Cut outline ---------- */

  function showOutline(skip) {
    const places = saved.unit === 'in' ? 3 : 1;
    $('shape').value = shape;
    for (const id of ['gap', 'corner']) if (skip !== id) $(id).value = round(saved[id] / mmPer(), places);
    $('outlineFields').hidden = !shape;
    $('cornerField').hidden = shape !== 'rect';
    $('svgPart').hidden = $('cutBurn').hidden = !shape;
    if (!shape) $('pieceNote').textContent = 'Adds a line to cut the finished piece out.';
  }

  /** Says how big the cut piece is, once the outline is known. */
  function showPiece() {
    if (!shape || !result?.cut) return;
    const o = result.outline, size = (v) => round(v / mmPer(), saved.unit === 'in' ? 2 : 1), pieces = o?.loops?.length || 1;
    $('pieceNote').textContent = !o ? 'Nothing is left to cut around. Bring some of the photo back first.'
      : `The finished piece is ${size(o.right - o.left)} × ${size(o.bottom - o.top)} ${saved.unit}.${pieces > 1 ? ` It comes out as ${pieces} separate pieces. More space around the subject can join them.` : ''}`;
  }

  $('shape').addEventListener('change', async () => {
    shape = $('shape').value;
    showOutline();
    if (shape === 'subject' && !mask && !photo.clear) await findSubject();
    render();
  });
  for (const id of ['gap', 'corner']) $(id).addEventListener('input', () => {
    const v = $(id).value * mmPer();
    if (!(v >= 0 && v <= 200)) return;
    saved[id] = v;
    remember();
    render();
  });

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
  const DOT_PX = 7, CUT_LINE = '#d92414';
  let place = WHOLE; // Where the picture sits in the preview, in shares of the canvas.

  function outlinePath(o, scale, left, top) {
    const path = new Path2D(), x = (v) => (v - left) * scale, y = (v) => (v - top) * scale, wide = (o.right - o.left) * scale, tall = (o.bottom - o.top) * scale;
    if (o.shape === 'rect') path.roundRect(x(o.left), y(o.top), wide, tall, o.corner * scale);
    else if (o.shape === 'oval') path.ellipse(x(o.left) + wide / 2, y(o.top) + tall / 2, wide / 2, tall / 2, 0, 0, 7);
    else for (const loop of o.loops) { loop.forEach(([px, py], i) => path[i ? 'lineTo' : 'moveTo'](x(px), y(py))); path.closePath(); }
    return path;
  }

  function draw() {
    if (!photo) return;
    const canvas = $('view'), bed = canvas.parentElement, style = getComputedStyle(bed);
    const roomW = bed.clientWidth - parseFloat(style.paddingLeft) * 2, roomH = bed.clientHeight - parseFloat(style.paddingTop) * 2;
    if (roomW <= 0 || roomH <= 0) return;
    const density = Math.min(2, devicePixelRatio || 1), zoomed = show === 'dots' && result, cut = show === 'engraved' && result?.outline;
    // What to show, in mm from the picture's corner: the picture, and the piece around it when there is one.
    const w = result ? result.widthMm : widthMm, h = result ? result.heightMm : heightMm();
    const left = cut ? Math.min(0, cut.left) : 0, top = cut ? Math.min(0, cut.top) : 0, wide = (cut ? Math.max(w, cut.right) : w) - left, tall = (cut ? Math.max(h, cut.bottom) : h) - top;
    const fit = Math.min(roomW / wide, roomH / tall);
    const cssW = zoomed ? Math.min(roomW, (result.w * DOT_PX)) : wide * fit, cssH = zoomed ? Math.min(roomH, (result.h * DOT_PX)) : tall * fit;
    canvas.style.width = `${Math.round(cssW)}px`;
    canvas.style.height = `${Math.round(cssH)}px`;
    canvas.width = Math.max(1, Math.round(cssW * density));
    canvas.height = Math.max(1, Math.round(cssH * density));
    canvas.classList.toggle('pan', Boolean(zoomed));
    canvas.classList.toggle('enter', show === 'engraved' && Boolean(result));
    canvas.classList.toggle('piece', Boolean(cut));
    place = { x: -left / wide, y: -top / tall, w: w / wide, h: h / tall };
    const ctx = canvas.getContext('2d'), colours = COLOURS[saved.marks];

    if (show === 'original' || !result) {
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(photo.bitmap, crop.x * photo.width, crop.y * photo.height, crop.w * photo.width, crop.h * photo.height, 0, 0, canvas.width, canvas.height);
      canvas.setAttribute('aria-label', 'Original photo');
      $('viewNote').textContent = '';
    } else if (show === 'engraved') {
      if (cut) {
        const scale = canvas.width / wide, sheet = document.createElement('canvas'), piece = outlinePath(cut, scale, left, top);
        sheet.width = Math.max(1, Math.round(w * scale));
        sheet.height = Math.max(1, Math.round(h * scale));
        paint(sheet, result.burn, result.w, result.h, COLOURS[result.marks]);
        ctx.save();
        ctx.clip(piece);
        ctx.fillStyle = css(COLOURS[result.marks].bare);
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(sheet, Math.round(-left * scale), Math.round(-top * scale));
        ctx.strokeStyle = CUT_LINE;
        ctx.lineWidth = 3 * density;
        ctx.stroke(piece);
        ctx.restore();
      } else paint(canvas, result.burn, result.w, result.h, COLOURS[result.marks]);
      canvas.setAttribute('aria-label', cut ? 'Estimate of the engraved photo, cut out' : 'Estimate of the engraved photo');
      $('viewNote').textContent = `Estimate of how it will look from arm’s length. ${result.w} × ${result.h} dots. Click anywhere to see them up close.${cut ? ' The red edge is the cut line.' : ''}`;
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
    centre = { x: ((e.clientX - box.left) / box.width - place.x) / place.w, y: ((e.clientY - box.top) / box.height - place.y) / place.h };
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

  /* ---------- Crop and background ---------- */

  let mask = null; // Canvas the shape of the whole photo. Solid where the photo is kept.
  let searched = null; // The crop the mask was made for. Outside it the mask knows nothing.
  let editing = '', draft = WHOLE, undo = [];

  function startEditing(mode) {
    editing = mode;
    $('preview').hidden = true;
    $('editor').hidden = false;
    $('cropBar').hidden = $('cropBox').hidden = mode !== 'crop';
    $('brushBar').hidden = mode !== 'brush';
    $('pane').classList.toggle('brushing', mode === 'brush');
    $('photoFields').disabled = true;
    $('editor').scrollIntoView({ block: 'nearest' });
    drawEditor();
  }
  function stopEditing() {
    editing = '';
    undo = [];
    $('editor').hidden = true;
    $('preview').hidden = false;
    $('photoFields').disabled = false;
  }

  function drawEditor() {
    if (!editing) return;
    const pane = $('pane'), bed = pane.parentElement, style = getComputedStyle(bed), area = editing === 'crop' ? WHOLE : crop;
    const w = area.w * photo.width, h = area.h * photo.height, density = Math.min(2, devicePixelRatio || 1);
    const fit = Math.min((bed.clientWidth - parseFloat(style.paddingLeft) * 2) / w, (bed.clientHeight - parseFloat(style.paddingTop) * 2) / h);
    if (!(fit > 0)) return;
    const canvas = $('editView'), W = Math.max(1, Math.round(w * fit * density)), H = Math.max(1, Math.round(h * fit * density));
    if (canvas.width !== W || canvas.height !== H) Object.assign(canvas, { width: W, height: H });
    canvas.style.width = `${W / density}px`;
    canvas.style.height = `${H / density}px`;
    const ctx = canvas.getContext('2d'), whole = (c, image, iw, ih) => c.drawImage(image, area.x * iw, area.y * ih, area.w * iw, area.h * ih, 0, 0, W, H);
    ctx.clearRect(0, 0, W, H);

    if (editing === 'crop') {
      whole(ctx, photo.bitmap, photo.width, photo.height);
      ctx.fillStyle = 'rgb(27 33 35 / 0.65)';
      ctx.beginPath();
      ctx.rect(0, 0, W, H);
      ctx.rect(draft.x * W, draft.y * H, draft.w * W, draft.h * H);
      ctx.fill('evenodd');
      const box = $('cropBox');
      Object.assign(box.style, { left: `${draft.x * 100}%`, top: `${draft.y * 100}%`, width: `${draft.w * 100}%`, height: `${draft.h * 100}%` });
      box.classList.toggle('fixed', Boolean(ratio()));
      $('editNote').textContent = `${Math.round(draft.w * photo.width)} × ${Math.round(draft.h * photo.height)} pixels. Drag a handle to resize, or drag inside to move it.`;
    } else {
      // Removed parts stay faintly visible so there is something to paint back.
      const layer = document.createElement('canvas'), top = layer.getContext('2d');
      Object.assign(layer, { width: W, height: H });
      whole(top, mask, mask.width, mask.height);
      top.globalCompositeOperation = 'source-in';
      whole(top, photo.bitmap, photo.width, photo.height);
      ctx.globalAlpha = 0.18;
      whole(ctx, photo.bitmap, photo.width, photo.height);
      ctx.globalAlpha = 1;
      ctx.drawImage(layer, 0, 0);
      $('editNote').textContent = 'Faded parts will be left blank. Paint over the photo to remove more or bring some back.';
    }
  }

  /* Crop */

  let onSide = false;
  /** The chosen shape as width over height, measured in shares of the photo. Zero when any shape will do. */
  function ratio() {
    const v = $('ratio').value, wide = v === 'photo' ? photo.width / photo.height : +v;
    return wide ? ((onSide ? 1 / wide : wide) * photo.height) / photo.width : 0;
  }
  const setDraft = (next) => { draft = next; drawEditor(); };

  $('cropStart').addEventListener('click', () => {
    draft = crop;
    $('ratio').value = '';
    onSide = false;
    startEditing('crop');
    $('cropBox').focus({ preventScroll: true });
  });
  $('ratio').addEventListener('change', () => {
    // Tall photos start with tall shapes.
    onSide = $('ratio').value !== 'photo' && draft.w * photo.width < draft.h * photo.height;
    setDraft(ratio() ? engine.shapeCrop(draft, ratio()) : draft);
  });
  $('turn').addEventListener('click', () => {
    onSide = !onSide;
    const pixels = (draft.w * photo.width) / (draft.h * photo.height);
    setDraft(engine.shapeCrop(draft, ratio() || photo.height / photo.width / pixels));
  });
  $('cropAll').addEventListener('click', () => { $('ratio').value = ''; setDraft(WHOLE); });
  $('cropCancel').addEventListener('click', () => { stopEditing(); draw(); $('cropStart').focus(); });
  $('cropDone').addEventListener('click', async () => {
    const same = ['x', 'y', 'w', 'h'].every((k) => draft[k] === crop[k]);
    stopEditing();
    $('cropStart').focus();
    if (same) { draw(); return; }
    crop = draft;
    changed();
    const inside = searched && crop.x >= searched.x && crop.y >= searched.y && crop.x + crop.w <= searched.x + searched.w && crop.y + crop.h <= searched.y + searched.h;
    if (mask && !inside) await findSubject();
  });

  let grip = null;
  $('cropBox').addEventListener('pointerdown', (e) => {
    grip = { handle: e.target.dataset.handle || 'move', x: e.clientX, y: e.clientY, from: draft };
    $('cropBox').setPointerCapture(e.pointerId);
  });
  $('cropBox').addEventListener('pointermove', (e) => {
    if (!grip) return;
    const pane = $('pane').getBoundingClientRect();
    setDraft(engine.moveCrop(grip.from, grip.handle, (e.clientX - grip.x) / pane.width, (e.clientY - grip.y) / pane.height, ratio()));
  });
  for (const t of ['pointerup', 'pointercancel']) $('cropBox').addEventListener(t, () => { grip = null; });
  $('cropBox').addEventListener('keydown', (e) => {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!step) return;
    e.preventDefault();
    setDraft(engine.moveCrop(draft, e.shiftKey ? 'se' : 'move', step[0] * 0.01, step[1] * 0.01, e.shiftKey ? ratio() : 0));
  });

  /* Background */

  let model = null;
  const loadModel = () => (model ||= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'model/u2netp.js';
    script.onload = () => resolve(window.BACKGROUND_MODEL);
    script.onerror = () => { model = null; script.remove(); reject(new Error('model')); };
    document.head.append(script);
  }));

  const say = (text) => { $('subjectNote').textContent = text; $('subjectNote').hidden = !text; };
  function showSubject() {
    $('findSubject').hidden = Boolean(mask);
    $('brushStart').hidden = $('restore').hidden = !mask;
    for (const id of ['findSubject', 'cropStart', 'brushStart', 'restore', 'shape']) $(id).disabled = Boolean(found);
    say('');
  }

  function sendMask() {
    if (!mask) { worker.postMessage({ mask: null }); return; }
    const { width, height } = mask, px = mask.getContext('2d').getImageData(0, 0, width, height).data, data = new Uint8Array(width * height);
    for (let i = 0; i < data.length; i++) data[i] = px[i * 4 + 3];
    worker.postMessage({ mask: { data, width, height } }, [data.buffer]);
  }

  /** Marks the background of the current crop as removed. Falls back to the brush when no subject stands out. */
  async function findSubject() {
    const of = photo, scale = Math.min(1, MAX_MASK / Math.max(photo.width, photo.height)), W = Math.max(1, Math.round(photo.width * scale)), H = Math.max(1, Math.round(photo.height * scale));
    const x = Math.floor(crop.x * W), y = Math.floor(crop.y * H), w = Math.max(1, Math.min(W - x, Math.ceil(crop.w * W))), h = Math.max(1, Math.min(H - y, Math.ceil(crop.h * H)));
    const answer = new Promise((resolve) => { found = resolve; });
    showSubject();
    showBusy();
    let subject, problem = '';
    try {
      const weights = await loadModel();
      worker.postMessage({ find: { crop: { x: x / W, y: y / H, w: w / W, h: h / H }, w, h, model: weights } });
      subject = await answer;
      if (subject === undefined) problem = 'The background could not be removed in this browser. An up-to-date Chrome, Edge, Firefox or Safari should work.';
    } catch { problem = 'The background remover did not load. Check your connection and try again.'; }
    found = null;
    showBusy();
    if (photo !== of) { showSubject(); return; }
    if (problem) {
      if (shape === 'subject' && !mask) shape = '';
      showSubject();
      showOutline();
      say(problem);
      return;
    }

    const old = mask, fresh = document.createElement('canvas'), ctx = Object.assign(fresh, { width: W, height: H }).getContext('2d', { willReadFrequently: true }), image = ctx.createImageData(w, h);
    for (let i = 0; i < w * h; i++) image.data[i * 4 + 3] = subject ? subject[i] : 255;
    ctx.putImageData(image, x, y);
    if (old && searched) {
      // Keep what was already found or painted, and use the new answer only for the part that was not covered.
      const box = [Math.ceil(searched.x * W), Math.ceil(searched.y * H), Math.floor(searched.w * W), Math.floor(searched.h * H)];
      if (box[2] > 0 && box[3] > 0) { ctx.clearRect(...box); ctx.drawImage(old, ...box, ...box); }
    }
    mask = fresh;
    searched = crop;
    showSubject();
    sendMask();
    changed();
    if (!subject) {
      startEditing('brush');
      $('editNote').textContent = 'No clear subject stood out in this photo. Paint over the parts you want left blank.';
    }
  }

  $('findSubject').addEventListener('click', async () => { await findSubject(); if (mask && !editing) $('brushStart').focus(); });
  $('brushStart').addEventListener('click', () => startEditing('brush'));
  $('restore').addEventListener('click', () => {
    mask = searched = null;
    if (shape === 'subject' && !photo.clear) shape = '';
    showSubject();
    showOutline();
    sendMask();
    changed();
    $('findSubject').focus();
  });

  /* Brush */

  let brush = 'remove', stroke = null;
  for (const b of all('[data-brush]')) b.addEventListener('click', () => {
    brush = b.dataset.brush;
    for (const o of all('[data-brush]')) o.setAttribute('aria-pressed', String(o === b));
  });
  const ringSize = () => { const p = $('pane').getBoundingClientRect(); return (Math.max(p.width, p.height) * $('brushSize').value) / 100; };
  const moveRing = (e) => {
    const pane = $('pane').getBoundingClientRect(), size = ringSize(), ring = $('brushRing');
    ring.hidden = editing !== 'brush' || e.pointerType === 'touch';
    Object.assign(ring.style, { left: `${e.clientX - pane.left}px`, top: `${e.clientY - pane.top}px`, width: `${size}px`, height: `${size}px` });
  };
  /** Paints from the last point to this one, on the mask itself. */
  function dab(e) {
    const pane = $('pane').getBoundingClientRect(), ctx = mask.getContext('2d'), scale = (crop.w * mask.width) / pane.width;
    const x = crop.x * mask.width + (e.clientX - pane.left) * scale, y = crop.y * mask.height + (e.clientY - pane.top) * scale;
    ctx.globalCompositeOperation = brush === 'keep' ? 'source-over' : 'destination-out';
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.lineWidth = ringSize() * scale;
    ctx.strokeStyle = '#000';
    ctx.beginPath();
    ctx.moveTo(stroke ? stroke.x : x, stroke ? stroke.y : y);
    ctx.lineTo(x, y);
    ctx.stroke();
    stroke = { x, y };
  }
  let drawing = 0;
  const drawSoon = () => { drawing ||= requestAnimationFrame(() => { drawing = 0; drawEditor(); }); };
  const showUndo = () => { $('brushUndo').disabled = !undo.length; };

  $('pane').addEventListener('pointerdown', (e) => {
    if (editing !== 'brush' || e.button) return;
    const copy = Object.assign(document.createElement('canvas'), { width: mask.width, height: mask.height });
    copy.getContext('2d').drawImage(mask, 0, 0);
    undo = [...undo.slice(-7), copy];
    showUndo();
    $('pane').setPointerCapture(e.pointerId);
    stroke = null;
    dab(e);
    drawSoon();
  });
  $('pane').addEventListener('pointermove', (e) => { if (editing !== 'brush') return; moveRing(e); if (stroke) { dab(e); drawSoon(); } });
  for (const t of ['pointerup', 'pointercancel']) $('pane').addEventListener(t, () => { stroke = null; });
  $('pane').addEventListener('pointerleave', () => { $('brushRing').hidden = true; });
  $('brushUndo').addEventListener('click', () => { mask = undo.pop(); showUndo(); drawEditor(); });
  $('brushDone').addEventListener('click', () => { stopEditing(); showUndo(); sendMask(); changed(); $('brushStart').focus(); });
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && editing === 'crop') $('cropCancel').click();
    if (e.key === 'z' && (e.ctrlKey || e.metaKey) && editing === 'brush' && undo.length) { e.preventDefault(); $('brushUndo').click(); }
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
    const cut = d.outline && burnSettings($('cutBurn'), 'cutSpeed', 'cutPower'), burn = burnSettings(box);
    if (!burn || (d.outline && !cut)) return;
    download(await engine.lightburnFile({ fired: d.fired, w: d.w, h: d.h, dpi, ...burn, cut: cut && { outline: d.outline, ...cut } }), 'application/xml', `${name}.lbrn2`);
  };

  $('savePng').addEventListener('click', async () => { const r = await finished(); if (r) savePng(r, r.dpi, `${photo.name}-engrave`); });
  $('saveLb').addEventListener('click', async () => { const r = await finished(); if (r) saveLightburn(r, r.dpi, `${photo.name}-engrave`, $('photo').querySelector('[data-burn]')); });
  $('saveSvg').addEventListener('click', async () => {
    const r = await finished();
    if (r?.outline) download(await engine.svgFile({ fired: r.fired, w: r.w, h: r.h, dpi: r.dpi, outline: r.outline }), 'image/svg+xml', `${photo.name}-engrave.svg`);
  });
  $('cardPng').addEventListener('click', () => savePng(card, saved.dpi, 'laser-test-card'));
  $('cardLb').addEventListener('click', () => saveLightburn(card, saved.dpi, 'laser-test-card', $('card').querySelector('[data-burn]')));

  /* ---------- Views ---------- */

  function go(view) {
    for (const id of ['photo', 'card']) $(id).hidden = id !== view;
    for (const b of all('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === view));
    drawCard();
    draw();
    drawEditor();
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
  addEventListener('resize', () => { clearTimeout(settle); settle = setTimeout(() => { drawEmpty(); draw(); drawEditor(); drawCard(); }, 120); });

  showSize();
  showLaser();
  drawEmpty();
  document.fonts.ready.then(drawEmpty);
})();
