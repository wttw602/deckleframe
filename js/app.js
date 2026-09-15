/* UI の配線・状態管理・書き出し。 */
(function () {
  'use strict';

  var STORAGE_KEY = 'deckleframe.settings.v1';

  // 30 メガピクセル級の写真をフル解像度のまま抱えると1枚 100MB を超え、
  // 十数枚でメモリを使い切る。プレビューに要るのは出力サイズ（最大 1920px）ぶんだけなので、
  // 読み込み直後に作業コピーへ縮めてフル解像度は捨てる。書き出すときだけ元ファイルから読み直す。
  var WORK_MAX_EDGE = 2048;
  var THUMB_MAX_EDGE = 200;

  // プレビューはこの長辺までに縮めて描く。原寸モードでは出力が数千px四方になるため。
  var PREVIEW_MAX_EDGE = 2048;

  // 1つの ZIP をこの大きさまでに抑え、超えるぶんは別の ZIP に分ける。
  // ZIP64 を使わない形式は 4GB を超えられず、ブラウザも巨大な1ファイルの保存でつまずきやすい。
  var ZIP_PART_BYTES = 2 * 1024 * 1024 * 1024;

  var $ = function (id) {
    return document.getElementById(id);
  };

  // ---------------------------------------------------------------- 状態

  /*
   * settings: 全写真に効く基準設定（枠と文字スタイル）。
   * item.override: null でなければその写真だけ settings の代わりに使う。
   * item.text: キャプションと EXIF 文字列。これは常に写真ごとに持つ。
   */
  var settings = loadSettings();
  // 保存済みの設定でモードと出力サイズが食い違っていても、ここで揃えておく
  setFullRes(settings, !!settings.fullRes);
  var items = [];
  var selectedId = null;
  var nextId = 1;
  var renderQueued = false;

  /*
   * 書き出しの結果を保持する。ダウンロードはここから取るだけなので待たされない。
   * 設定や写真を変えたら古くなるので捨てる（results = null）。
   */
  var results = null;
  var rendering = false;
  var cancelRequested = false;

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function loadSettings() {
    var base = clone(window.BF_DEFAULT_SETTINGS);
    try {
      var saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved && typeof saved === 'object') {
        Object.keys(base).forEach(function (k) {
          if (k === 'text') return;
          if (saved[k] !== undefined) base[k] = saved[k];
        });
        if (saved.text) {
          Object.keys(base.text).forEach(function (k) {
            if (saved.text[k] !== undefined) base.text[k] = saved.text[k];
          });
        }
      }
    } catch (err) {
      /* localStorage が使えなくても動かす */
    }
    return base;
  }

  function persist() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (err) {
      /* 保存できなくても支障はない */
    }
  }

  function selected() {
    return items.find(function (it) {
      return it.id === selectedId;
    }) || null;
  }

  /* いま編集対象になっている設定オブジェクト（上書き中ならそちら）。 */
  function active() {
    var item = selected();
    return item && item.override ? item.override : settings;
  }

  function effective(item) {
    return item.override || settings;
  }

  // ---------------------------------------------------------------- 描画

  // 連続した設定変更を1回の描画にまとめる。rAF ではなく setTimeout を使うのは、
  // タブが背面だと rAF が止まり、描き直しも書き出しも進まなくなるため。
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    setTimeout(function () {
      renderQueued = false;
      renderPreview();
    }, 0);
  }

  function renderPreview() {
    var item = selected();
    $('previewEmpty').hidden = !!item;
    $('previewWrap').hidden = !item;
    if (!item) {
      $('outputSize').textContent = '';
      return;
    }
    var layout = window.BF_RENDER.renderToCanvas($('preview'), item, effective(item), item.text, {
      maxEdge: PREVIEW_MAX_EDGE,
    });
    $('outputSize').textContent = layout.W + ' × ' + layout.H + ' px' + (effective(item).fullRes ? '（原寸）' : '');
  }

  /* 設定を変えたときの共通後処理。 */
  function changed() {
    if (!selected() || !selected().override) persist();
    invalidate();
    scheduleRender();
  }

  /* 書き出し済みの結果を無効にする。 */
  function invalidate() {
    if (!results) return;
    results = null;
    syncActions();
    setStatus('設定が変わりました。もう一度書き出してください', true);
  }

  // ---------------------------------------------------------------- 読み込み

  function textFromExif(exif) {
    return {
      caption: '',
      primary: window.BF_EXIF.formatPrimary(exif),
      secondary: window.BF_EXIF.formatSecondary(exif),
    };
  }

  /*
   * ファイルをビットマップにする。maxEdge を渡すと、その長辺に収まるよう
   * デコード時に縮小する（フル解像度をメモリに広げずに済む）。
   * resizeWidth 非対応のブラウザはフルサイズを返すが、描画側が段階縮小するので結果は同じ。
   */
  async function decode(file, maxEdge, natural) {
    var options = { imageOrientation: 'from-image' };
    if (maxEdge && natural) {
      var scale = Math.min(1, maxEdge / Math.max(natural.width, natural.height));
      if (scale < 1) {
        options.resizeWidth = Math.max(1, Math.round(natural.width * scale));
        options.resizeHeight = Math.max(1, Math.round(natural.height * scale));
        options.resizeQuality = 'high';
      }
    }
    try {
      return await createImageBitmap(file, options);
    } catch (err) {
      // 古い Safari など、オプション付きが通らない環境向け
      return await createImageBitmap(file);
    }
  }

  /* すでにビットマップになっているものを、デコードし直さずに縮める。 */
  async function shrink(bitmap, maxEdge) {
    var scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    if (scale >= 1) return bitmap;
    try {
      return await createImageBitmap(bitmap, {
        resizeWidth: Math.max(1, Math.round(bitmap.width * scale)),
        resizeHeight: Math.max(1, Math.round(bitmap.height * scale)),
        resizeQuality: 'high',
      });
    } catch (err) {
      return bitmap;
    }
  }

  async function addFiles(fileList) {
    var files = Array.prototype.slice.call(fileList).filter(function (f) {
      return /^image\//.test(f.type);
    });
    if (!files.length) return;

    for (var i = 0; i < files.length; i++) {
      var file = files[i];
      setStatus('読み込み中… ' + (i + 1) + '/' + files.length);
      // 1枚ずつ画面を更新させる（大きい写真だとデコードに時間がかかる）
      await new Promise(function (r) {
        setTimeout(r, 0);
      });

      try {
        var buffer = await file.arrayBuffer();
        var exif = window.BF_EXIF.read(buffer);

        // JPEG ならヘッダから実寸が判るので最初から縮小してデコードできる。
        // 判らない形式（PNG など）だけ一度フルで読んで実寸を取る。
        var natural = window.BF_EXIF.readSize(buffer, exif);
        var work;
        if (natural) {
          work = await decode(file, WORK_MAX_EDGE, natural);
        } else {
          var full = await decode(file);
          natural = { width: full.width, height: full.height };
          work = await shrink(full, WORK_MAX_EDGE);
          if (full !== work && full.close) full.close();
        }

        items.push({
          id: nextId++,
          name: file.name,
          file: file,
          // 書き出した JPEG に戻すために、元の EXIF セグメントを取っておく
          exifSegment: window.BF_JPEG.extractExif(buffer),
          width: natural.width,
          height: natural.height,
          source: work,
          thumb: await shrink(work, THUMB_MAX_EDGE),
          exif: exif,
          text: textFromExif(exif),
          override: null,
        });
      } catch (err) {
        setStatus(file.name + ' を読み込めませんでした');
      }
    }

    if (selectedId === null && items.length) selectedId = items[0].id;
    results = null;
    setStatus('');
    renderFileList();
    syncControls();
    scheduleRender();
  }

  function release(item) {
    if (item.source && item.source.close) item.source.close();
    if (item.thumb && item.thumb !== item.source && item.thumb.close) item.thumb.close();
  }

  function removeItem(id) {
    var index = items.findIndex(function (it) {
      return it.id === id;
    });
    if (index < 0) return;
    release(items[index]);
    if (results) results.delete(id);
    items.splice(index, 1);
    if (selectedId === id) selectedId = items.length ? items[Math.min(index, items.length - 1)].id : null;
    renderFileList();
    syncControls();
    scheduleRender();
  }

  // ---------------------------------------------------------------- 左ペイン

  function renderFileList() {
    var list = $('thumbs');
    list.textContent = '';

    items.forEach(function (item) {
      var li = document.createElement('li');
      li.className = 'thumb' + (item.id === selectedId ? ' is-selected' : '');
      li.title = item.name;

      // 元ファイルを <img> で出すと 8MB の JPEG を毎回フルでデコードすることになる。
      // 読み込み時に作った小さなビットマップを描いて使う。
      var thumb = document.createElement('canvas');
      thumb.width = item.thumb.width;
      thumb.height = item.thumb.height;
      thumb.getContext('2d').drawImage(item.thumb, 0, 0);
      li.appendChild(thumb);

      if (item.override) {
        var badge = document.createElement('span');
        badge.className = 'thumb-badge';
        badge.textContent = 'この写真のみ';
        li.appendChild(badge);
      }

      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'thumb-remove';
      remove.textContent = '×';
      remove.title = 'この写真を外す';
      remove.addEventListener('click', function (e) {
        e.stopPropagation();
        removeItem(item.id);
      });
      li.appendChild(remove);

      li.addEventListener('click', function () {
        selectedId = item.id;
        renderFileList();
        syncControls();
        scheduleRender();
      });

      list.appendChild(li);
    });

    $('fileCount').textContent = items.length + ' 枚';
    $('clearAll').hidden = !items.length;
    syncActions();
  }

  // ---------------------------------------------------------------- 右ペイン

  /*
   * 原寸モードを切り替える。原寸モードで選べるのは比率だけのプリセット（ratioOnly）だけなので、
   * それ以外を選んでいたら、前回原寸モードで使っていた比率に切り替える。
   */
  function setFullRes(s, on) {
    var byId = window.BF_PRESETS_BY_ID;
    var current = byId[s.presetId];
    if (on && !(current && current.ratioOnly)) {
      var last = byId[s.fullResPresetId];
      s.presetId = last && last.ratioOnly ? s.fullResPresetId : 'ratio-3x2';
    }
    // 原寸モードを抜けるときは、そこで使っていた比率を次回のために控える
    if (!on && s.fullRes && current && current.ratioOnly) s.fullResPresetId = s.presetId;
    s.fullRes = on;
  }

  // 比率だけのプリセットは、写真の向きに合わせて縦横が入れ替わることを添える。
  function presetMeta(preset, fullRes) {
    if (preset.ratioOnly) {
      var turn = preset.w === preset.h ? '' : '（縦位置の写真は ' + preset.h + ':' + preset.w + '）';
      return preset.ratio + turn + (fullRes ? '' : ' · 長辺指定');
    }
    if (!preset.w) return preset.ratio;
    return preset.ratio + ' · ' + preset.w + '×' + preset.h;
  }

  function buildPresetList() {
    var wrap = $('presetList');
    var lastGroup = null;
    window.BF_PRESETS.forEach(function (preset) {
      // グループ名は行ごとに繰り返さず、変わり目に小見出しとして1回だけ出す。
      if (preset.group !== lastGroup) {
        var heading = document.createElement('div');
        heading.className = 'preset-group';
        heading.textContent = preset.group;
        wrap.appendChild(heading);
        lastGroup = preset.group;
      }

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'preset';
      btn.dataset.id = preset.id;

      var label = document.createElement('span');
      label.className = 'preset-label';
      label.textContent = preset.label;

      var meta = document.createElement('span');
      meta.className = 'preset-meta';
      meta.textContent = presetMeta(preset, false);

      btn.appendChild(label);
      btn.appendChild(meta);
      btn.addEventListener('click', function () {
        active().presetId = preset.id;
        syncControls();
        changed();
      });
      wrap.appendChild(btn);
    });
  }

  /* 設定オブジェクトの値を DOM に流し込む。 */
  function syncControls() {
    var s = active();
    var t = s.text;
    var item = selected();

    Array.prototype.forEach.call($('presetList').querySelectorAll('.preset'), function (btn) {
      var isActive = btn.dataset.id === s.presetId;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
      var preset = window.BF_PRESETS_BY_ID[btn.dataset.id];
      // 原寸モードで選べるのは比率だけのプリセットだけ（SNS 向けのピクセル数は意味がなくなるため）
      btn.disabled = !!s.fullRes && !preset.ratioOnly;
      btn.querySelector('.preset-meta').textContent = presetMeta(preset, s.fullRes);
    });
    var current = window.BF_PRESETS_BY_ID[s.presetId];
    // 長辺の指定は「元比率のまま」と比率だけのプリセットで使う。原寸モードでは写真の大きさで決まる
    $('longEdgeRow').hidden = !!s.fullRes || !(s.presetId === 'original' || (current && current.ratioOnly));
    $('longEdge').value = s.longEdge;

    $('outerColor').value = s.outerColor;
    $('outerPct').value = s.outerPct;
    $('outerPctVal').value = s.outerPct + '%';
    $('innerColor').value = s.innerColor;
    $('innerPct').value = s.innerPct;
    $('innerPctVal').value = s.innerPct + '%';
    syncSwatches();

    $('format').value = s.format;
    $('quality').value = s.quality;
    $('qualityVal').value = Math.round(s.quality * 100) + '%';
    $('qualityRow').hidden = s.format !== 'jpeg';
    $('fullRes').checked = !!settings.fullRes;

    $('textEnabled').checked = t.enabled;
    $('showCaption').checked = t.showCaption;
    $('captionPosition').value = t.captionPosition;
    $('showExifPrimary').checked = t.showExifPrimary;
    $('showExifSecondary').checked = t.showExifSecondary;
    $('sizeScale').value = t.sizeScale;
    $('sizeScaleVal').value = Math.round(t.sizeScale * 100) + '%';
    $('verticalPos').value = t.verticalPos;
    $('verticalPosVal').value = Math.round(t.verticalPos) + '%';
    $('colorMode').value = t.colorMode;
    $('customColorRow').hidden = t.colorMode !== 'custom';
    $('primaryColor').value = t.primaryColor;
    $('secondaryColor').value = t.secondaryColor;

    $('caption').value = item ? item.text.caption : '';
    $('exifPrimary').value = item ? item.text.primary : '';
    $('exifSecondary').value = item ? item.text.secondary : '';
    $('textFields').disabled = !item;
    $('overrideToggle').disabled = !item;
    $('overrideToggle').checked = !!(item && item.override);
  }

  function syncSwatches() {
    Array.prototype.forEach.call(document.querySelectorAll('.swatches'), function (group) {
      var current = active()[group.dataset.target];
      Array.prototype.forEach.call(group.children, function (sw) {
        sw.classList.toggle('is-active', sw.dataset.color.toLowerCase() === String(current).toLowerCase());
      });
    });
  }

  /* 数値・文字列コントロールと設定を結びつける小さなヘルパ。 */
  function bind(id, event, apply) {
    $(id).addEventListener(event, function () {
      apply(active(), $(id));
      syncControls();
      changed();
    });
  }

  function wireControls() {
    // 'change' にしているのは、入力途中の「3」を 320 に丸めてしまわないため。
    bind('longEdge', 'change', function (s, el) {
      s.longEdge = Math.max(320, Math.min(8192, Number(el.value) || 2048));
    });
    bind('outerColor', 'input', function (s, el) {
      s.outerColor = el.value;
    });
    bind('outerPct', 'input', function (s, el) {
      s.outerPct = Number(el.value);
    });
    bind('innerColor', 'input', function (s, el) {
      s.innerColor = el.value;
    });
    bind('innerPct', 'input', function (s, el) {
      s.innerPct = Number(el.value);
    });
    bind('format', 'change', function (s, el) {
      s.format = el.value;
    });
    bind('quality', 'input', function (s, el) {
      s.quality = Number(el.value);
    });
    // 原寸モードは書き出し全体のモードなので、写真ごとの上書き設定にも同じ値を揃える。
    $('fullRes').addEventListener('change', function () {
      var on = $('fullRes').checked;
      setFullRes(settings, on);
      items.forEach(function (item) {
        if (item.override) setFullRes(item.override, on);
      });
      persist();
      syncControls();
      invalidate();
      scheduleRender();
    });

    bind('textEnabled', 'change', function (s, el) {
      s.text.enabled = el.checked;
    });
    bind('showCaption', 'change', function (s, el) {
      s.text.showCaption = el.checked;
    });
    bind('captionPosition', 'change', function (s, el) {
      s.text.captionPosition = el.value;
    });
    bind('showExifPrimary', 'change', function (s, el) {
      s.text.showExifPrimary = el.checked;
    });
    bind('showExifSecondary', 'change', function (s, el) {
      s.text.showExifSecondary = el.checked;
    });
    bind('sizeScale', 'input', function (s, el) {
      s.text.sizeScale = Number(el.value);
    });
    bind('verticalPos', 'input', function (s, el) {
      s.text.verticalPos = Number(el.value);
    });
    bind('colorMode', 'change', function (s, el) {
      s.text.colorMode = el.value;
    });
    bind('primaryColor', 'input', function (s, el) {
      s.text.primaryColor = el.value;
    });
    bind('secondaryColor', 'input', function (s, el) {
      s.text.secondaryColor = el.value;
    });

    // スライダーを初期値に戻す。↺ ボタンかダブルクリックで。
    // 値を入れて input を発火させれば、上の bind がそのまま設定に反映する。
    var defaults = window.BF_DEFAULT_SETTINGS;
    var resetTargets = {
      outerPct: defaults.outerPct,
      innerPct: defaults.innerPct,
      quality: defaults.quality,
      sizeScale: defaults.text.sizeScale,
      verticalPos: defaults.text.verticalPos,
    };
    function resetSlider(id) {
      $(id).value = resetTargets[id];
      $(id).dispatchEvent(new Event('input'));
    }
    Object.keys(resetTargets).forEach(function (id) {
      $(id).addEventListener('dblclick', function () {
        resetSlider(id);
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.reset-btn'), function (btn) {
      btn.addEventListener('click', function (e) {
        // label の中にあるので、クリックがスライダーへ伝わらないようにする
        e.preventDefault();
        resetSlider(btn.dataset.reset);
      });
    });

    // 写真ごとの文字。ここは settings ではなく item に書く。
    [
      ['caption', 'caption'],
      ['exifPrimary', 'primary'],
      ['exifSecondary', 'secondary'],
    ].forEach(function (pair) {
      $(pair[0]).addEventListener('input', function () {
        var item = selected();
        if (!item) return;
        item.text[pair[1]] = $(pair[0]).value;
        invalidate();
        scheduleRender();
      });
    });

    $('resetExif').addEventListener('click', function () {
      var item = selected();
      if (!item) return;
      var caption = item.text.caption;
      item.text = textFromExif(item.exif);
      item.text.caption = caption;
      syncControls();
      invalidate();
      scheduleRender();
    });

    Array.prototype.forEach.call(document.querySelectorAll('.swatches'), function (group) {
      group.addEventListener('click', function (e) {
        var sw = e.target.closest('.swatch');
        if (!sw) return;
        active()[group.dataset.target] = sw.dataset.color;
        syncControls();
        changed();
      });
    });

    $('swapColors').addEventListener('click', function () {
      var s = active();
      var outer = s.outerColor;
      s.outerColor = s.innerColor;
      s.innerColor = outer;
      syncControls();
      changed();
    });

    $('overrideToggle').addEventListener('change', function () {
      var item = selected();
      if (!item) return;
      // ON にした瞬間の見た目を保つため、いまの実効設定をそのまま複製する。
      item.override = $('overrideToggle').checked ? clone(effective(item)) : null;
      renderFileList();
      syncControls();
      invalidate();
      scheduleRender();
    });

    $('tabFrame').addEventListener('click', function () {
      showTab('Frame');
    });
    $('tabText').addEventListener('click', function () {
      showTab('Text');
    });
  }

  function showTab(name) {
    ['Frame', 'Text'].forEach(function (n) {
      var isActive = n === name;
      $('tab' + n).classList.toggle('is-active', isActive);
      $('tab' + n).setAttribute('aria-selected', String(isActive));
      $('panel' + n).hidden = !isActive;
    });
  }

  // ---------------------------------------------------------------- 書き出し

  function setStatus(message, stale) {
    $('status').textContent = message;
    $('status').classList.toggle('is-stale', !!stale);
  }

  function showProgress(done, total, label) {
    $('progress').hidden = false;
    $('status').hidden = true;
    $('progressFill').style.width = total ? (done / total) * 100 + '%' : '0';
    $('progressLabel').textContent = done + '/' + total + (label ? '  ' + label : '');
  }

  function hideProgress() {
    $('progress').hidden = true;
    $('status').hidden = false;
  }

  /* ボタンの有効・無効はここに集約する。 */
  function syncActions() {
    var ready = !!results && !rendering;
    $('renderAll').disabled = !items.length || rendering;
    $('saveFolder').disabled = !items.length || rendering;
    $('saveOne').disabled = !ready || !selected() || !results.has(selectedId);
    $('saveZip').disabled = !ready || !results.size;
    $('renderAll').textContent = results ? '書き出し直す' : '書き出す';
  }

  function canvasToBlob(canvas, s) {
    return new Promise(function (resolve) {
      canvas.toBlob(resolve, s.format === 'png' ? 'image/png' : 'image/jpeg', s.quality);
    });
  }

  function outputName(item, s) {
    var base = item.name.replace(/\.[^.]+$/, '') || 'photo';
    return base + '_' + s.presetId + '.' + (s.format === 'png' ? 'png' : 'jpg');
  }

  function download(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // 大きなファイルは保存が始まるまで少しかかることがあるので、長めに待ってから手放す
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 60000);
  }

  /*
   * 書き出しはプレビュー用の作業コピーではなく元ファイルから読み直す。
   * しかもレイアウトで決まった寸法ちょうどでデコードするので、
   * 元画素から1回だけリサンプルされ、これが一番劣化が少ない。
   */
  async function renderItem(canvas, item) {
    var s = effective(item);
    var lines = window.BF_RENDER.buildLines(s, item.text);
    var layout = window.BF_RENDER.computeLayout(s, item, lines);
    var rect = layout.photoRect;

    // 作業コピー（長辺 2048）から縮めると縮小が2回かかって甘くなる。
    // 書き出しでは元ファイルから必要な寸法ちょうどでデコードして1回で済ませる。
    var temporary = null;
    try {
      temporary = await decode(item.file, Math.max(rect.w, rect.h), item);
    } catch (err) {
      // 原寸モードで縮小済みの作業コピーを引き伸ばしても意味がないので、失敗として扱う
      if (s.fullRes) throw new Error('canvas-too-large');
      /* それ以外は作業コピーで妥協する */
    }
    var source = temporary || item.source;

    try {
      window.BF_RENDER.renderToCanvas(canvas, { width: item.width, height: item.height, source: source }, s, item.text);
      var blob = await canvasToBlob(canvas, s);
      // 端末の上限を超える大きさの canvas は、エラーにならず空の結果を返すことがある
      if (!blob) throw new Error('canvas-too-large');
      // 元ファイルの撮影情報を書き戻す（canvas を通すと消えてしまうため）
      blob = await window.BF_JPEG.attachExif(blob, item.exifSegment, {
        width: canvas.width,
        height: canvas.height,
      });
      return { blob: blob, name: outputName(item, s) };
    } finally {
      if (temporary && temporary.close) temporary.close();
    }
  }

  /*
   * 全部まとめて書き出す。時間がかかるので進行状況を出し、途中で止められるようにする。
   * folder を渡すと、1枚できるたびにそのフォルダへ保存して手元には残さない
   * （原寸モードでもメモリに溜まらない）。渡さなければ結果を保持し、あとからダウンロードする。
   */
  async function renderAll(folder) {
    if (rendering || !items.length) return;
    rendering = true;
    cancelRequested = false;
    results = null;
    syncActions();

    var made = new Map();
    var used = {};
    var saved = 0;
    var failed = 0;
    var tooLarge = false;

    showProgress(0, items.length, '');
    for (var i = 0; i < items.length; i++) {
      if (cancelRequested) break;
      showProgress(i, items.length, items[i].name);

      // 進行バーを描き直させるために1フレーム譲る
      await new Promise(function (r) {
        setTimeout(r, 0);
      });

      // 1枚ごとに新しい canvas を使う。端末の上限を超える大きさで失敗した canvas を使い回すと、
      // 次の写真が中身のないまま書き出されてしまうため。
      var canvas = document.createElement('canvas');
      try {
        var result = await renderItem(canvas, items[i]);
        var name = uniqueName(result.name, used);
        if (folder) {
          await saveToFolder(folder, result.blob, name);
          saved++;
        } else {
          // ZIP 用の CRC はここで1枚ずつ計算しておく。
          // まとめて保存するときに、全部の写真を一度にメモリへ読み込まずに済む。
          var bytes = new Uint8Array(await result.blob.arrayBuffer());
          made.set(items[i].id, { blob: result.blob, name: name, crc: window.BF_ZIP.crc32(bytes) });
        }
      } catch (err) {
        failed++;
        if (err && err.message === 'canvas-too-large') tooLarge = true;
      } finally {
        // 原寸の出力は1枚で数百MBの canvas になるので、使い終わったらすぐ手放す
        canvas.width = 0;
        canvas.height = 0;
      }

      showProgress(i + 1, items.length, items[i].name);
    }

    hideProgress();
    rendering = false;

    var failure = failed
      ? '（' + failed + '枚は失敗しました' + (tooLarge ? '。この端末で扱える大きさを超えています' : '') + '）'
      : '';

    if (folder) {
      setStatus((cancelRequested ? '中止しました。' : '') + saved + '枚をフォルダに保存しました' + failure);
    } else if (cancelRequested) {
      results = null;
      setStatus('中止しました（' + made.size + '枚まで書き出しましたが破棄しました）');
    } else {
      results = made;
      var total = 0;
      made.forEach(function (r) {
        total += r.blob.size;
      });
      setStatus(made.size + '枚を書き出しました（合計 ' + (Math.round((total / 1048576) * 10) / 10) + 'MB）' + failure);
    }
    syncActions();
  }

  /* 同じ名前が出たら連番を足す。 */
  function uniqueName(name, used) {
    var count = used[name] || 0;
    used[name] = count + 1;
    if (!count) return name;
    var dot = name.lastIndexOf('.');
    return name.slice(0, dot) + '-' + count + name.slice(dot);
  }

  async function fileExists(folder, name) {
    try {
      await folder.getFileHandle(name);
      return true;
    } catch (err) {
      return false;
    }
  }

  /* フォルダに保存する。同じ名前のファイルがすでにあれば上書きせず、連番を足す。 */
  async function saveToFolder(folder, blob, name) {
    var dot = name.lastIndexOf('.');
    var candidate = name;
    for (var n = 1; await fileExists(folder, candidate); n++) {
      candidate = name.slice(0, dot) + '-' + n + name.slice(dot);
    }
    var handle = await folder.getFileHandle(candidate, { create: true });
    var writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
  }

  /* 保存先のフォルダを選ばせてから、1枚ずつ書き出してはそこへ保存する。 */
  async function exportToFolder() {
    if (rendering || !items.length) return;
    var folder;
    try {
      // クリック直後でないと拒否されるので、ほかの処理より先に開く
      folder = await window.showDirectoryPicker({ id: 'deckle-export', mode: 'readwrite' });
    } catch (err) {
      return; // 選ぶのをやめた
    }
    renderAll(folder);
  }

  function saveOne() {
    var result = results && results.get(selectedId);
    if (!result) return;
    download(result.blob, result.name);
    setStatus('保存しました: ' + result.name);
  }

  function saveZip() {
    if (!results || !results.size) return;

    var parts = [[]];
    var partBytes = 0;
    results.forEach(function (r) {
      if (partBytes && partBytes + r.blob.size > ZIP_PART_BYTES) {
        parts.push([]);
        partBytes = 0;
      }
      parts[parts.length - 1].push({ name: r.name, blob: r.blob, crc: r.crc });
      partBytes += r.blob.size;
    });

    // ファイル名の日時はローカル時刻で（toISOString は UTC になってしまう）。
    var now = new Date();
    var pad = function (n) {
      return String(n).padStart(2, '0');
    };
    var stamp =
      now.getFullYear() +
      pad(now.getMonth() + 1) +
      pad(now.getDate()) +
      '-' +
      pad(now.getHours()) +
      pad(now.getMinutes());

    parts.forEach(function (entries, i) {
      var suffix = parts.length > 1 ? '-' + (i + 1) : '';
      download(window.BF_ZIP.build(entries), 'deckleframe-' + stamp + suffix + '.zip');
    });
    setStatus(results.size + ' 枚をZIPに保存しました' + (parts.length > 1 ? '（' + parts.length + '個に分割）' : ''));
  }

  // ---------------------------------------------------------------- 起動

  function wireFileInput() {
    var zone = $('dropzone');
    var input = $('fileInput');

    zone.addEventListener('click', function () {
      input.click();
    });
    input.addEventListener('change', function () {
      addFiles(input.files);
      input.value = '';
    });

    ['dragenter', 'dragover'].forEach(function (type) {
      zone.addEventListener(type, function (e) {
        e.preventDefault();
        zone.classList.add('is-over');
      });
    });
    ['dragleave', 'drop'].forEach(function (type) {
      zone.addEventListener(type, function () {
        zone.classList.remove('is-over');
      });
    });
    zone.addEventListener('drop', function (e) {
      e.preventDefault();
      addFiles(e.dataTransfer.files);
    });

    // ウィンドウのどこに落としても拾えるようにする。
    window.addEventListener('dragover', function (e) {
      e.preventDefault();
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault();
      if (!zone.contains(e.target)) addFiles(e.dataTransfer.files);
    });

    $('clearAll').addEventListener('click', function () {
      items.forEach(release);
      items = [];
      selectedId = null;
      results = null;
      setStatus('');
      renderFileList();
      syncControls();
      scheduleRender();
    });

    // click のイベントオブジェクトが folder 引数に入らないよう、包んで呼ぶ
    $('renderAll').addEventListener('click', function () {
      renderAll();
    });
    // フォルダ保存は File System Access API がある環境（Chrome / Edge など）だけ
    $('saveFolder').hidden = typeof window.showDirectoryPicker !== 'function';
    $('saveFolder').addEventListener('click', exportToFolder);
    $('cancelRender').addEventListener('click', function () {
      cancelRequested = true;
    });
    $('saveOne').addEventListener('click', saveOne);
    $('saveZip').addEventListener('click', saveZip);
  }

  buildPresetList();
  wireControls();
  wireFileInput();
  renderFileList();
  syncControls();

  // フォントが来る前に描くとフォールバックの字形で焼き付くので、読み込みを待って描き直す。
  if (document.fonts && document.fonts.ready) {
    document.fonts.load('700 20px Inter').then(function () {
      return document.fonts.ready;
    }).then(scheduleRender);
  }
})();
