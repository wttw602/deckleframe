/* 描画の中核。UI から独立していて、プレビューと書き出しの両方がここを通る。 */
(function (global) {
  'use strict';

  var FONT_STACK = 'Inter, "Segoe UI", Arial, sans-serif';

  var BASE_FONT_RATIO = 0.022; // 写真の短辺に対する基準フォントサイズ
  var LINE_HEIGHT_RATIO = 1.35;
  var LINE_GAP_RATIO = 0.25;
  var BAND_PADDING_RATIO = 1.2; // 文字帯の上下パディング合計（フォントサイズ比）
  var FRAME_MAX_RATIO = 0.45; // 外枠＋内枠が写真の短辺のこれ以上を食わないようにする

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function gcd(a, b) {
    while (b) {
      var t = b;
      b = a % b;
      a = t;
    }
    return a;
  }

  function clampLongEdge(settings) {
    return Math.max(320, Math.min(8192, settings.longEdge || 2048));
  }

  /*
   * 出力 W×H の中に置いたときの写真の短辺を求める。枠の太さも文字帯の高さもこの長さに
   * 比例するので、「写真＋枠＋文字帯がちょうど収まる」大きさを式で解く。
   * 写真の短辺を s、枠を F·s、文字帯を D·s、写真の縦横比を r とすると、横位置の写真なら
   *   幅: r·s + 2F·s ≤ W    高さ: s + 2F·s + D·s ≤ H
   * を満たす最大の s。縦位置なら短辺が幅になるので、幅と高さの式が入れ替わる。
   */
  function fittedShortEdge(W, H, photo, settings, lines) {
    var F = Math.min(FRAME_MAX_RATIO, (clamp(settings.outerPct, 0, 15) + clamp(settings.innerPct, 0, 3)) / 100);
    var font = BASE_FONT_RATIO * ((settings.text && settings.text.sizeScale) || 1);
    var D = lines.length
      ? font * (lines.length * LINE_HEIGHT_RATIO + (lines.length - 1) * LINE_GAP_RATIO + BAND_PADDING_RATIO)
      : 0;
    var r = photo.width / photo.height;
    var s = r >= 1
      ? Math.min(W / (r + 2 * F), H / (1 + 2 * F + D))
      : Math.min(W / (1 + 2 * F), H / (1 / r + 2 * F + D));
    return Math.max(1, Math.floor(s));
  }

  /* プリセットの縦横比。比率だけのプリセットは写真の向きに合わせて縦横を入れ替える。 */
  function orientedRatio(preset, photo) {
    if (preset.ratioOnly && (preset.w - preset.h) * (photo.width - photo.height) < 0) {
      return { w: preset.h, h: preset.w };
    }
    return { w: preset.w, h: preset.h };
  }

  /* '#rrggbb' の相対輝度。文字色の自動判定に使う。 */
  function luminance(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
    if (!m) return 1;
    var n = parseInt(m[1], 16);
    var srgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(function (c) {
      var s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2];
  }

  /* 有効な行だけを、描画順（上から）に並べて返す。 */
  function buildLines(settings, text) {
    var t = settings.text || {};
    if (!t.enabled) return [];
    text = text || {};

    function line(value, weight, tone) {
      var s = (value || '').trim();
      return s ? { text: s, weight: weight, tone: tone } : null;
    }

    var caption = t.showCaption ? line(text.caption, 700, 'primary') : null;
    var exif = [
      t.showExifPrimary ? line(text.primary, 700, 'primary') : null,
      t.showExifSecondary ? line(text.secondary, 400, 'secondary') : null,
    ];

    var ordered = t.captionPosition === 'below' ? exif.concat([caption]) : [caption].concat(exif);
    return ordered.filter(Boolean);
  }

  /*
   * 出力サイズ・枠の太さ・写真の位置・文字帯の位置をまとめて決める。
   *
   * 固定プリセットは出力サイズが先に決まり、内側に文字帯を確保して
   * 残りに写真を contain させる。'original' は写真の大きさが先に決まり、
   * 枠と文字帯を外に足した結果が出力サイズになる。
   * どの場合も、枠の太さと文字の大きさは出力の中の写真の短辺（base）に比例する。
   */
  function computeLayout(settings, photo, lines) {
    var preset = global.BF_PRESETS_BY_ID[settings.presetId] || global.BF_PRESETS_BY_ID['ig-4x5'];
    var fixed = preset.w != null;
    var ratio = orientedRatio(preset, photo);
    // 原寸モード: 写真を縮めずにそのまま置き、枠と余白を外側に足す。プリセットは比率だけを使う。
    var fullRes = !!settings.fullRes;

    var W, H, base;
    var photoW = 0;
    var photoH = 0;

    if (fullRes) {
      photoW = photo.width;
      photoH = photo.height;
      base = Math.min(photoW, photoH);
    } else if (fixed) {
      if (preset.ratioOnly) {
        // 長辺を指定の長さに合わせ、比率がきっちり合うよう比率の倍数に切り捨てる
        var unit = Math.max(1, Math.floor(clampLongEdge(settings) / Math.max(ratio.w, ratio.h)));
        W = ratio.w * unit;
        H = ratio.h * unit;
      } else {
        W = preset.w;
        H = preset.h;
      }
      // 枠と文字は、出力の短辺ではなく中に置いた写真の短辺に比例させる。出力の短辺を基準にすると、
      // 比率や原寸モードを切り替えたときに写真に対する文字の大きさが大きく変わってしまうため。
      base = fittedShortEdge(W, H, photo, settings, lines);
    } else {
      // 長辺が settings.longEdge になるよう写真を縮める（拡大はしない）。
      var longEdge = clampLongEdge(settings);
      var scale = Math.min(1, longEdge / Math.max(photo.width, photo.height));
      photoW = Math.max(1, Math.round(photo.width * scale));
      photoH = Math.max(1, Math.round(photo.height * scale));
      base = Math.min(photoW, photoH);
    }

    var outerPx = Math.round((clamp(settings.outerPct, 0, 15) / 100) * base);
    var innerPx = Math.round((clamp(settings.innerPct, 0, 3) / 100) * base);
    var frame = outerPx + innerPx;
    if (frame > base * FRAME_MAX_RATIO) {
      // 比率を保ったまま両方を縮める。
      var k = (base * FRAME_MAX_RATIO) / frame;
      outerPx = Math.round(outerPx * k);
      innerPx = Math.round(innerPx * k);
      frame = outerPx + innerPx;
    }

    var fontPx = Math.max(8, Math.round(base * BASE_FONT_RATIO * ((settings.text && settings.text.sizeScale) || 1)));
    var lineHeight = fontPx * LINE_HEIGHT_RATIO;
    var gap = fontPx * LINE_GAP_RATIO;
    var bandPx = lines.length
      ? Math.round(lines.length * lineHeight + (lines.length - 1) * gap + fontPx * BAND_PADDING_RATIO)
      : 0;

    if (fullRes) {
      var minW = photoW + frame * 2;
      var minH = photoH + frame * 2 + bandPx;
      if (fixed) {
        // 比率を整数比（4:5 など）に直し、両辺が最小寸法に届く最小の倍数にする。
        // こうすると出力の比率が1pxもずれない。
        var g = gcd(ratio.w, ratio.h);
        var k = Math.max(Math.ceil(minW / (ratio.w / g)), Math.ceil(minH / (ratio.h / g)));
        W = (ratio.w / g) * k;
        H = (ratio.h / g) * k;
      } else {
        W = minW;
        H = minH;
      }
    } else if (fixed) {
      // 文字帯が育ちすぎて写真の置き場がなくならないようにする。
      bandPx = Math.min(bandPx, Math.max(0, H - frame * 2 - Math.round(base * 0.15)));
    } else {
      W = photoW + frame * 2;
      H = photoH + frame * 2 + bandPx;
    }

    var areaX = frame;
    var areaY = frame;
    var areaW = W - frame * 2;
    var areaH = H - frame * 2 - bandPx;

    var rect;
    if (fullRes) {
      // 座標を整数にして等倍で置く。小数の位置に描くと補間がかかり、画素がにじむ。
      rect = {
        x: areaX + Math.floor((areaW - photoW) / 2),
        y: areaY + Math.floor((areaH - photoH) / 2),
        w: photoW,
        h: photoH,
      };
    } else if (fixed) {
      var fit = Math.min(areaW / photo.width, areaH / photo.height);
      var w = Math.max(1, Math.round(photo.width * fit));
      var h = Math.max(1, Math.round(photo.height * fit));
      rect = {
        x: Math.round(areaX + (areaW - w) / 2),
        y: Math.round(areaY + (areaH - h) / 2),
        w: w,
        h: h,
      };
    } else {
      rect = { x: areaX, y: areaY, w: photoW, h: photoH };
    }

    return {
      W: W,
      H: H,
      base: base,
      outerPx: outerPx,
      innerPx: innerPx,
      bandPx: bandPx,
      photoRect: rect,
      fontPx: fontPx,
      lineHeight: lineHeight,
      gap: gap,
    };
  }

  function resolveColors(settings) {
    var t = settings.text || {};
    if (t.colorMode === 'custom') {
      return { primary: t.primaryColor, secondary: t.secondaryColor };
    }
    // 余白（外枠）の明るさに合わせる。
    return luminance(settings.outerColor) > 0.5
      ? { primary: '#1a1a1a', secondary: '#6b6b6b' }
      : { primary: '#f5f5f5', secondary: 'rgba(245,245,245,0.65)' };
  }

  function drawText(ctx, layout, settings, lines) {
    if (!lines.length || !layout.bandPx) return;

    var colors = resolveColors(settings);
    var maxWidth = layout.W - layout.outerPx * 2 - layout.fontPx;

    var blockHeight = lines.length * layout.lineHeight + (lines.length - 1) * layout.gap;
    var pad = Math.max(0, (layout.bandPx - blockHeight) / 2);

    // 文字ブロックの上下位置。0 で写真のすぐ下、100 で画像の下端。
    // 下限を外枠の内側で止めると、写真が縦いっぱいに収まる組み合わせ
    // （縦写真×4:5 や「元比率のまま」）では動かせる幅がゼロになり、スライダーが
    // 効かなくなる。外枠の中まで降りられるようにして、常に外枠ぶんは動かせるようにする。
    var lowest = layout.H - pad - blockHeight;
    var highest = layout.photoRect.y + layout.photoRect.h + layout.innerPx + pad;
    var ratio = clamp((settings.text && settings.text.verticalPos) != null ? settings.text.verticalPos : 100, 0, 100) / 100;
    var top = highest < lowest ? highest + (lowest - highest) * ratio : lowest;

    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    var cx = layout.W / 2;

    lines.forEach(function (line, i) {
      var y = top + i * (layout.lineHeight + layout.gap) + layout.lineHeight / 2;
      ctx.font = line.weight + ' ' + layout.fontPx + 'px ' + FONT_STACK;
      ctx.fillStyle = line.tone === 'secondary' ? colors.secondary : colors.primary;
      ctx.fillText(line.text, cx, y, maxWidth);
    });

    ctx.restore();
  }

  /*
   * 写真を rect の大きさで描く。
   *
   * 2倍を超える縮小を drawImage 一発でやると元画素の大半が間引かれ、ジャギーが出る。
   * 半分ずつ段階的に縮めてから最後の1回で合わせると、元画素が平均化されて滑らかになる。
   * 書き出し時は呼び出し側が必要な寸法でデコードしてくるので、ここは素通りする。
   */
  function drawPhoto(ctx, source, rect) {
    var sw = source.width;
    var sh = source.height;

    if (sw <= rect.w * 2 && sh <= rect.h * 2) {
      ctx.drawImage(source, rect.x, rect.y, rect.w, rect.h);
      return;
    }

    // 作業用キャンバス2枚を交互に使う。同じキャンバスを読みながら書くのは避ける。
    var pool = [document.createElement('canvas'), document.createElement('canvas')];
    var src = source;
    var w = sw;
    var h = sh;
    var step = 0;

    while (w > rect.w * 2 && h > rect.h * 2) {
      var nw = Math.max(rect.w, Math.round(w / 2));
      var nh = Math.max(rect.h, Math.round(h / 2));
      var target = pool[step % 2];
      target.width = nw;
      target.height = nh;
      var tctx = target.getContext('2d');
      tctx.imageSmoothingEnabled = true;
      tctx.imageSmoothingQuality = 'high';
      tctx.drawImage(src, 0, 0, w, h, 0, 0, nw, nh);
      src = target;
      w = nw;
      h = nh;
      step++;
    }

    ctx.drawImage(src, 0, 0, w, h, rect.x, rect.y, rect.w, rect.h);
  }

  /*
   * canvas に1枚描く。canvas は出力の実寸にリサイズされる
   * （options.maxEdge を渡したときは、その長辺に収まるよう縮めた大きさ）。
   *
   * 描く順番が肝心。まず全面を外枠色（＝余白の色）で塗り、
   * 内枠は写真矩形を太さぶん外に広げた矩形として塗る。
   * こうすると内枠は常に写真の縁に張り付き、比率差で余った領域は全部外枠色になる。
   * 逆に内枠色で塗ると、細いはずのラインが太い帯に化ける。
   */
  function renderToCanvas(canvas, image, settings, text, options) {
    // image.width / image.height は元写真の実寸（レイアウト計算の基準）。
    // image.source は実際に描くもので、プレビューは縮小した作業コピー、
    // 書き出しは必要な寸法でデコードし直したものが渡る。
    var lines = buildLines(settings, text);
    var layout = computeLayout(settings, image, lines);

    // プレビューでは maxEdge に収まるよう縮めて描く。原寸モードの出力は数千px四方になり、
    // スライダーを動かすたびに等倍で描き直すと重すぎるため。
    var maxEdge = options && options.maxEdge;
    var scale = maxEdge ? Math.min(1, maxEdge / Math.max(layout.W, layout.H)) : 1;

    canvas.width = Math.max(1, Math.round(layout.W * scale));
    canvas.height = Math.max(1, Math.round(layout.H * scale));

    var ctx = canvas.getContext('2d');
    // 端末の上限を超える大きさだと context が取れないことがある
    if (!ctx) throw new Error('canvas-too-large');
    if (scale < 1) ctx.scale(scale, scale);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // 1. 余白
    ctx.fillStyle = settings.outerColor;
    ctx.fillRect(0, 0, layout.W, layout.H);

    var r = layout.photoRect;

    // 2. 内枠（写真の外側に張り出す分だけ）
    if (layout.innerPx > 0) {
      ctx.fillStyle = settings.innerColor;
      ctx.fillRect(
        r.x - layout.innerPx,
        r.y - layout.innerPx,
        r.w + layout.innerPx * 2,
        r.h + layout.innerPx * 2
      );
    }

    // 3. 写真
    drawPhoto(ctx, image.source, r);

    // 4. 文字
    drawText(ctx, layout, settings, lines);

    return layout;
  }

  global.BF_RENDER = {
    renderToCanvas: renderToCanvas,
    computeLayout: computeLayout,
    drawPhoto: drawPhoto,
    buildLines: buildLines,
    luminance: luminance,
    FONT_STACK: FONT_STACK,
  };
})(window);
