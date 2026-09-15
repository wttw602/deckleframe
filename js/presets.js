/* 出力プリセットと初期設定。classic script なので window に生やす。 */
(function (global) {
  'use strict';

  // 2026年8月時点の各SNSの推奨サイズ。
  // - Instagram は2025年のグリッド変更で 3:4 (1080x1440) が追加され、
  //   プロフィールグリッドのトリミングと一致するようになった。4:5 は今も主力。
  // - X はタイムライン上 1:1〜2:1 だけが無加工表示。4:5 は中央クロップされ、
  //   タップで全体が見える。
  var PRESETS = [
    { id: 'ig-story', group: 'Instagram', label: 'Story / Reels', ratio: '9:16', w: 1080, h: 1920 },
    { id: 'ig-4x5', group: 'Instagram', label: 'Feed 縦', ratio: '4:5', w: 1080, h: 1350 },
    { id: 'ig-3x4', group: 'Instagram', label: 'Feed 縦（グリッド一致）', ratio: '3:4', w: 1080, h: 1440 },
    { id: 'ig-1x1', group: 'Instagram', label: 'Feed 正方形', ratio: '1:1', w: 1080, h: 1080 },
    { id: 'x-16x9', group: 'X', label: '横長（TLで無加工）', ratio: '16:9', w: 1600, h: 900 },
    { id: 'x-4x5', group: 'X', label: '縦長（TLでは中央クロップ）', ratio: '4:5', w: 1080, h: 1350 },
    { id: 'original', group: 'その他', label: '元比率のまま', ratio: '長辺指定', w: null, h: null },
    // 比率だけのプリセット。w/h はピクセル数ではなく比率で、写真の向きに合わせて使う
    // （縦位置の写真なら 2:3 や 4:5 になる）。出力の大きさは、通常時は長辺の指定から、
    // 原寸モードでは写真＋枠から決まる。原寸モードで選べるのはこれらだけ。
    { id: 'ratio-3x2', group: 'その他', label: '3:2', ratio: '3:2', w: 3, h: 2, ratioOnly: true },
    { id: 'ratio-5x4', group: 'その他', label: '5:4', ratio: '5:4', w: 5, h: 4, ratioOnly: true },
    { id: 'ratio-1x1', group: 'その他', label: '正方形', ratio: '1:1', w: 1, h: 1, ratioOnly: true },
  ];

  var PRESETS_BY_ID = {};
  PRESETS.forEach(function (p) {
    PRESETS_BY_ID[p.id] = p;
  });

  // 枠の太さと文字の大きさは、出力の中に置いた写真の短辺に対する割合で持つ。こうすれば
  // プリセットや原寸モードを切り替えても、写真に対する枠と文字の大きさが変わらない。
  var DEFAULT_SETTINGS = {
    presetId: 'ig-4x5',
    longEdge: 2048, // 「元比率のまま」と比率だけのプリセットで使う（原寸モードでは使わない）
    outerColor: '#ffffff',
    outerPct: 6,
    innerColor: '#111111',
    innerPct: 0.5,
    format: 'jpeg',
    quality: 0.92,
    fullRes: false, // true = 写真を縮めず原寸で置き、枠を外側に足す（比率だけのプリセットしか選べない）
    fullResPresetId: 'ratio-3x2', // 原寸モードを入れたときに選ぶ比率（前回原寸モードで使ったもの）
    text: {
      enabled: true,
      showCaption: true,
      showExifPrimary: true,
      showExifSecondary: true,
      captionPosition: 'above', // 'above' | 'below'
      verticalPos: 50, // 0 = 写真のすぐ下、100 = 画像の下端
      sizeScale: 1,
      colorMode: 'auto', // 'auto' | 'custom'
      primaryColor: '#1a1a1a',
      secondaryColor: '#6b6b6b',
    },
  };

  global.BF_PRESETS = PRESETS;
  global.BF_PRESETS_BY_ID = PRESETS_BY_ID;
  global.BF_DEFAULT_SETTINGS = DEFAULT_SETTINGS;
})(window);
