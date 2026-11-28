# AI高画質化（ブラウザ完結型 AI アップスケーラー）

画像を AI で **2倍 / 4倍** に高解像度化する静的 Web サイトです。
推論はすべてブラウザ内（Web Worker + TensorFlow.js）で行い、**画像を外部に送信しません**。
ビルド不要で、GitHub Pages などの静的ホスティングにそのまま置けます。

## 全体構成

```
[メインスレッド: js/app.js]                         [Web Worker: js/upscale-worker.js]
 画像入力（選択/カメラ/D&D/貼り付け）                   TensorFlow.js を importScripts（CDN）
 サイズ確認・縮小ダイアログ                             バックエンド自動選択 WebGL → WebGPU → WASM → CPU
 canvas → RGBA 画素  ── postMessage(転送) ──────▶      モデル読み込み（IndexedDB キャッシュ優先）
 進捗バー / キャンセル ◀── progress / done ──────      タイル分割（例 96〜160px + 周囲16px）で推論
 比較スライダー / 拡大ビューア / 保存・共有              出力 RGBA を組み立てて返却（転送）
```

- **モデル**: UpscalerJS の ESRGAN 系学習済みモデル（TensorFlow.js Layers 形式）を jsDelivr から取得
  - 高速 = `@upscalerjs/esrgan-slim`（約0.9MB）／標準 = `esrgan-medium`（約2.8MB）／高品質 = `esrgan-thick`（約29MB）
- **タイル分割**: 入力をタイルに分け、各タイルに周囲 16px の「のりしろ」を付けて推論し、中央部分だけを貼り合わせます。
  WebGL / WASM で、タイル分割あり・なしの出力が一致する（差 0〜1/255）ことを確認済みです。
- **メモリ対策**: 入力長辺 2048px 上限（超えたら確認して縮小）、出力画素数の上限（iOS 約1,670万画素 / その他モバイル 2,500万 / PC 6,400万）。超える場合は確認ダイアログで縮小。
- **キャンセル**: タイルごとに中断フラグを確認。モデル読み込み中は Worker ごと停止します。
- **2回目以降の高速起動**: モデルは IndexedDB、アプリ本体と TensorFlow.js は Service Worker でキャッシュ（PWA）。

## ファイル一覧

```
.
├── index.html               画面（日本語 UI）
├── css/style.css            レスポンシブ + ダークモード
├── js/
│   ├── app.js               入力・設定・進捗・結果表示・保存/共有・エラー表示
│   ├── upscale-worker.js    推論 Worker（バックエンド選択・モデル読み込み・タイル処理）
│   ├── compare.js           処理前/処理後の左右スライダー比較（タッチ・キーボード対応）
│   └── viewer.js            全画面拡大ビューア（ピンチズーム・パン・ホイール・ダブルタップ）
├── sw.js                    Service Worker（オフライン起動・ライブラリキャッシュ）
├── manifest.webmanifest     PWA マニフェスト
├── icons/                   アプリアイコン（SVG / PNG 192・512 / apple-touch-icon 180）
├── tools/serve.ps1          Windows 用の簡易ローカルサーバー（Python/Node 不要）
├── .nojekyll                GitHub Pages で Jekyll 処理を無効化
└── README.md
```

## ローカルでの動かし方

Web Worker と Service Worker を使うため、`file://` で直接開くのではなく **ローカルサーバー経由** で開いてください。
`http://localhost` は安全なコンテキスト扱いになるので PWA も動作します。いずれかの方法で起動し、 http://localhost:8080/ を開きます。

- Python がある場合: `python -m http.server 8080`
- Node.js がある場合: `npx serve -l 8080 .`
- Windows（追加インストール不要）: `powershell -ExecutionPolicy Bypass -File tools\serve.ps1`

スマホ実機で試すときは、PC と同じ Wi-Fi で `http://<PCのIP>:8080/` を開きます。ただし HTTPS でないため
Service Worker / Web Share / WebGPU などは無効になります。実機確認は GitHub Pages（HTTPS）に置くのが簡単です。

## GitHub Pages で公開する手順

1. GitHub で新しいリポジトリを作成（例: `ai-upscaler`、Public）
2. このフォルダの中身をリポジトリのルートに置いて push
   ```
   git init
   git add .
   git commit -m "AI upscaler"
   git branch -M main
   git remote add origin https://github.com/<ユーザー名>/ai-upscaler.git
   git push -u origin main
   ```
3. リポジトリの **Settings → Pages** を開き、Source を「Deploy from a branch」、Branch を `main` / `/(root)` にして Save
4. 1〜2分後に `https://<ユーザー名>.github.io/ai-upscaler/` で公開されます
5. 更新するときは、ファイルを変えて push した後、`sw.js` の `VERSION` を上げると古いキャッシュが確実に入れ替わります

パスはすべて相対パスなので、サブディレクトリ配下（`/ai-upscaler/`）でもそのまま動きます。

## 動作環境とバックエンド

| 優先順 | バックエンド | 備考 |
|---|---|---|
| 1 | WebGL（OffscreenCanvas） | Chrome / Edge / Firefox / Safari 17+ の Worker 内で使用 |
| 2 | WebGPU | WebGL が使えないときのみ自動選択。詳細設定で手動選択も可（実験的） |
| 3 | WASM | GPU が使えない端末。数倍〜十数倍遅い |
| 4 | CPU | 最終手段。とても遅い |

**WebGPU を自動選択の先頭にしていない理由**: TensorFlow.js 4.22 の WebGPU バックエンドでこのモデルを実行すると、
WebGL / WASM の結果（両者は ±1 で一致）と比べて平均 3/255、最大 117/255 のずれが出て、タイルの形によって結果が変わる
（＝継ぎ目が出る）ことを開発時のテストで確認しました。速度は WebGPU の方が速いため、将来の TF.js で修正されたら
`js/upscale-worker.js` の `initBackend` の順番を入れ替えてください。

## 使っているモデルとライブラリのライセンス

| 名前 | 用途 | ライセンス | 入手元 |
|---|---|---|---|
| TensorFlow.js 4.22.0（`@tensorflow/tfjs`, `tfjs-backend-webgpu`, `tfjs-backend-wasm`） | 推論エンジン | Apache-2.0 | https://github.com/tensorflow/tfjs |
| `@upscalerjs/esrgan-slim` 1.0.0 | 高速モデル（RDN） | MIT（© 2022 Kevin Scott） | https://upscalerjs.com/ |
| `@upscalerjs/esrgan-medium` 1.0.0 | 標準モデル（RDN） | MIT（© 2022 Kevin Scott） | 同上 |
| `@upscalerjs/esrgan-thick` 1.0.0 | 高品質モデル（RRDN） | MIT（© 2022 Kevin Scott） | 同上 |

- モデル・ライブラリはリポジトリに同梱せず、実行時に jsDelivr CDN から読み込みます。
- `esrgan-thick` が使う独自レイヤー（`MultiplyBeta`, `PixelShuffle{N}x`）は UpscalerJS の定義と同じ動作を `upscale-worker.js` 内で登録しています。
- 各モデルのメタデータによると学習データは DIV2K です。DIV2K は研究目的で公開されたデータセットなので、
  商用サービスとして公開する場合は、学習データ由来の制約がないかご自身でも確認してください。
- このサイト自体のコード（本リポジトリ）は自由にライセンスを付けられます（例: MIT）。

## 任意機能について

- **PWA**: 対応済み。ホーム画面に追加でき、2回目以降はキャッシュから起動。モデルは IndexedDB に保存されます。
- **イラスト向け / 写真向けの切り替え**: 未対応。今回使っている UpscalerJS のモデルはいずれも写真（DIV2K）で学習した汎用モデルで、
  ライセンスが明確で TF.js 形式のまま CDN から使えるイラスト専用モデルが見つからなかったためです。
  代わりに「高速 / 標準 / 高品質」の3段階で切り替えられるようにしています。
  イラスト用を追加する場合は、Real-ESRGAN の anime 系モデル（BSD-3-Clause）を ONNX に変換して自前でホストし、
  onnxruntime-web で推論する Worker を追加するのが現実的です（モデルが十数MBあるため、スマホでは重くなります）。

## 既知の制限

- iOS Safari ではキャンバスの上限（約1,670万画素）があるため、4倍出力は入力 約1024×1024px 程度までになります（超える場合は縮小を提案）。
- 処理中に別アプリへ切り替えると、iOS / Android が Worker を止めることがあります。その場合はもう一度実行してください。
- 「高品質」モデルはスマホでは非常に時間がかかり、メモリ不足になることがあります。
- HEIC は Safari 以外のブラウザでは読み込めません（iPhone の写真アプリから選ぶと通常は自動で JPEG に変換されます）。
