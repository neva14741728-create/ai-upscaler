import { setupCompare } from './compare.js';
import { setupViewer } from './viewer.js';
import { setupComposer } from './composer.js';
import { canShareFiles, downloadFile, bindShareButton } from './save.js';

/* ---------- 設定 ---------- */
const MAX_INPUT_LONG_SIDE = 2048;            // 入力の長辺の上限
const MAX_FILE_BYTES = 50 * 1024 * 1024;      // 50MB
const SUPPORTED = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp', 'image/avif'];

const ua = navigator.userAgent;
const IS_IOS = /iP(hone|ad|od)/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_MOBILE = IS_IOS || /Android|Mobile/i.test(ua);
// iOS Safari の canvas は約 1,670 万画素（4096×4096）が上限。それを超えると真っ白になる。
const MAX_OUTPUT_PIXELS = IS_IOS ? 16_777_216 : IS_MOBILE ? 25_000_000 : 64_000_000;

// MB はダウンロードサイズ（model.json + 重みファイル）
const MODEL_INFO = {
  slim:   { label: '高速',   mb: { 2: 0.9, 4: 0.95 } },
  medium: { label: '標準',   mb: { 2: 2.8, 4: 2.8 } },
  thick:  { label: '高品質', mb: { 2: 29.0, 4: 29.1 } },
};
const LIB_MB = 1.5; // TensorFlow.js 本体（gzip 転送時のおおよそ）

/* ---------- DOM ---------- */
const $ = (id) => document.getElementById(id);
const el = {
  errorBox: $('errorBox'), errorTitle: $('errorTitle'), errorText: $('errorText'), errorClose: $('errorClose'),
  dropZone: $('dropZone'), fileInput: $('fileInput'), cameraInput: $('cameraInput'),
  sourceBox: $('sourceBox'), sourceThumb: $('sourceThumb'), sourceName: $('sourceName'), sourceInfo: $('sourceInfo'),
  changeBtn: $('changeBtn'), runBtn: $('runBtn'), modelNotice: $('modelNotice'),
  backendSelect: $('backendSelect'), tileSelect: $('tileSelect'), envInfo: $('envInfo'),
  progressCard: $('progressCard'), progressLabel: $('progressLabel'), progressPct: $('progressPct'),
  progressBar: $('progressBar'), progressFill: $('progressFill'), progressSub: $('progressSub'), cancelBtn: $('cancelBtn'),
  resultCard: $('resultCard'), compare: $('compare'), compareHandle: $('compareHandle'),
  afterImg: $('afterImg'), beforeImg: $('beforeImg'), resultInfo: $('resultInfo'), zoomBtn: $('zoomBtn'),
  qualityRow: $('qualityRow'), qualityInput: $('qualityInput'), qualityOut: $('qualityOut'),
  downloadBtn: $('downloadBtn'), shareBtn: $('shareBtn'), saveHint: $('saveHint'),
  confirmDialog: $('confirmDialog'), confirmTitle: $('confirmTitle'), confirmText: $('confirmText'), confirmOk: $('confirmOk'),
  toComposeBtn: $('toComposeBtn'),
  tabUpscale: $('tabUpscale'), tabCompose: $('tabCompose'), panelUpscale: $('panelUpscale'), panelCompose: $('panelCompose'),
};

const compare = setupCompare(el.compare, el.compareHandle);
const viewer = setupViewer({
  viewer: $('viewer'), stage: $('viewerStage'), img: $('viewerImg'), zoomLabel: $('viewerZoom'),
  fitBtn: $('viewerFit'), oneBtn: $('viewer1x'), holdBtn: $('viewerHold'), closeBtn: $('viewerClose'),
});

/* ---------- 状態 ---------- */
const state = {
  source: null,       // { img, url, name, w, h, bytes }
  workW: 0, workH: 0, // 実際に処理するサイズ（縮小後）
  result: null,       // { canvas, w, h, pngBlob, afterUrl, beforeUrl, ms, backend }
  worker: null,
  running: false,
  phase: '',
  backendName: null,
  wakeLock: null,
  tab: 'upscale',
};

const getScale = () => Number(document.querySelector('input[name=scale]:checked').value);
const getModel = () => document.querySelector('input[name=model]:checked').value;
const getFormat = () => document.querySelector('input[name=format]:checked').value;
const fmtMB = (n) => (n < 1 ? `${Math.round(n * 1000)}KB` : `${n.toFixed(1)}MB`);
const fmtPx = (w, h) => `${w.toLocaleString()}×${h.toLocaleString()}px`;

/* ---------- スタンプ合成（js/composer.js）とのつなぎ ---------- */
const composer = setupComposer({
  IS_IOS, MAX_OUTPUT_PIXELS, MAX_INPUT_LONG_SIDE, MAX_FILE_BYTES,
  showError: (code, detail) => showError(code, detail),
  hideError: () => hideError(),
  confirmDialog: (...a) => confirmDialog(...a),
  upscale: (job) => startUpscale(job),       // スタンプを既存の ESRGAN で高画質化
  finishUpscale: () => finishRun('done'),
  isBusy: () => state.running,
  getModelLabel: () => MODEL_INFO[getModel()].label,
  getResultFile: () => (state.result ? new File([state.result.pngBlob], outName('png'), { type: 'image/png' }) : null),
  sendToUpscale: (file) => { showTab('upscale'); handleFile(file); }, // 合成結果・背景を高画質化タブへ
});

/* ---------- エラー表示 ---------- */
const ERRORS = {
  'unsupported': ['対応していない形式です', 'JPEG・PNG・WebP・GIF・BMP の画像を選んでください。\niPhone の HEIC 画像は、写真アプリから選ぶと自動で JPEG に変換されます。'],
  'decode': ['画像を読み込めませんでした', 'ファイルが壊れているか、このブラウザでは開けない形式です。\n別の画像か、JPEG / PNG に変換した画像でお試しください。'],
  'too-large-file': ['ファイルが大きすぎます', `ファイルサイズは ${MAX_FILE_BYTES / 1024 / 1024}MB までです。画像を小さくしてからお試しください。`],
  'memory': ['メモリが不足しました', '端末のメモリが足りず処理できませんでした。次の方法をお試しください。\n・倍率を「2倍」にする\n・モデルを「高速」にする\n・詳細設定でタイルサイズを小さくする\n・他のアプリやタブを閉じる'],
  'model-load': ['AIモデルを読み込めませんでした', 'インターネット接続を確認して、もう一度お試しください。\n（初回はモデルのダウンロードにネット接続が必要です。2回目以降は端末に保存されたモデルを使います）'],
  'lib-load': ['プログラムを読み込めませんでした', 'インターネット接続を確認して、ページを再読み込みしてください。'],
  'backend': ['この端末では処理できません', 'WebGPU / WebGL / WASM のいずれも使えませんでした。最新のブラウザでお試しください。'],
  'worker': ['処理が中断されました', 'ブラウザが処理を停止しました。メモリ不足の可能性があります。倍率を下げるか、画像を小さくしてお試しください。'],
  'export': ['画像の書き出しに失敗しました', '出力画像が大きすぎる可能性があります。倍率を下げてお試しください。'],
  'stamp-too-large': ['このスタンプは高画質化できません', `AIで高画質化できるのは、長辺 ${MAX_INPUT_LONG_SIDE}px 以内で、高画質化後の画素数がこの端末の上限（約${Math.round(MAX_OUTPUT_PIXELS / 1e6)}メガピクセル）以内のスタンプです。\n「2倍」を選ぶか、小さい素材でお試しください。`],
  'compose-export': ['合成画像の書き出しに失敗しました', '背景画像が大きすぎて、このブラウザでは書き出せなかった可能性があります。\niPhone / iPad の Safari では 16,777,216画素（例: 4096×4096px）以下の背景画像をお使いください。\n他のアプリやタブを閉じると成功することもあります。'],
  'unknown': ['エラーが発生しました', '予期しないエラーです。ページを再読み込みしてもう一度お試しください。'],
};

function showError(code, detail) {
  const [title, text] = ERRORS[code] || ERRORS.unknown;
  el.errorTitle.textContent = title;
  el.errorText.textContent = text;
  el.errorBox.hidden = false;
  el.errorBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (detail) console.warn('[app]', code, detail);
}
const hideError = () => { el.errorBox.hidden = true; };
el.errorClose.addEventListener('click', hideError);

function confirmDialog(title, text, okLabel = 'OK') {
  el.confirmTitle.textContent = title;
  el.confirmText.textContent = text;
  el.confirmOk.textContent = okLabel;
  if (typeof el.confirmDialog.showModal !== 'function') {
    return Promise.resolve(window.confirm(`${title}\n\n${text}`));
  }
  return new Promise((resolve) => {
    el.confirmDialog.addEventListener('close', () => resolve(el.confirmDialog.returnValue === 'ok'), { once: true });
    el.confirmDialog.returnValue = '';
    el.confirmDialog.showModal();
  });
}

/* ---------- モデル情報表示 ---------- */
function cachedKey(model, scale) { return `ai-upscaler:cached:${model}:x${scale}`; }
function isCached(model, scale) {
  try { return localStorage.getItem(cachedKey(model, scale)) === '1'; } catch { return false; }
}
function markCached(model, scale) {
  try { localStorage.setItem(cachedKey(model, scale), '1'); } catch { /* private mode 等 */ }
}

function updateModelInfo() {
  const scale = getScale();
  document.querySelectorAll('.model-size').forEach((n) => {
    const m = n.dataset.model;
    n.textContent = isCached(m, scale) ? 'ダウンロード済み' : `初回ダウンロード 約${fmtMB(MODEL_INFO[m].mb[scale])}`;
  });
  const m = getModel();
  const info = MODEL_INFO[m];
  if (isCached(m, scale)) {
    el.modelNotice.textContent = `✅「${info.label}」${scale}倍モデルは端末に保存済みです。すぐに処理を始められます。`;
  } else {
    el.modelNotice.textContent =
      `📥 初回のみ、AIモデル（約${fmtMB(info.mb[scale])}）とプログラム（約${LIB_MB}MB）をダウンロードします。` +
      `通信環境によっては数秒〜1分ほどかかります。2回目以降は端末に保存され、すぐに起動します。` +
      (m === 'thick' && IS_MOBILE ? '\n⚠ 高品質モデルはスマホでは非常に時間がかかり、メモリ不足になることがあります。' : '');
  }
  el.modelNotice.style.whiteSpace = 'pre-line';
}
document.querySelectorAll('input[name=scale], input[name=model]').forEach((r) => r.addEventListener('change', updateModelInfo));
updateModelInfo();

el.envInfo.textContent =
  `端末: ${IS_IOS ? 'iOS' : IS_MOBILE ? 'モバイル' : 'PC'} / WebGPU: ${'gpu' in navigator ? '対応' : '非対応'} / ` +
  `出力の上限: 約${(MAX_OUTPUT_PIXELS / 1e6).toFixed(0)}メガピクセル`;

/* ---------- 画像の入力 ---------- */
async function handleFile(file) {
  hideError();
  if (!file) return;
  if (state.running) return;

  const type = (file.type || '').toLowerCase();
  const name = file.name || 'image';
  const isHeic = /heic|heif/.test(type) || /\.(heic|heif)$/i.test(name);
  if (!type.startsWith('image/') && !isHeic) return showError('unsupported');
  if (type === 'image/svg+xml') return showError('unsupported');
  if (file.size > MAX_FILE_BYTES) return showError('too-large-file');

  const url = URL.createObjectURL(file);
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  try {
    await img.decode();
  } catch (e) {
    URL.revokeObjectURL(url);
    // Safari は HEIC を開けることがあるので、まずは試してから判定する
    return showError(isHeic || !SUPPORTED.includes(type) ? 'unsupported' : 'decode', e);
  }
  const w = img.naturalWidth, h = img.naturalHeight;
  if (!w || !h) { URL.revokeObjectURL(url); return showError('decode'); }

  let workW = w, workH = h;
  const long = Math.max(w, h);
  if (long > MAX_INPUT_LONG_SIDE) {
    const r = MAX_INPUT_LONG_SIDE / long;
    const nw = Math.round(w * r), nh = Math.round(h * r);
    const ok = await confirmDialog(
      '画像が大きすぎます',
      `この画像は ${fmtPx(w, h)} です。\n長辺 ${MAX_INPUT_LONG_SIDE}px を超える画像は、メモリ不足を防ぐため ${fmtPx(nw, nh)} に縮小してから処理します。\n\n縮小して続けますか？`,
      '縮小して続ける');
    if (!ok) { URL.revokeObjectURL(url); return; }
    workW = nw; workH = nh;
  }

  if (state.source) URL.revokeObjectURL(state.source.url);
  state.source = { img, url, name, w, h, bytes: file.size };
  state.workW = workW; state.workH = workH;

  el.sourceThumb.src = url;
  el.sourceName.textContent = name;
  el.sourceInfo.textContent = `${fmtPx(w, h)}・${fmtMB(file.size / 1024 / 1024)}` +
    (workW !== w ? `\n→ ${fmtPx(workW, workH)} に縮小して処理` : '');
  el.sourceInfo.style.whiteSpace = 'pre-line';
  el.dropZone.hidden = true;
  el.sourceBox.hidden = false;
  el.runBtn.disabled = false;
  clearResult();
}

const onPick = (e) => { handleFile(e.target.files && e.target.files[0]); e.target.value = ''; };
el.fileInput.addEventListener('change', onPick);
el.cameraInput.addEventListener('change', onPick);
el.changeBtn.addEventListener('click', () => el.fileInput.click());

// ドラッグ＆ドロップ（ページ全体で受け付ける。表示中のタブに渡す）
function receiveFiles(files) {
  if (!files.length) return;
  if (state.tab === 'compose') composer.handleFiles(files);
  else handleFile(files[0]);
}
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  receiveFiles([...(e.dataTransfer?.files || [])]);
});
// クリップボードからの貼り付け（PC）
window.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.items || [])].filter((i) => i.type.startsWith('image/')).map((i) => i.getAsFile());
  receiveFiles(files.filter(Boolean));
});

/* ---------- タブ ---------- */
function showTab(name) {
  state.tab = name;
  const compose = name === 'compose';
  el.panelUpscale.hidden = compose;
  el.panelCompose.hidden = !compose;
  el.tabUpscale.setAttribute('aria-selected', String(!compose));
  el.tabCompose.setAttribute('aria-selected', String(compose));
  el.tabUpscale.tabIndex = compose ? -1 : 0;
  el.tabCompose.tabIndex = compose ? 0 : -1;
  const hash = compose ? '#compose' : '';
  if (location.hash !== hash) history.replaceState(null, '', hash || location.pathname + location.search);
  if (compose) composer.onShow();
}
el.tabUpscale.addEventListener('click', () => showTab('upscale'));
el.tabCompose.addEventListener('click', () => showTab('compose'));
[el.tabUpscale, el.tabCompose].forEach((t) => t.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const next = state.tab === 'compose' ? 'upscale' : 'compose';
  showTab(next);
  (next === 'compose' ? el.tabCompose : el.tabUpscale).focus();
}));

/* ---------- Worker ---------- */
function getWorker() {
  if (state.worker) return state.worker;
  const w = new Worker(new URL('./upscale-worker.js', import.meta.url));
  w.onmessage = onWorkerMessage;
  w.onerror = (e) => {
    console.error('[worker error]', e);
    if (state.running) finishRun('error', /importScripts|script/i.test(e.message || '') ? 'lib-load' : 'worker', e.message);
    killWorker();
  };
  state.worker = w;
  return w;
}
function killWorker() {
  if (state.worker) { state.worker.terminate(); state.worker = null; state.backendName = null; }
}

const BACKEND_LABEL = { webgpu: 'WebGPU', webgl: 'WebGL', wasm: 'WASM', cpu: 'CPU' };
let runCtx = null;

function setProgress(pct, label, indeterminate = false) {
  el.progressBar.classList.toggle('indeterminate', indeterminate);
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  el.progressFill.style.width = `${p}%`;
  el.progressBar.setAttribute('aria-valuenow', String(p));
  el.progressPct.textContent = indeterminate ? '' : `${p}%`;
  if (label) el.progressLabel.textContent = label;
}

function onWorkerMessage(ev) {
  const m = ev.data;
  if (!state.running || !runCtx) return;
  switch (m.type) {
    case 'backend':
      state.backendName = m.name;
      el.progressSub.textContent = `計算方式: ${BACKEND_LABEL[m.name] || m.name}` +
        (m.name === 'cpu' ? '（GPUが使えないため、とても時間がかかります）' : m.name === 'wasm' ? '（GPUが使えないため、時間がかかります）' : '') +
        '　処理中は画面を閉じないでください。';
      break;
    case 'status':
      state.phase = m.phase;
      setProgress(0, m.text, m.phase !== 'upscale');
      break;
    case 'load-progress':
      setProgress(m.p * 100, `AIモデルをダウンロード中… (${MODEL_INFO[runCtx.model].label})`);
      break;
    case 'progress': {
      const pct = (m.done / m.total) * 100;
      let label = `${runCtx.label}を高解像度化しています… (${m.done}/${m.total})`;
      if (m.done > 0 && m.elapsed) {
        const remain = (m.elapsed / m.done) * (m.total - m.done) / 1000;
        if (m.done < m.total && m.elapsed > 1500) label += `　残り約${remain < 60 ? `${Math.ceil(remain)}秒` : `${Math.ceil(remain / 60)}分`}`;
      }
      setProgress(pct, label);
      break;
    }
    case 'done':
      markCached(runCtx.model, runCtx.scale);
      updateModelInfo();
      // 呼び出し側が結果を受け取り、後処理が終わったら finishRun('done') を呼ぶ
      runCtx.resolve({ kind: 'done', m });
      break;
    case 'cancelled':
      finishRun('cancelled');
      break;
    case 'error':
      if (m.code === 'model-load' || m.code === 'lib-load') killWorker();
      finishRun('error', m.code, m.detail);
      break;
  }
}

/* ---------- 実行 ---------- */
async function run() {
  if (!state.source || state.running) return;
  hideError();
  const scale = getScale();
  const model = getModel();

  // 出力サイズが端末の上限を超える場合は、さらに縮小するか確認
  let w = state.workW, h = state.workH;
  if (w * h * scale * scale > MAX_OUTPUT_PIXELS) {
    const r = Math.sqrt(MAX_OUTPUT_PIXELS / (w * h * scale * scale));
    const nw = Math.floor(w * r), nh = Math.floor(h * r);
    const ok = await confirmDialog(
      '出力サイズが大きすぎます',
      `${scale}倍にすると ${fmtPx(w * scale, h * scale)} になり、この端末で扱える上限を超えます。\n` +
      `入力を ${fmtPx(nw, nh)} に縮小して、${fmtPx(nw * scale, nh * scale)} で出力しますか？\n（倍率を2倍にすると縮小せずに済む場合があります）`,
      '縮小して続ける');
    if (!ok) return;
    w = nw; h = nh;
  }

  // 入力画素を取得（縮小が必要ならここで高品質に縮小）
  let pixels, hasAlpha = false, beforeBlob = null;
  try {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(state.source.img, 0, 0, w, h);
    const id = ctx.getImageData(0, 0, w, h);
    pixels = id.data.buffer;
    for (let i = 3; i < id.data.length; i += 4) { if (id.data[i] < 255) { hasAlpha = true; break; } }
    if (w !== state.source.w || h !== state.source.h) {
      beforeBlob = await new Promise((r) => c.toBlob(r, 'image/png'));
    }
    c.width = c.height = 0; // iOS のキャンバスメモリを早めに解放
  } catch (e) {
    return showError('memory', e);
  }

  const res = await startUpscale({ pixels, width: w, height: h, scale, model, hasAlpha, label: '画像' });
  if (res.kind !== 'done') return;
  await onDone(res.m, { scale, model, w, h, beforeBlob });
}

/**
 * 高画質化ジョブを Worker に渡す（高画質化タブとスタンプ合成タブで共用）。
 * 戻り値: { kind: 'done', m } | { kind: 'cancelled' } | { kind: 'error', code }
 * kind が 'done' のときは、呼び出し側が後処理のあと必ず finishRun('done') を呼ぶ。
 */
function startUpscale({ pixels, width, height, scale, model = getModel(), hasAlpha = false, label = '画像' }) {
  return new Promise((resolve) => {
    let tile = el.tileSelect.value === 'auto' ? null : Number(el.tileSelect.value);
    if (!tile) tile = IS_MOBILE ? (model === 'thick' ? 64 : 96) : (model === 'thick' ? 96 : 160);

    state.running = true;
    runCtx = { scale, model, label, resolve, started: performance.now() };
    setBusyUi(true);
    el.progressCard.hidden = false;
    el.progressSub.textContent = '処理中は画面を閉じたり、他のアプリに切り替えたりしないでください。';
    setProgress(0, '準備中…', true);
    el.progressCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    requestWakeLock();

    getWorker().postMessage({
      type: 'run', pixels, width, height, scale, modelKey: model,
      tileSize: tile, pad: 16, hasAlpha, backend: el.backendSelect.value,
    }, [pixels]);
  });
}

function setBusyUi(busy) {
  el.runBtn.disabled = busy || !state.source;
  el.changeBtn.disabled = busy;
  el.toComposeBtn.disabled = busy;
  composer.setBusy(busy);
}

el.runBtn.addEventListener('click', run);

el.cancelBtn.addEventListener('click', () => {
  if (!state.running) return;
  el.cancelBtn.disabled = true;
  el.progressLabel.textContent = 'キャンセルしています…';
  if (state.phase === 'upscale') {
    state.worker && state.worker.postMessage({ type: 'cancel' });
    // 1タイルが長い場合に備え、一定時間で強制終了
    const ctx = runCtx;
    setTimeout(() => { if (state.running && runCtx === ctx) { killWorker(); finishRun('cancelled'); } }, 4000);
  } else {
    // モデル読み込み中は中断できないので Worker ごと止める
    killWorker();
    finishRun('cancelled');
  }
});

function finishRun(kind, code, detail) {
  const ctx = runCtx;
  runCtx = null;
  state.running = false;
  state.phase = '';
  setBusyUi(false);
  el.cancelBtn.disabled = false;
  el.progressCard.hidden = true;
  releaseWakeLock();
  if (kind === 'error') showError(code, detail);
  if (ctx) ctx.resolve({ kind, code }); // 'done' のときは解決済みなので何も起きない
}

async function onDone(m, ctx0) {
  setProgress(100, '画像を書き出しています…', true);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = m.width; canvas.height = m.height;
    const ctx = canvas.getContext('2d');
    ctx.putImageData(new ImageData(new Uint8ClampedArray(m.buffer), m.width, m.height), 0, 0);
    const pngBlob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    if (!pngBlob) throw Object.assign(new Error('toBlob returned null'), { code: 'export' });

    clearResult();
    const afterUrl = URL.createObjectURL(pngBlob);
    const beforeUrl = ctx0.beforeBlob ? URL.createObjectURL(ctx0.beforeBlob) : state.source.url;
    state.result = {
      canvas, w: m.width, h: m.height, pngBlob, afterUrl, beforeUrl,
      ownsBefore: !!ctx0.beforeBlob, ms: m.ms, backend: m.backend, scale: ctx0.scale, model: ctx0.model,
      inW: ctx0.w, inH: ctx0.h,
    };
    showResult();
    finishRun('done');
  } catch (e) {
    finishRun('error', e.code || 'memory', e);
  }
}

function showResult() {
  const r = state.result;
  el.compare.style.aspectRatio = `${r.w} / ${r.h}`;
  el.afterImg.src = r.afterUrl;
  el.beforeImg.src = r.beforeUrl;
  compare.reset();
  el.resultInfo.textContent =
    `${fmtPx(r.inW, r.inH)} → ${fmtPx(r.w, r.h)}（${r.scale}倍・${MODEL_INFO[r.model].label}）` +
    `　${(r.ms / 1000).toFixed(1)}秒・${BACKEND_LABEL[r.backend] || r.backend}`;
  el.resultCard.hidden = false;
  resultShare.reset();
  composer.setResultAvailable(true);
  updateOutputUi();
  el.resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function clearResult() {
  const r = state.result;
  composer.setResultAvailable(false);
  if (!r) { el.resultCard.hidden = true; return; }
  URL.revokeObjectURL(r.afterUrl);
  if (r.ownsBefore) URL.revokeObjectURL(r.beforeUrl);
  r.canvas.width = r.canvas.height = 0;
  state.result = null;
  el.afterImg.removeAttribute('src');
  el.beforeImg.removeAttribute('src');
  el.resultCard.hidden = true;
}

/* ---------- 出力 ---------- */
document.querySelectorAll('input[name=format]').forEach((r) => r.addEventListener('change', updateOutputUi));
el.qualityInput.addEventListener('input', () => { el.qualityOut.textContent = el.qualityInput.value; });

function updateOutputUi() {
  el.qualityRow.hidden = getFormat() !== 'jpeg';
  resultShare.reset();
  const share = canShareFiles();
  el.shareBtn.hidden = !share;
  el.saveHint.textContent = share && IS_IOS
    ? 'iPhone で写真アプリに保存するには「共有・写真に保存」→「画像を保存」を選んでください。'
    : '';
}

function outName(ext) {
  const r = state.result;
  const base = (state.source?.name || 'image').replace(/\.[^.]+$/, '');
  return `${base}_x${r.scale}.${ext}`;
}

async function makeOutputFile() {
  const r = state.result;
  if (getFormat() === 'png') return new File([r.pngBlob], outName('png'), { type: 'image/png' });
  // JPEG は透明部分を白で塗りつぶしてから書き出す
  const c = document.createElement('canvas');
  c.width = r.w; c.height = r.h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, r.w, r.h);
  ctx.drawImage(r.canvas, 0, 0);
  const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', Number(el.qualityInput.value) / 100));
  c.width = c.height = 0;
  if (!blob) throw Object.assign(new Error('jpeg export failed'), { code: 'export' });
  return new File([blob], outName('jpg'), { type: 'image/jpeg' });
}

el.downloadBtn.addEventListener('click', async () => {
  if (!state.result) return;
  try {
    el.downloadBtn.disabled = true;
    downloadFile(await makeOutputFile());
  } catch (e) {
    showError(e.code || 'export', e);
  } finally {
    el.downloadBtn.disabled = false;
  }
});

const resultShare = bindShareButton(el.shareBtn, () => {
  if (!state.result) throw Object.assign(new Error('no result'), { code: 'export' });
  return makeOutputFile();
}, (e) => showError(e.code || 'export', e));
el.qualityInput.addEventListener('change', () => resultShare.reset());

// 高画質化した結果を、劣化なし（PNG）のままスタンプ合成の背景にする
el.toComposeBtn.addEventListener('click', async () => {
  if (!state.result || state.running) return;
  showTab('compose');
  await composer.setBaseFile(new File([state.result.pngBlob], outName('png'), { type: 'image/png' }));
});

el.zoomBtn.addEventListener('click', () => {
  const r = state.result;
  if (r) viewer.open(r.afterUrl, r.beforeUrl, r.w, r.h);
});

/* ---------- 画面スリープ防止 ---------- */
async function requestWakeLock() {
  try { if ('wakeLock' in navigator) state.wakeLock = await navigator.wakeLock.request('screen'); } catch { /* 任意 */ }
}
function releaseWakeLock() {
  try { state.wakeLock && state.wakeLock.release(); } catch { /* noop */ }
  state.wakeLock = null;
}

/* ---------- 初期表示 ---------- */
showTab(location.hash === '#compose' ? 'compose' : 'upscale');

/* ---------- PWA ---------- */
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW registration failed', e));
  });
}
