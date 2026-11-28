// 処理前／処理後の左右スライダー比較（マウス・タッチ・キーボード対応）
export function setupCompare(root, handle) {
  let pos = 50;
  let dragging = false;

  const set = (p) => {
    pos = Math.max(0, Math.min(100, p));
    root.style.setProperty('--pos', `${pos}%`);
    handle.setAttribute('aria-valuenow', String(Math.round(pos)));
  };
  const fromEvent = (e) => {
    const r = root.getBoundingClientRect();
    set(((e.clientX - r.left) / r.width) * 100);
  };

  // touch-action: pan-y なので縦スクロールはブラウザに任せ、横方向の操作だけ受け取る
  root.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    dragging = true;
    root.setPointerCapture(e.pointerId);
    fromEvent(e);
  });
  root.addEventListener('pointermove', (e) => { if (dragging) fromEvent(e); });
  const end = () => { dragging = false; };
  root.addEventListener('pointerup', end);
  root.addEventListener('pointercancel', end);

  handle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 10 : 2;
    if (e.key === 'ArrowLeft') { set(pos - step); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { set(pos + step); e.preventDefault(); }
    else if (e.key === 'Home') { set(0); e.preventDefault(); }
    else if (e.key === 'End') { set(100); e.preventDefault(); }
  });

  return { reset: () => set(50) };
}
