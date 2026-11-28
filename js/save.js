/* 保存・共有の共通処理（高画質化タブとスタンプ合成タブで共用） */

export const toBlob = (canvas, type, quality) =>
  new Promise((resolve) => canvas.toBlob(resolve, type, quality));

/** ファイル共有（navigator.share の files）が使えるか */
export function canShareFiles() {
  try {
    return !!(navigator.canShare && navigator.share &&
      navigator.canShare({ files: [new File([new Blob(['x'])], 'x.png', { type: 'image/png' })] }));
  } catch {
    return false;
  }
}

/** ダウンロードリンクで保存する */
export function downloadFile(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * 共有ボタンをつなぐ。
 * iPhone の Safari は、タップから時間が経つと navigator.share を拒否する（NotAllowedError）。
 * 大きな画像は書き出しに時間がかかるので、拒否されたら作ったファイルを取っておき、
 * 「もう一度タップ」ですぐに共有できるようにする。
 */
export function bindShareButton(btn, makeFile, onError) {
  const label = btn.textContent;
  let ready = null;
  const reset = () => { ready = null; btn.textContent = label; };

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const file = ready || await makeFile();
      ready = null;
      try {
        await navigator.share({ files: [file] });
        btn.textContent = label;
      } catch (e) {
        if (e && e.name === 'NotAllowedError') {
          ready = file;
          btn.textContent = '✅ 準備できました。もう一度タップして共有';
          return;
        }
        if (e && e.name === 'AbortError') { btn.textContent = label; return; } // 共有シートを閉じた
        throw e;
      }
    } catch (e) {
      reset();
      onError(e);
    } finally {
      btn.disabled = false;
    }
  });
  return { reset };
}
