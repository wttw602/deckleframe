/* UI の配線・状態管理・書き出し。 */
(function () {
  'use strict';

  var STORAGE_KEY = 'deckleframe.settings.v1';

  // 一眼で撮った写真は 30 メガピクセル級になる。全部をフル解像度のビットマップで
  // 抱えると1枚あたり 100MB 超になり、十数枚でメモリを使い切って重くなる。
  // プレビューに要るのは出力サイズ（最大 1920px）ぶんだけなので、読み込んだ直後に
  // 作業コピーへ縮めてフル解像度は破棄する。書き出すときだけ元ファイルから読み直す。
  var WORK_MAX_EDGE = 2048;
  var THUMB_MAX_EDGE = 200;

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
  var items = [];
  var selectedId = null;
  var nextId = 1;
  var renderQueued = false;

  /*
   * 書き出しの結果を持っておく。ダウンロードはここからするだけなので待たされない。
   * 設定や写真を変えたら中身は古くなるので捨てる（results = null）。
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
      /* localStorage が使えない環境でも動かす */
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

  // 連続した設定変更を1回の描画にまとめる。requestAnimationFrame ではなく
  // setTimeout を使うのは、タブが背面にあると rAF が止まって描き直しも
  // 書き出しも進まなくなるため。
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
    var layout = window.BF_RENDER.renderToCanvas($('preview'), item, effective(item), item.text);
    $('outputSize').textContent = layout.W + ' × ' + layout.H + ' px';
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
    setStatus('設定が変わった。書き出し直してください', true);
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
   * デコードの段階で縮小する（フル解像度をメモリに広げずに済む）。
   * resizeWidth 未対応のブラウザではフルサイズが返ってくるが、描画側が
   * 段階縮小するので結果は変わらない。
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

        // JPEG ならヘッダから実寸が判るので、はじめから縮小してデコードできる。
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
        setStatus(file.name + ' は読み込めなかった');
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

      // 元ファイルを <img> で出すと 8MB の JPEG を毎回フルでデコードすることになるので、
      // 読み込み時に作った小さなビットマップを描いて使う。
      var thumb = document.createElement('canvas');
      thumb.width = item.thumb.width;
      thumb.height = item.thumb.height;
      thumb.getContext('2d').drawImage(item.thumb, 0, 0);
      li.appendChild(thumb);

      if (item.override) {
        var badge = document.createElement('span');
        badge.className = 'thumb-badge';
        badge.textContent = '個別';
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

      var ratio = document.createElement('span');
      ratio.className = 'preset-ratio';
      ratio.textContent = preset.w ? preset.ratio : '—';

      var label = document.createElement('span');
      label.className = 'preset-label';
      label.textContent = preset.label;

      var meta = document.createElement('span');
      meta.className = 'preset-meta';
      meta.textContent = preset.w ? preset.w + '×' + preset.h : preset.ratio;

      btn.appendChild(ratio);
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

    Array.prototype.forEach.call($('presetList').children, function (btn) {
      btn.classList.toggle('is-active', btn.dataset.id === s.presetId);
    });
    $('longEdgeRow').hidden = s.presetId !== 'original';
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

    // スライダーを初期値に戻す。↺ ボタンか、スライダーのダブルクリックで。
    // 値を入れて input を発火させれば、上の bind がそのまま設定に反映してくれる。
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
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  /*
   * 書き出しは、プレビュー用の作業コピーではなく元ファイルから読み直す。
   * しかもレイアウトで決まった写真の寸法ちょうどでデコードするので、
   * 元画素から1回だけリサンプルされることになり、これが一番劣化が少ない。
   */
  async function renderItem(canvas, item) {
    var s = effective(item);
    var lines = window.BF_RENDER.buildLines(s, item.text);
    var layout = window.BF_RENDER.computeLayout(s, item, lines);
    var rect = layout.photoRect;

    // 作業コピー（長辺 2048）から縮めると縮小が2回かかって少し眠くなる。
    // 書き出しでは元ファイルから必要な寸法ちょうどでデコードして1回で済ませる。
    var temporary = null;
    try {
      temporary = await decode(item.file, Math.max(rect.w, rect.h), item);
    } catch (err) {
      /* 読み直せなければ作業コピーで妥協する */
    }
    var source = temporary || item.source;

    try {
      window.BF_RENDER.renderToCanvas(canvas, { width: item.width, height: item.height, source: source }, s, item.text);
      var blob = await canvasToBlob(canvas, s);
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
   * ここで作った結果はダウンロードするまで持っておく。
   */
  async function renderAll() {
    if (rendering || !items.length) return;
    rendering = true;
    cancelRequested = false;
    results = null;
    syncActions();

    var canvas = document.createElement('canvas');
    var made = new Map();
    var used = {};

    showProgress(0, items.length, '');
    for (var i = 0; i < items.length; i++) {
      if (cancelRequested) break;
      showProgress(i, items.length, items[i].name);

      // 進行バーを描き直させるために1フレーム譲る
      await new Promise(function (r) {
        setTimeout(r, 0);
      });

      try {
        var result = await renderItem(canvas, items[i]);
        // 同じ名前が出たら連番を足す
        var name = result.name;
        if (used[name]) {
          var dot = name.lastIndexOf('.');
          name = name.slice(0, dot) + '-' + used[result.name] + name.slice(dot);
        }
        used[result.name] = (used[result.name] || 0) + 1;
        made.set(items[i].id, { blob: result.blob, name: name });
      } catch (err) {
        setStatus(items[i].name + ' の書き出しに失敗した');
      }

      showProgress(i + 1, items.length, items[i].name);
    }

    hideProgress();
    rendering = false;

    if (cancelRequested) {
      results = null;
      setStatus('中止した（' + made.size + '枚まで書き出し済みだが破棄した）');
    } else {
      results = made;
      var bytes = 0;
      made.forEach(function (r) {
        bytes += r.blob.size;
      });
      setStatus(made.size + '枚 書き出し済み・合計 ' + (Math.round((bytes / 1048576) * 10) / 10) + 'MB');
    }
    syncActions();
  }

  function saveOne() {
    var result = results && results.get(selectedId);
    if (!result) return;
    download(result.blob, result.name);
    setStatus('保存した: ' + result.name);
  }

  async function saveZip() {
    if (!results || !results.size) return;

    var entries = [];
    var list = [];
    results.forEach(function (r) {
      list.push(r);
    });

    for (var i = 0; i < list.length; i++) {
      entries.push({ name: list[i].name, data: new Uint8Array(await list[i].blob.arrayBuffer()) });
    }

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

    download(window.BF_ZIP.build(entries), 'deckleframe-' + stamp + '.zip');
    setStatus(entries.length + ' 枚を ZIP に保存した');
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

    $('renderAll').addEventListener('click', renderAll);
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
