// 全画面の拡大ビューア（ピンチズーム・パン・ホイール・ダブルタップ）
export function setupViewer(els) {
  const { viewer, stage, img, zoomLabel, fitBtn, oneBtn, holdBtn, closeBtn } = els;
  let natW = 1, natH = 1;
  let s = 1, tx = 0, ty = 0;
  let fit = 1;
  let afterSrc = '', beforeSrc = '';
  const pointers = new Map();
  let pinch = null;
  let lastTap = 0;
  let lastFocus = null;

  const maxScale = () => Math.max(fit * 2, 8);

  function apply() {
    const vw = stage.clientWidth, vh = stage.clientHeight;
    const w = natW * s, h = natH * s;
    // 画像が画面より小さい方向は中央寄せ、大きい方向ははみ出しすぎないよう制限
    tx = w <= vw ? (vw - w) / 2 : Math.min(0, Math.max(vw - w, tx));
    ty = h <= vh ? (vh - h) / 2 : Math.min(0, Math.max(vh - h, ty));
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`;
    img.style.imageRendering = s >= 2 ? 'pixelated' : 'auto';
    zoomLabel.textContent = `${Math.round(s * 100)}%`;
  }

  function zoomAt(px, py, ns) {
    ns = Math.max(fit, Math.min(maxScale(), ns));
    tx = px - (px - tx) * (ns / s);
    ty = py - (py - ty) * (ns / s);
    s = ns;
    apply();
  }

  function toFit() {
    const vw = stage.clientWidth, vh = stage.clientHeight;
    fit = Math.min(1, vw / natW, vh / natH);
    s = fit;
    apply();
  }

  function toOne(px, py) {
    if (px === undefined) { px = stage.clientWidth / 2; py = stage.clientHeight / 2; }
    zoomAt(px, py, 1);
  }

  const local = (e) => {
    const r = stage.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };

  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, local(e));
    stage.classList.add('dragging');
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), s, mx: (a[0] + b[0]) / 2, my: (a[1] + b[1]) / 2 };
    }
    // ダブルタップ / ダブルクリックで「全体」⇔「等倍」
    if (pointers.size === 1) {
      const now = Date.now();
      if (now - lastTap < 300) {
        const [px, py] = local(e);
        if (s > fit * 1.05) toFit(); else toOne(px, py);
        lastTap = 0;
      } else lastTap = now;
    }
  });

  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId);
    const cur = local(e);
    pointers.set(e.pointerId, cur);
    if (pointers.size === 2 && pinch) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      // 2本指の中点の移動でパン、距離の変化でズーム
      tx += mx - pinch.mx; ty += my - pinch.my;
      pinch.mx = mx; pinch.my = my;
      zoomAt(mx, my, pinch.s * (d / pinch.d));
    } else if (pointers.size === 1) {
      tx += cur[0] - prev[0];
      ty += cur[1] - prev[1];
      apply();
    }
  });

  const up = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0) stage.classList.remove('dragging');
  };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const [px, py] = local(e);
    zoomAt(px, py, s * Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });

  fitBtn.addEventListener('click', toFit);
  oneBtn.addEventListener('click', () => toOne());

  // 押している間だけ処理前を表示
  const showBefore = (on) => { img.src = on ? beforeSrc : afterSrc; };
  holdBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); showBefore(true); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((t) => holdBtn.addEventListener(t, () => showBefore(false)));
  holdBtn.addEventListener('contextmenu', (e) => e.preventDefault());

  function close() {
    viewer.hidden = true;
    document.body.style.overflow = '';
    if (lastFocus) lastFocus.focus();
  }
  closeBtn.addEventListener('click', close);
  document.addEventListener('keydown', (e) => {
    if (viewer.hidden) return;
    if (e.key === 'Escape') close();
    if (e.key === '+' || e.key === '=') zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, s * 1.25);
    if (e.key === '-') zoomAt(stage.clientWidth / 2, stage.clientHeight / 2, s / 1.25);
  });
  window.addEventListener('resize', () => { if (!viewer.hidden) toFit(); });

  return {
    open(after, before, w, h) {
      afterSrc = after; beforeSrc = before;
      natW = w; natH = h;
      img.src = after;
      // 処理前（小さい画像）に切り替えても同じ大きさで表示されるよう CSS で寸法を固定
      img.style.width = `${w}px`;
      img.style.height = `${h}px`;
      lastFocus = document.activeElement;
      viewer.hidden = false;
      document.body.style.overflow = 'hidden';
      requestAnimationFrame(toFit);
      closeBtn.focus();
    },
  };
}
