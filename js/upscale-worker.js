/* AI高画質化 – 推論用 Web Worker
 * TensorFlow.js + UpscalerJS の ESRGAN 学習済みモデルをタイル分割で実行する。
 * 画像データはこの Worker 内だけで処理され、外部へは送信しない。
 */
'use strict';

const TFJS_VERSION = '4.22.0';
const CDN = 'https://cdn.jsdelivr.net/npm';
const TFJS_URL = `${CDN}/@tensorflow/tfjs@${TFJS_VERSION}/dist/tf.min.js`;
const WEBGPU_URL = `${CDN}/@tensorflow/tfjs-backend-webgpu@${TFJS_VERSION}/dist/tf-backend-webgpu.min.js`;
const WASM_URL = `${CDN}/@tensorflow/tfjs-backend-wasm@${TFJS_VERSION}/dist/tf-backend-wasm.min.js`;
const WASM_DIR = `${CDN}/@tensorflow/tfjs-backend-wasm@${TFJS_VERSION}/dist/`;

// モデル定義（UpscalerJS @upscalerjs/esrgan-* v1.0.0）
// range: モデルの入出力レンジ（rdn は 0-255、rrdn は 0-1）
const MODELS = {
  slim:   { pkg: 'esrgan-slim',   version: '1.0.0', range: 255 },
  medium: { pkg: 'esrgan-medium', version: '1.0.0', range: 255 },
  thick:  { pkg: 'esrgan-thick',  version: '1.0.0', range: 1 },
};

let tfLoaded = false;
let backend = null;
let current = { key: null, model: null };
let cancelRequested = false;
let busy = false;

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

function loadScript(url) {
  try {
    importScripts(url);
  } catch (e) {
    const err = new Error(`script-load: ${url}`);
    err.code = 'lib-load';
    throw err;
  }
}

function ensureTf() {
  if (tfLoaded) return;
  loadScript(TFJS_URL);
  registerCustomLayers();
  tfLoaded = true;
}

/* esrgan-thick（RRDN）が使う独自レイヤー。UpscalerJS の定義と同じ動作。 */
function registerCustomLayers() {
  const Layer = tf.layers.Layer;
  const first = (x) => (Array.isArray(x) ? x[0] : x);
  class MultiplyBeta extends Layer {
    constructor(config) { super(config || {}); this.beta = 0.2; }
    call(inputs) { return tf.mul(first(inputs), this.beta); }
    static get className() { return 'MultiplyBeta'; }
  }
  tf.serialization.registerClass(MultiplyBeta);
  [2, 3, 4, 8].forEach((s) => {
    class PixelShuffle extends Layer {
      constructor(config) { super(config || {}); this.scale = s; }
      computeOutputShape(shape) { return [shape[0], shape[1], shape[2], 3]; }
      call(inputs) { return tf.depthToSpace(first(inputs), this.scale, 'NHWC'); }
      static get className() { return `PixelShuffle${s}x`; }
    }
    tf.serialization.registerClass(PixelShuffle);
  });
}

async function testBackend() {
  // 小さな畳み込みを実際に実行して、バックエンドが本当に動くか確認する
  const t = tf.tidy(() => tf.conv2d(tf.ones([1, 8, 8, 3]), tf.ones([3, 3, 3, 4]), 1, 'same'));
  const d = await t.data();
  t.dispose();
  if (!(d[0] > 0)) throw new Error('backend self-test failed');
}

async function initBackend(preferred) {
  ensureTf();
  if (backend && (preferred === 'auto' || preferred === backend)) return backend;

  // 自動選択の順番: WebGL → WebGPU → WASM → CPU
  // TF.js 4.22 の WebGPU バックエンドは、この ESRGAN モデルで WebGL / WASM と
  // 出力がずれる（色ズレ・ノイズ）ことを確認したため、WebGL を優先する。
  // WebGPU は WebGL が使えない端末と、詳細設定で明示的に選んだときだけ使う。
  const order = [];
  if (preferred && preferred !== 'auto') order.push(preferred);
  if (typeof OffscreenCanvas !== 'undefined') order.push('webgl');
  if (self.navigator && self.navigator.gpu) order.push('webgpu');
  order.push('wasm', 'cpu');

  const tried = new Set();
  for (const name of order) {
    if (tried.has(name)) continue;
    tried.add(name);
    try {
      if (name === 'webgpu' && !tf.findBackendFactory('webgpu')) loadScript(WEBGPU_URL);
      if (name === 'wasm' && !tf.findBackendFactory('wasm')) {
        loadScript(WASM_URL);
        tf.wasm.setWasmPaths(WASM_DIR);
      }
      const ok = await tf.setBackend(name);
      if (!ok) continue;
      await tf.ready();
      await testBackend();
      backend = name;
      // バックエンドを変えたらモデルは作り直す
      if (current.model) { current.model.dispose(); current = { key: null, model: null }; }
      post({ type: 'backend', name });
      return name;
    } catch (e) {
      console.warn(`[worker] backend ${name} unavailable:`, e);
    }
  }
  const err = new Error('利用できる計算バックエンドがありません');
  err.code = 'backend';
  throw err;
}

async function loadModel(key, scale) {
  const id = `${key}-x${scale}`;
  if (current.key === id && current.model) return current.model;
  if (current.model) { current.model.dispose(); current = { key: null, model: null }; }

  const def = MODELS[key];
  const cacheKey = `indexeddb://ai-upscaler-${def.pkg}-${def.version}-x${scale}`;
  const url = `${CDN}/@upscalerjs/${def.pkg}@${def.version}/models/x${scale}/model.json`;

  let model = null;
  try {
    model = await tf.loadLayersModel(cacheKey);
    post({ type: 'status', phase: 'model', text: '端末に保存済みのモデルを読み込みました' });
  } catch (_) { /* キャッシュなし */ }

  if (!model) {
    post({ type: 'status', phase: 'model', text: 'AIモデルをダウンロード中…' });
    try {
      model = await tf.loadLayersModel(url, {
        onProgress: (p) => post({ type: 'load-progress', p }),
      });
    } catch (e) {
      const err = new Error(String(e && e.message || e));
      err.code = 'model-load';
      throw err;
    }
    try { await model.save(cacheKey); } catch (e) { console.warn('[worker] model cache save failed', e); }
  }

  // ウォームアップ（シェーダーのコンパイル等）
  post({ type: 'status', phase: 'warmup', text: 'AIモデルを準備中…' });
  const w = tf.tidy(() => model.predict(tf.zeros([1, 16, 16, 3])));
  await w.data();
  w.dispose();

  current = { key: id, model };
  return model;
}

const yieldToEvents = () => new Promise((r) => setTimeout(r, 0));

async function run(job) {
  const { pixels, width, height, scale, modelKey, tileSize, pad, hasAlpha } = job;
  cancelRequested = false;

  await initBackend(job.backend || 'auto');
  const model = await loadModel(modelKey, scale);
  if (cancelRequested) return post({ type: 'cancelled' });

  const range = MODELS[modelKey].range;
  const src = new Uint8ClampedArray(pixels);
  const W = width * scale;
  const H = height * scale;

  let out;
  try {
    out = new Uint8ClampedArray(W * H * 4);
  } catch (e) {
    const err = new Error('output buffer allocation failed');
    err.code = 'memory';
    throw err;
  }

  const cols = Math.ceil(width / tileSize);
  const rows = Math.ceil(height / tileSize);
  const total = cols * rows;
  let done = 0;
  const t0 = performance.now();
  post({ type: 'status', phase: 'upscale', text: '高解像度化しています…' });
  post({ type: 'progress', done: 0, total });

  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < cols; tx++) {
      if (cancelRequested) return post({ type: 'cancelled' });

      // 担当範囲（inner）と、文脈用に周囲 pad px を足した入力範囲（outer）
      const ix0 = tx * tileSize, iy0 = ty * tileSize;
      const ix1 = Math.min(ix0 + tileSize, width), iy1 = Math.min(iy0 + tileSize, height);
      const ox0 = Math.max(0, ix0 - pad), oy0 = Math.max(0, iy0 - pad);
      const ox1 = Math.min(width, ix1 + pad), oy1 = Math.min(height, iy1 + pad);
      const ow = ox1 - ox0, oh = oy1 - oy0;
      const iw = ix1 - ix0, ih = iy1 - iy0;

      const rgb = new Float32Array(ow * oh * 3);
      const alpha = hasAlpha ? new Float32Array(iw * ih) : null;
      for (let y = 0; y < oh; y++) {
        let si = ((oy0 + y) * width + ox0) * 4;
        let di = y * ow * 3;
        for (let x = 0; x < ow; x++, si += 4, di += 3) {
          rgb[di] = src[si]; rgb[di + 1] = src[si + 1]; rgb[di + 2] = src[si + 2];
        }
      }
      if (alpha) {
        for (let y = 0; y < ih; y++) {
          let si = ((iy0 + y) * width + ix0) * 4 + 3;
          for (let x = 0; x < iw; x++, si += 4) alpha[y * iw + x] = src[si];
        }
      }

      const result = tf.tidy(() => {
        let x = tf.tensor4d(rgb, [1, oh, ow, 3]);
        if (range === 1) x = x.div(255);
        let y = model.predict(x);
        if (range === 1) y = y.mul(255);
        y = y.squeeze([0]).slice([(iy0 - oy0) * scale, (ix0 - ox0) * scale, 0], [ih * scale, iw * scale, 3]);
        y = y.clipByValue(0, 255);
        if (alpha) {
          const a = tf.image.resizeBilinear(tf.tensor3d(alpha, [ih, iw, 1]), [ih * scale, iw * scale]);
          y = tf.concat([y, a], 2);
        }
        return y;
      });
      const data = await result.data();
      result.dispose();

      const ch = alpha ? 4 : 3;
      const tw = iw * scale, th = ih * scale;
      const bx = ix0 * scale, by = iy0 * scale;
      for (let y = 0; y < th; y++) {
        let di = ((by + y) * W + bx) * 4;
        let si = y * tw * ch;
        for (let x = 0; x < tw; x++, di += 4, si += ch) {
          out[di] = data[si]; out[di + 1] = data[si + 1]; out[di + 2] = data[si + 2];
          out[di + 3] = alpha ? data[si + 3] : 255;
        }
      }

      done++;
      post({ type: 'progress', done, total, elapsed: performance.now() - t0 });
      await yieldToEvents(); // キャンセル要求を受け取れるようにする
    }
  }

  post({ type: 'done', buffer: out.buffer, width: W, height: H, ms: performance.now() - t0, backend },
    [out.buffer]);
}

function classifyError(e) {
  if (e && e.code) return e.code;
  const m = String((e && (e.message || e)) || '').toLowerCase();
  if (/memory|oom|allocat|context lost|context_lost|out of|rangeerror|array buffer/.test(m)) return 'memory';
  if (/fetch|network|load|404|json/.test(m)) return 'model-load';
  return 'unknown';
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (msg.type === 'cancel') { cancelRequested = true; return; }
  if (msg.type === 'run') {
    if (busy) return;
    busy = true;
    try {
      await run(msg);
    } catch (e) {
      console.error('[worker]', e);
      post({ type: 'error', code: classifyError(e), detail: String(e && e.message || e) });
    } finally {
      busy = false;
    }
  }
};
