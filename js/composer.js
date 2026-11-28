/* AI高画質化 – スタンプ合成
 *
 * 劣化させないための方針
 * - 背景画像（ベース）は読み込んだ画像を原寸のまま保持する。編集画面は CSS で縮小表示するだけ。
 * - スタンプは「元のビットマップ + 位置・倍率・回転・反転・不透明度の数値」で管理する。
 *   ドラッグやピンチでは数値と CSS の transform だけを変え、画素は描き直さない。
 * - 書き出し時に、原寸のキャンバスへ ベース → スタンプ の順で元データから1回だけ描画する。
 * - 画像はすべて端末内で処理し、外部へは送信しない。
 */
import { canShareFiles, downloadFile, bindShareButton, toBlob } from './save.js';

const IOS_CANVAS_LIMIT = 16_777_216;  // iOS Safari の canvas 上限（画素数）
const PREVIEW_MAX = 1024;             // 編集画面用プレビューの長辺（書き出しには使わない）
const FEATHER = 24;                   // 白透過の境目をなめらかにする幅（色の差）
const ROT_SNAP = Math.PI / 12;        // Shift で 15° 単位

const fmtPx = (w, h) => `${w.toLocaleString()}×${h.toLocaleString()}px`;
const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const normRot = (r) => { r %= Math.PI * 2; if (r > Math.PI) r -= Math.PI * 2; if (r <= -Math.PI) r += Math.PI * 2; return r; };

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}
// 画素を読むキャンバス（スタンプ素材）は最初から CPU 側に置く
const readCtx = (c) => c.getContext('2d', { willReadFrequently: true });
const release = (c) => { if (c) { c.width = 0; c.height = 0; } };

function codeError(code, cause) {
  const e = new Error(code);
  e.code = code;
  e.cause = cause;
  return e;
}

async function decodeFile(file, maxBytes) {
  const type = (file.type || '').toLowerCase();
  const name = file.name || 'image';
  const isHeic = /heic|heif/.test(type) || /\.(heic|heif)$/i.test(name);
  if (type && !type.startsWith('image/') && !isHeic) throw codeError('unsupported');
  if (type === 'image/svg+xml') throw codeError('unsupported');
  if (maxBytes && file.size > maxBytes) throw codeError('too-large-file');
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  try {
    await img.decode();
  } catch (e) {
    URL.revokeObjectURL(url);
    throw codeError(isHeic ? 'unsupported' : 'decode', e);
  }
  if (!img.naturalWidth || !img.naturalHeight) { URL.revokeObjectURL(url); throw codeError('decode'); }
  return { img, url, w: img.naturalWidth, h: img.naturalHeight };
}

function pixelsOf(source, w, h) {
  const c = makeCanvas(w, h);
  const ctx = readCtx(c);
  ctx.drawImage(source, 0, 0);
  const data = ctx.getImageData(0, 0, w, h).data;
  release(c);
  return data;
}

/** 大きく縮小して描くとき用に、元データから半分ずつ縮小した中間画像を作る（書き出し時のみ・毎回元から作る） */
function halveTo(src, tw, th) {
  let cur = src, cw = src.width, ch = src.height;
  while (cw / 2 >= tw && ch / 2 >= th && cw > 1 && ch > 1) {
    const nw = Math.max(1, Math.floor(cw / 2)), nh = Math.max(1, Math.floor(ch / 2));
    const c = makeCanvas(nw, nh);
    const x = c.getContext('2d');
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = 'high';
    x.drawImage(cur, 0, 0, nw, nh);
    if (cur !== src) release(cur);
    cur = c; cw = nw; ch = nh;
  }
  return cur;
}

/**
 * 白い背景を透過する。元の素材（base）から毎回作り直すので、しきい値を何度変えても劣化しない。
 * all=false: 画像の縁につながっている白だけを消す（中の白い部分は残る）
 * all=true : 白に近い画素をすべて消す
 */
function whiteKey(src, th, all) {
  const w = src.width, h = src.height, n = w * h;
  const id = readCtx(src).getImageData(0, 0, w, h);
  const d = id.data;
  const diff = new Uint8Array(n); // 白からの距離（0 = 真っ白）
  for (let i = 0, j = 0; i < n; i++, j += 4) diff[i] = 255 - Math.min(d[j], d[j + 1], d[j + 2]);

  const clear = new Uint8Array(n);
  if (all) {
    for (let i = 0; i < n; i++) if (diff[i] <= th) clear[i] = 1;
  } else {
    const stack = new Int32Array(n);
    let sp = 0;
    const push = (i) => { if (!clear[i] && diff[i] <= th) { clear[i] = 1; stack[sp++] = i; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (sp) {
      const i = stack[--sp], x = i % w;
      if (x > 0) push(i - 1);
      if (x < w - 1) push(i + 1);
      if (i >= w) push(i - w);
      if (i < n - w) push(i + w);
    }
  }
  for (let i = 0; i < n; i++) {
    if (clear[i]) { d[i * 4 + 3] = 0; continue; }
    // 透過部分のすぐ隣は、白さに応じて半透明にして境目のギザギザと白い縁を抑える
    const x = i % w;
    const near = (x > 0 && clear[i - 1]) || (x < w - 1 && clear[i + 1]) ||
      (i >= w && clear[i - w]) || (i < n - w && clear[i + w]);
    if (near && diff[i] < th + FEATHER) {
      const a = (diff[i] - th) / FEATHER;
      d[i * 4 + 3] = Math.round(d[i * 4 + 3] * Math.max(0, Math.min(1, a)));
    }
  }
  const out = makeCanvas(w, h);
  readCtx(out).putImageData(id, 0, 0);
  return out;
}

export function setupComposer(api) {
  const $ = (id) => document.getElementById(id);
  const el = {
    baseEmpty: $('cBaseEmpty'), baseInput: $('cBaseInput'), baseInput2: $('cBaseInput2'), useResult: $('cUseResult'),
    baseBox: $('cBaseBox'), baseThumb: $('cBaseThumb'), baseName: $('cBaseName'), baseInfo: $('cBaseInfo'),
    baseWarn: $('cBaseWarn'), baseUpscale: $('cBaseUpscale'),
    editCard: $('cEditCard'), exportCard: $('cExportCard'),
    stampInput: $('cStampInput'), stageWrap: $('cStageWrap'), stage: $('cStage'), baseImg: $('cBaseImg'),
    layer: $('cLayer'), sel: $('cSel'), list: $('cList'), emptyHint: $('cEmptyHint'),
    panel: $('cPanel'), name: $('cName'), info: $('cInfo'), warn: $('cWarn'),
    flip: $('cFlip'), front: $('cFront'), back: $('cBack'), dup: $('cDup'), del: $('cDelete'),
    opacity: $('cOpacity'), opacityOut: $('cOpacityOut'), size: $('cSize'), sizeOut: $('cSizeOut'),
    rot: $('cRot'), rotOut: $('cRotOut'),
    up2: $('cUp2'), up4: $('cUp4'), upUndo: $('cUpUndo'), upInfo: $('cUpInfo'),
    key: $('cKey'), keyOpts: $('cKeyOpts'), keyTh: $('cKeyTh'), keyOut: $('cKeyOut'), keyAll: $('cKeyAll'),
    exportInfo: $('cExportInfo'), download: $('cDownload'), share: $('cShare'), saveHint: $('cSaveHint'),
    toUpscale: $('cToUpscale'),
  };

  const state = {
    base: null,   // { img, url, w, h, file, name }
    stamps: [],   // 配列の順番 = 重なり順（後ろほど前面）
    selId: null,
    nextId: 1,
    k: 1,         // 表示倍率（画面上の px ÷ ベースの px）
  };
  let busy = false;

  const selected = () => state.stamps.find((s) => s.id === state.selId) || null;
  const getFormat = () => document.querySelector('input[name=cformat]:checked').value;

  /* ---------- 背景画像 ---------- */
  async function setBaseFile(file) {
    if (!file) return;
    api.hideError();
    let d;
    try {
      d = await decodeFile(file, api.MAX_FILE_BYTES);
    } catch (e) {
      return api.showError(e.code || 'decode', e);
    }
    const px = d.w * d.h;
    let warn = '';
    if (px > IOS_CANVAS_LIMIT) {
      warn = `⚠ この背景画像は約${(px / 1e6).toFixed(1)}メガピクセルです。iPhone / iPad の Safari は ` +
        `${IOS_CANVAS_LIMIT.toLocaleString()}画素（例: 4096×4096px）を超える画像を書き出せないため、保存に失敗することがあります。`;
      if (api.IS_IOS) {
        const ok = await api.confirmDialog('背景画像が大きすぎる可能性があります',
          `この画像は ${fmtPx(d.w, d.h)}（${px.toLocaleString()}画素）です。\n` +
          `iPhone / iPad の Safari では ${IOS_CANVAS_LIMIT.toLocaleString()}画素を超える画像を書き出せず、保存に失敗する可能性が高いです。\n\n` +
          '背景画像は縮小しない方針のため、このまま使うと保存できないことがあります。続けますか？', 'このまま使う');
        if (!ok) { URL.revokeObjectURL(d.url); return; }
      }
    }

    const old = state.base;
    // 背景を差し替えたら、スタンプの位置と大きさを新しい背景に合わせる
    // （同じ縦横比の画像＝例えば背景を高画質化した結果なら、配置はそのまま保たれる）
    if (old && state.stamps.length) {
      const rx = d.w / old.w, ry = d.h / old.h;
      state.stamps.forEach((st) => { st.cx *= rx; st.cy *= ry; st.s *= Math.min(rx, ry); });
    }
    if (old) URL.revokeObjectURL(old.url);
    state.base = { img: d.img, url: d.url, w: d.w, h: d.h, file, name: file.name || 'image' };

    el.baseThumb.src = d.url;
    el.baseImg.src = d.url;
    el.baseName.textContent = state.base.name;
    el.baseInfo.textContent = `${fmtPx(d.w, d.h)}（原寸のまま使います）`;
    el.baseWarn.textContent = warn;
    el.baseWarn.hidden = !warn;
    el.baseEmpty.hidden = true;
    el.baseBox.hidden = false;
    el.editCard.hidden = false;
    el.exportCard.hidden = false;
    layout();
    changed();
  }

  /* ---------- スタンプ ---------- */
  async function addStampFiles(files) {
    if (!state.base) return;
    api.hideError();
    for (const file of files) {
      let d;
      try {
        d = await decodeFile(file, api.MAX_FILE_BYTES);
      } catch (e) {
        api.showError(e.code || 'decode', e);
        continue;
      }
      const raw = makeCanvas(d.w, d.h);
      readCtx(raw).drawImage(d.img, 0, 0);
      URL.revokeObjectURL(d.url);

      const b = state.base;
      const n = state.stamps.length;
      // 最初は背景の短辺の 30% 程度。素材より大きくは表示しない（拡大は利用者が決める）
      const target = Math.min(b.w, b.h) * 0.3;
      const s = Math.min(1, target / Math.max(d.w, d.h));
      const off = ((n % 5) - 2) * Math.min(b.w, b.h) * 0.06;
      const st = {
        id: state.nextId++, name: file.name || `stamp${n + 1}`,
        raw, base: raw, src: raw, factor: 1,
        key: { on: false, th: 24, all: false },
        cx: b.w / 2 + off, cy: b.h / 2 + off, s, rot: 0, flip: false, opacity: 1,
        el: null, thumb: null,
      };
      makePreview(st);
      state.stamps.push(st);
      el.layer.appendChild(st.el);
      layoutStamp(st);
      select(st.id);
    }
    changed();
  }

  /** 画面表示用のプレビュー（書き出しには使わない）。素材が変わったときだけ作り直す */
  function makePreview(st) {
    const w = st.src.width, h = st.src.height;
    const r = Math.min(1, PREVIEW_MAX / Math.max(w, h));
    const pw = Math.max(1, Math.round(w * r)), ph = Math.max(1, Math.round(h * r));
    const c = makeCanvas(pw, ph);
    const x = c.getContext('2d');
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = 'high';
    const mid = halveTo(st.src, pw, ph);
    x.drawImage(mid, 0, 0, pw, ph);
    if (mid !== st.src) release(mid);
    c.className = 'c-stamp';
    c.dataset.id = String(st.id);
    if (st.el) { st.el.replaceWith(c); release(st.el); }
    st.el = c;

    const t = st.thumb || makeCanvas(44, 44);
    const tx = t.getContext('2d');
    tx.clearRect(0, 0, 44, 44);
    const tr = Math.min(44 / pw, 44 / ph);
    tx.imageSmoothingQuality = 'high';
    tx.drawImage(c, (44 - pw * tr) / 2, (44 - ph * tr) / 2, pw * tr, ph * tr);
    st.thumb = t;
  }

  function sizeLimits(st) {
    const m = Math.max(st.src.width, st.src.height);
    const b = state.base;
    return [8 / m, (3 * Math.max(b.w, b.h)) / m];
  }
  const clampS = (st, s) => { const [lo, hi] = sizeLimits(st); return Math.max(lo, Math.min(hi, s)); };

  function boxStyle(st, withFlip) {
    const k = state.k;
    const w = st.src.width * st.s * k, h = st.src.height * st.s * k;
    const x = st.cx * k - w / 2, y = st.cy * k - h / 2;
    return {
      width: `${w}px`, height: `${h}px`,
      transform: `translate(${x}px, ${y}px) rotate(${st.rot}rad)${withFlip && st.flip ? ' scaleX(-1)' : ''}`,
    };
  }
  function layoutStamp(st) {
    Object.assign(st.el.style, boxStyle(st, true));
    st.el.style.opacity = String(st.opacity);
    if (st.id === state.selId) layoutSel();
  }
  function layoutSel() {
    const st = selected();
    el.sel.hidden = !st;
    if (st) Object.assign(el.sel.style, boxStyle(st, false));
  }
  function layout() {
    const b = state.base;
    if (!b) return;
    const wrapW = el.stageWrap.clientWidth;
    if (!wrapW) return; // タブが非表示のとき
    const maxH = Math.max(260, window.innerHeight * 0.62);
    const w = Math.min(wrapW, (maxH * b.w) / b.h);
    el.stage.style.width = `${w}px`;
    el.stage.style.height = `${(w * b.h) / b.w}px`;
    state.k = w / b.w;
    state.stamps.forEach(layoutStamp);
    layoutSel();
  }
  new ResizeObserver(() => layout()).observe(el.stageWrap);
  window.addEventListener('resize', layout);

  function select(id) {
    state.selId = id;
    layoutSel();
    renderList();
    updatePanel();
  }

  function renderList() {
    el.list.replaceChildren(...state.stamps.map((st, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'c-chip';
      b.setAttribute('aria-pressed', String(st.id === state.selId));
      b.setAttribute('aria-label', `スタンプ ${i + 1} を選ぶ`);
      b.title = st.name;
      b.appendChild(st.thumb);
      b.addEventListener('click', () => select(st.id));
      return b;
    }));
    el.list.hidden = !state.stamps.length;
    el.emptyHint.hidden = !!state.stamps.length;
  }

  let panelRaf = 0;
  const schedulePanel = () => { if (!panelRaf) panelRaf = requestAnimationFrame(() => { panelRaf = 0; updatePanel(); }); };

  function upscaleCheck(st, f) {
    const w = st.base.width, h = st.base.height;
    if (Math.max(w, h) > api.MAX_INPUT_LONG_SIDE) return `長辺 ${api.MAX_INPUT_LONG_SIDE}px を超えるため不可`;
    if (w * h * f * f > api.MAX_OUTPUT_PIXELS) return '大きすぎるため不可';
    return '';
  }

  function updatePanel() {
    const st = selected();
    el.panel.hidden = !st;
    if (!st) return;
    const i = state.stamps.indexOf(st);
    const sw = st.src.width, sh = st.src.height;
    el.name.textContent = `スタンプ ${i + 1}`;
    el.info.textContent = `${st.name}\n素材 ${fmtPx(sw, sh)}${st.factor > 1 ? `（AIで${st.factor}倍済み）` : ''}` +
      ` → 背景上 ${fmtPx(Math.round(sw * st.s), Math.round(sh * st.s))}`;
    const pct = Math.round(st.s * 100);
    // ベース上での表示サイズ ÷ 素材の画素数 > 1.0 なら拡大表示になっている
    const enlarged = st.s > 1.0 && pct > 100;
    el.warn.hidden = !enlarged;
    if (enlarged) el.warn.textContent = `🔎 このスタンプは原寸の${pct}%に拡大されています。高画質化をおすすめします（下の「AIで高画質化」）。`;

    const setRange = (input, out, v, text) => {
      if (document.activeElement !== input) input.value = String(v);
      out.textContent = text ?? String(Math.round(v));
    };
    setRange(el.opacity, el.opacityOut, Math.round(st.opacity * 100));
    setRange(el.size, el.sizeOut, Math.min(800, Math.max(5, pct)), String(pct));
    setRange(el.rot, el.rotOut, Math.round((st.rot * 180) / Math.PI));

    [[el.up2, 2], [el.up4, 4]].forEach(([btn, f]) => {
      const why = upscaleCheck(st, f);
      btn.disabled = busy || !!why;
      btn.textContent = why ? `✨ ${f}倍（${why}）` : `✨ ${f}倍（→ ${fmtPx(st.base.width * f, st.base.height * f)}）`;
    });
    el.upUndo.hidden = st.factor === 1;
    el.upUndo.disabled = busy;
    el.upInfo.textContent = `AIモデル: 「${api.getModelLabel()}」（「高画質化」タブの設定を使います）。高画質化しても、背景上の大きさは変わりません。`;

    el.key.checked = st.key.on;
    el.keyOpts.hidden = !st.key.on;
    el.keyAll.checked = st.key.all;
    setRange(el.keyTh, el.keyOut, st.key.th);
  }

  function updateExport() {
    const b = state.base;
    if (!b) return;
    el.exportInfo.textContent = `出力サイズ: ${fmtPx(b.w, b.h)}（背景画像の原寸のまま）・スタンプ ${state.stamps.length}個`;
    const share = canShareFiles();
    el.share.hidden = !share;
    el.saveHint.textContent = share && api.IS_IOS
      ? '写真アプリに入れるには「共有・写真に保存」→「画像を保存」を選んでください。'
      : '';
  }

  function changed() {
    shareCtl.reset();
    updateExport();
    renderList();
    updatePanel();
  }

  /* ---------- 操作（タッチ・マウス） ---------- */
  const pointers = new Map();   // pointerId → ベース座標
  let g = null;                 // 進行中のジェスチャー
  let tap = null;               // 空白部分のタップ（選択解除）

  const toBase = (e) => {
    const r = el.stage.getBoundingClientRect();
    return { x: (e.clientX - r.left) / state.k, y: (e.clientY - r.top) / state.k };
  };
  const snap = (st) => ({ cx: st.cx, cy: st.cy, s: st.s, rot: st.rot });

  function begin() {
    const st = selected();
    if (!st) { g = null; return; }
    const ids = [...pointers.keys()];
    if (ids.length === 1) {
      g = { mode: 'move', pid: ids[0], p0: pointers.get(ids[0]), st0: snap(st) };
    } else {
      g = { mode: 'pinch', ids: ids.slice(0, 2), a0: pointers.get(ids[0]), b0: pointers.get(ids[1]), st0: snap(st) };
    }
  }

  el.stage.addEventListener('pointerdown', (e) => {
    if (!state.base) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pointers.set(e.pointerId, toBase(e));
    try { el.stage.setPointerCapture(e.pointerId); } catch { /* noop */ }
    e.preventDefault();
    el.stage.focus({ preventScroll: true });

    if (pointers.size >= 2) { tap = null; begin(); return; } // 2本目の指 → 選択中のスタンプをピンチ
    const handle = e.target.closest('[data-h]');
    const stampEl = e.target.closest('.c-stamp');
    if (handle && selected()) {
      g = { mode: handle.dataset.h, pid: e.pointerId, p0: pointers.get(e.pointerId), st0: snap(selected()) };
    } else if (stampEl) {
      tap = null;
      if (Number(stampEl.dataset.id) !== state.selId) select(Number(stampEl.dataset.id));
      begin();
    } else {
      tap = { id: e.pointerId, x: e.clientX, y: e.clientY };
      g = null;
    }
  });

  el.stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    const p = toBase(e);
    pointers.set(e.pointerId, p);
    if (tap && tap.id === e.pointerId && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 8) tap = null;
    const st = selected();
    if (!g || !st) return;
    const s0 = g.st0;
    if (g.mode === 'move') {
      if (e.pointerId !== g.pid) return;
      st.cx = s0.cx + p.x - g.p0.x;
      st.cy = s0.cy + p.y - g.p0.y;
    } else if (g.mode === 'pinch') {
      const a = pointers.get(g.ids[0]), b = pointers.get(g.ids[1]);
      if (!a || !b) return;
      const d0 = dist(g.a0, g.b0);
      const s = clampS(st, s0.s * (d0 > 0 ? dist(a, b) / d0 : 1));
      const f = s / s0.s;
      const dr = Math.atan2(b.y - a.y, b.x - a.x) - Math.atan2(g.b0.y - g.a0.y, g.b0.x - g.a0.x);
      // 2本の指の中心を基準に拡大・回転する（指の下の場所がずれない）
      const m0 = { x: (g.a0.x + g.b0.x) / 2, y: (g.a0.y + g.b0.y) / 2 };
      const m1 = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const vx = s0.cx - m0.x, vy = s0.cy - m0.y, cos = Math.cos(dr), sin = Math.sin(dr);
      st.cx = m1.x + f * (vx * cos - vy * sin);
      st.cy = m1.y + f * (vx * sin + vy * cos);
      st.s = s;
      st.rot = normRot(s0.rot + dr);
    } else if (g.mode === 'scale') {
      if (e.pointerId !== g.pid) return;
      const c = { x: s0.cx, y: s0.cy };
      st.s = clampS(st, s0.s * (dist(c, p) / Math.max(1e-3, dist(c, g.p0))));
    } else if (g.mode === 'rot') {
      if (e.pointerId !== g.pid) return;
      let r = s0.rot + Math.atan2(p.y - s0.cy, p.x - s0.cx) - Math.atan2(g.p0.y - s0.cy, g.p0.x - s0.cx);
      if (e.shiftKey) r = Math.round(r / ROT_SNAP) * ROT_SNAP;
      st.rot = normRot(r);
    }
    layoutStamp(st);
    schedulePanel();
    shareCtl.reset();
  });

  const endPointer = (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (tap && tap.id === e.pointerId) {
      if (!pointers.size && e.type === 'pointerup') select(null);
      tap = null;
    }
    if (!pointers.size) g = null;
    else if (g && (g.mode === 'move' || g.mode === 'pinch')) begin(); // 指の本数が変わったら基準を取り直す
    else if (g && g.pid === e.pointerId) g = null;
  };
  el.stage.addEventListener('pointerup', endPointer);
  el.stage.addEventListener('pointercancel', endPointer);
  el.stage.addEventListener('contextmenu', (e) => e.preventDefault());

  // PC: スタンプの上でホイール = 拡大縮小、Shift / Alt + ホイール = 回転。トラックパッドのピンチ（ctrlKey）にも対応
  el.stage.addEventListener('wheel', (e) => {
    const st = selected();
    if (!st) return;
    const onStamp = e.target.closest('.c-stamp');
    if (!e.ctrlKey && !(onStamp && Number(onStamp.dataset.id) === st.id)) return;
    e.preventDefault();
    const delta = e.deltaY || e.deltaX;
    if (e.shiftKey || e.altKey) {
      st.rot = normRot(st.rot + Math.sign(delta) * (Math.PI / 36));
    } else {
      st.s = clampS(st, st.s * Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0015)));
    }
    layoutStamp(st);
    schedulePanel();
    shareCtl.reset();
  }, { passive: false });

  // キーボード: 矢印で移動（Shift で 10px）、Delete で削除
  el.stage.addEventListener('keydown', (e) => {
    const st = selected();
    if (!st) return;
    const step = e.shiftKey ? 10 : 1;
    const mv = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (mv) {
      e.preventDefault();
      st.cx += mv[0]; st.cy += mv[1];
      layoutStamp(st); schedulePanel(); shareCtl.reset();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      removeStamp(st);
    }
  });

  /* ---------- 編集ボタン ---------- */
  function removeStamp(st) {
    st.el.remove();
    release(st.el);
    state.stamps = state.stamps.filter((s) => s !== st);
    if (state.selId === st.id) state.selId = null;
    layoutSel();
    changed();
  }

  el.flip.addEventListener('click', () => { const st = selected(); if (!st) return; st.flip = !st.flip; layoutStamp(st); changed(); });
  el.front.addEventListener('click', () => {
    const st = selected(); if (!st) return;
    state.stamps = state.stamps.filter((s) => s !== st).concat(st);
    el.layer.appendChild(st.el);
    changed();
  });
  el.back.addEventListener('click', () => {
    const st = selected(); if (!st) return;
    state.stamps = [st, ...state.stamps.filter((s) => s !== st)];
    el.layer.prepend(st.el);
    changed();
  });
  el.dup.addEventListener('click', () => {
    const st = selected(); if (!st) return;
    const off = Math.min(state.base.w, state.base.h) * 0.04;
    // 素材のビットマップは書き換えないので、複製とも共有してよい
    const c = { ...st, id: state.nextId++, key: { ...st.key }, cx: st.cx + off, cy: st.cy + off, el: null, thumb: null };
    makePreview(c);
    state.stamps.push(c);
    el.layer.appendChild(c.el);
    layoutStamp(c);
    select(c.id);
    changed();
  });
  el.del.addEventListener('click', () => { const st = selected(); if (st) removeStamp(st); });

  el.opacity.addEventListener('input', () => {
    const st = selected(); if (!st) return;
    st.opacity = Number(el.opacity.value) / 100;
    layoutStamp(st); schedulePanel(); shareCtl.reset();
  });
  el.size.addEventListener('input', () => {
    const st = selected(); if (!st) return;
    st.s = clampS(st, Number(el.size.value) / 100);
    layoutStamp(st); schedulePanel(); shareCtl.reset();
  });
  el.rot.addEventListener('input', () => {
    const st = selected(); if (!st) return;
    st.rot = normRot((Number(el.rot.value) * Math.PI) / 180);
    layoutStamp(st); schedulePanel(); shareCtl.reset();
  });

  /* ---------- 白い背景を透過 ---------- */
  function applyKey(st) {
    st.src = st.key.on ? whiteKey(st.base, st.key.th, st.key.all) : st.base;
    makePreview(st);
    layoutStamp(st);
  }
  let keyRaf = 0;
  const scheduleKey = () => {
    if (keyRaf) return;
    keyRaf = requestAnimationFrame(() => { keyRaf = 0; const st = selected(); if (st) { applyKey(st); changed(); } });
  };
  el.key.addEventListener('change', () => { const st = selected(); if (!st) return; st.key.on = el.key.checked; scheduleKey(); });
  el.keyAll.addEventListener('change', () => { const st = selected(); if (!st) return; st.key.all = el.keyAll.checked; scheduleKey(); });
  el.keyTh.addEventListener('input', () => {
    const st = selected(); if (!st) return;
    st.key.th = Number(el.keyTh.value);
    el.keyOut.textContent = el.keyTh.value;
    scheduleKey();
  });

  /* ---------- スタンプの AI 高画質化（既存の ESRGAN を利用） ---------- */
  async function upscaleStamp(f) {
    const st = selected();
    if (!st || busy || api.isBusy()) return;
    if (upscaleCheck(st, f)) return api.showError('stamp-too-large');
    const src = st.base;
    const w = src.width, h = src.height;
    let pixels, hasAlpha = false;
    try {
      const id = readCtx(src).getImageData(0, 0, w, h);
      for (let i = 3; i < id.data.length; i += 4) { if (id.data[i] < 255) { hasAlpha = true; break; } }
      pixels = id.data.buffer;
    } catch (e) {
      return api.showError('memory', e);
    }
    const res = await api.upscale({ pixels, width: w, height: h, scale: f, hasAlpha, label: 'スタンプ' });
    if (res.kind !== 'done') return; // キャンセル・エラー（エラー表示は app.js 側）
    try {
      const m = res.m;
      const c = makeCanvas(m.width, m.height);
      readCtx(c).putImageData(new ImageData(new Uint8ClampedArray(m.buffer), m.width, m.height), 0, 0);
      if (!state.stamps.includes(st)) return; // 処理中に削除された
      st.base = c;
      st.factor *= f;
      st.s /= f; // 背景上の大きさは変えない
      applyKey(st);
      changed();
    } catch (e) {
      api.showError('memory', e);
    } finally {
      api.finishUpscale();
    }
  }
  el.up2.addEventListener('click', () => upscaleStamp(2));
  el.up4.addEventListener('click', () => upscaleStamp(4));
  el.upUndo.addEventListener('click', () => {
    const st = selected(); if (!st || st.factor === 1) return;
    st.s *= st.factor;
    st.factor = 1;
    st.base = st.raw;
    applyKey(st);
    changed();
  });

  /* ---------- 書き出し ---------- */
  /**
   * 原寸のキャンバスに ベース → スタンプ の順で1回だけ描画する。
   * mask=true のときは背景を描かず、スタンプが塗る範囲だけを不透明で描く（検証用）。
   */
  function renderComposite({ mask = false, bg = null } = {}) {
    const b = state.base;
    const c = makeCanvas(b.w, b.h);
    // willReadFrequently = CPU 描画。GPU 描画だと JPEG のデコード経路が変わり、背景の画素が ±1〜2 ずれることがあるため
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw codeError('compose-export');
    if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, b.w, b.h); }
    if (!mask) ctx.drawImage(b.img, 0, 0); // 原寸・位置 (0,0) なので画素はそのまま
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    for (const st of state.stamps) {
      const dw = st.src.width * st.s, dh = st.src.height * st.s;
      const src = halveTo(st.src, dw, dh);
      ctx.save();
      ctx.globalAlpha = mask ? 1 : st.opacity;
      ctx.translate(st.cx, st.cy);
      ctx.rotate(st.rot);
      if (st.flip) ctx.scale(-1, 1);
      ctx.drawImage(src, -dw / 2, -dh / 2, dw, dh);
      ctx.restore();
      if (src !== st.src) release(src);
    }
    return c;
  }

  function outName(ext) {
    const base = (state.base?.name || 'image').replace(/\.[^.]+$/, '');
    return `${base}_stamp.${ext}`;
  }

  async function makeComposeFile(format = getFormat()) {
    if (!state.base) throw codeError('compose-export');
    const jpeg = format === 'jpeg';
    let c;
    try {
      c = renderComposite({ bg: jpeg ? '#ffffff' : null });
    } catch (e) {
      throw codeError('compose-export', e);
    }
    const blob = await toBlob(c, jpeg ? 'image/jpeg' : 'image/png', jpeg ? 0.95 : undefined);
    release(c);
    if (!blob) throw codeError('compose-export');
    return new File([blob], outName(jpeg ? 'jpg' : 'png'), { type: jpeg ? 'image/jpeg' : 'image/png' });
  }

  const onSaveError = (e) => api.showError(e.code === 'compose-export' ? 'compose-export' : (e.code || 'compose-export'), e);
  const shareCtl = bindShareButton(el.share, () => makeComposeFile(), onSaveError);
  document.querySelectorAll('input[name=cformat]').forEach((r) => r.addEventListener('change', () => shareCtl.reset()));

  el.download.addEventListener('click', async () => {
    el.download.disabled = true;
    try {
      downloadFile(await makeComposeFile());
    } catch (e) {
      onSaveError(e);
    } finally {
      el.download.disabled = false;
    }
  });

  el.toUpscale.addEventListener('click', async () => {
    if (busy || api.isBusy()) return;
    try {
      const file = await makeComposeFile('png'); // 可逆の PNG で渡す
      api.sendToUpscale(file);
    } catch (e) {
      onSaveError(e);
    }
  });
  el.baseUpscale.addEventListener('click', () => {
    if (state.base && !busy && !api.isBusy()) api.sendToUpscale(state.base.file);
  });

  /* ---------- 入力 ---------- */
  const pickBase = (e) => { setBaseFile(e.target.files && e.target.files[0]); e.target.value = ''; };
  el.baseInput.addEventListener('change', pickBase);
  el.baseInput2.addEventListener('change', pickBase);
  el.stampInput.addEventListener('change', (e) => { addStampFiles([...(e.target.files || [])]); e.target.value = ''; });
  el.useResult.addEventListener('click', () => { const f = api.getResultFile(); if (f) setBaseFile(f); });

  /** ドラッグ＆ドロップ・貼り付け: 背景が無ければ1枚目を背景に、残りはスタンプに */
  async function handleFiles(files) {
    const list = [...files].filter(Boolean);
    if (!list.length) return;
    if (!state.base) await setBaseFile(list.shift());
    if (list.length && state.base) await addStampFiles(list);
  }

  /* ---------- 検証用（コンソールから呼べる） ---------- */
  /**
   * await composeDiff()            … 書き出しと同じ手順で PNG を作って読み直し、背景画像と比べる
   * await composeDiff(元画像の File) … 指定した元画像ファイルと比べる
   * スタンプが塗る範囲（境目のにじみ 1px を含む）の外側で、値が違う画素の数を数える。
   */
  async function composeDiff(originalFile) {
    if (!state.base) throw new Error('背景画像がありません');
    const b = state.base;
    const out = renderComposite();
    const blob = await toBlob(out, 'image/png');
    release(out);
    const outD = await decodeFile(new File([blob], 'out.png', { type: 'image/png' }));
    URL.revokeObjectURL(outD.url);
    let ref = { img: b.img, w: b.w, h: b.h };
    if (originalFile) { ref = await decodeFile(originalFile); URL.revokeObjectURL(ref.url); }

    const result = {
      出力サイズ: `${outD.w}×${outD.h}`,
      元画像サイズ: `${ref.w}×${ref.h}`,
      サイズ一致: outD.w === ref.w && outD.h === ref.h,
      PNGのバイト数: blob.size,
    };
    if (!result.サイズ一致) { console.table(result); return result; }

    const W = ref.w, H = ref.h, n = W * H;
    const A = pixelsOf(outD.img, W, H);
    const B = pixelsOf(ref.img, W, H);
    const mc = renderComposite({ mask: true });
    const M = mc.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    release(mc);
    // スタンプ範囲を 1px 広げる（アンチエイリアスの端数でわずかに変わる画素を範囲内として扱う）
    const cov = new Uint8Array(n);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (!M[(y * W + x) * 4 + 3]) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= H) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx >= 0 && xx < W) cov[yy * W + xx] = 1;
          }
        }
      }
    }
    let covered = 0, outsideDiff = 0, outsideMax = 0, insideChanged = 0;
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const dmax = Math.max(Math.abs(A[j] - B[j]), Math.abs(A[j + 1] - B[j + 1]),
        Math.abs(A[j + 2] - B[j + 2]), Math.abs(A[j + 3] - B[j + 3]));
      if (cov[i]) { covered++; if (dmax) insideChanged++; } else if (dmax) { outsideDiff++; outsideMax = Math.max(outsideMax, dmax); }
    }
    Object.assign(result, {
      総画素数: n,
      スタンプ範囲の画素数: covered,
      スタンプ範囲外の画素数: n - covered,
      範囲外で値が違う画素数: outsideDiff,
      範囲外の最大差: outsideMax,
      範囲内で変わった画素数: insideChanged,
      判定: outsideDiff === 0 ? 'OK: スタンプの外側は元画像と完全に一致' : 'NG: スタンプの外側に差があります',
    });
    console.table(result);
    return result;
  }
  window.composeDiff = composeDiff;

  return {
    setBaseFile,
    handleFiles,
    hasBase: () => !!state.base,
    onShow: () => { layout(); updateExport(); updatePanel(); },
    setBusy(b) {
      busy = b;
      el.toUpscale.disabled = b;
      el.baseUpscale.disabled = b;
      updatePanel();
    },
    setResultAvailable(ok) { el.useResult.hidden = !ok; },
    _state: state, // デバッグ用
  };
}
