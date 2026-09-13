/*
 * JPEG の APP1 セグメントから EXIF を読む小さなパーサ。
 * 必要なタグ（機種・レンズ・露出）しか見ないので外部ライブラリは使っていない。
 * EXIF がない画像（PNG・スクショなど）では素直に null を返す。
 */
(function (global) {
  'use strict';

  var TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];

  var IFD0_TAGS = {
    0x010f: 'make',
    0x0110: 'model',
    0x0112: 'orientation',
    0x8769: 'exifIfdPointer',
  };

  var EXIF_TAGS = {
    0x829a: 'exposureTime',
    0x829d: 'fNumber',
    0x8827: 'iso',
    0x9003: 'dateTimeOriginal',
    0x920a: 'focalLength',
    0xa405: 'focalLength35mm',
    0xa433: 'lensMake',
    0xa434: 'lensModel',
  };

  /* JPEG のマーカーを辿って APP1(Exif) の TIFF ヘッダ位置を探す。 */
  function findTiffStart(view) {
    if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return -1;

    var offset = 2;
    while (offset + 4 <= view.byteLength) {
      if (view.getUint8(offset) !== 0xff) return -1;
      var marker = view.getUint8(offset + 1);
      // SOS 以降は圧縮データなのでこれ以上メタデータはない。
      if (marker === 0xda || marker === 0xd9) return -1;
      var length = view.getUint16(offset + 2);
      if (length < 2) return -1;

      if (marker === 0xe1 && offset + 4 + 6 <= view.byteLength) {
        var isExif = true;
        var sig = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
        for (var i = 0; i < sig.length; i++) {
          if (view.getUint8(offset + 4 + i) !== sig[i]) {
            isExif = false; // XMP など別の APP1 の可能性がある
            break;
          }
        }
        if (isExif) return offset + 10;
      }

      offset += 2 + length;
    }
    return -1;
  }

  function readValue(view, tiffStart, entryOffset, little) {
    var type = view.getUint16(entryOffset + 2, little);
    var count = view.getUint32(entryOffset + 4, little);
    var size = TYPE_SIZE[type];
    if (!size || count === 0 || count > 0x10000) return null;

    var total = size * count;
    var valueOffset = total <= 4 ? entryOffset + 8 : tiffStart + view.getUint32(entryOffset + 8, little);
    if (valueOffset + total > view.byteLength) return null;

    if (type === 2) {
      // ASCII: 末尾の NUL を落とす
      var chars = [];
      for (var i = 0; i < count; i++) {
        var c = view.getUint8(valueOffset + i);
        if (c === 0) break;
        chars.push(String.fromCharCode(c));
      }
      return chars.join('').trim();
    }

    var out = [];
    for (var j = 0; j < count; j++) {
      var o = valueOffset + j * size;
      switch (type) {
        case 1:
        case 7:
          out.push(view.getUint8(o));
          break;
        case 3:
          out.push(view.getUint16(o, little));
          break;
        case 4:
          out.push(view.getUint32(o, little));
          break;
        case 9:
          out.push(view.getInt32(o, little));
          break;
        case 5:
        case 10: {
          var num = type === 5 ? view.getUint32(o, little) : view.getInt32(o, little);
          var den = type === 5 ? view.getUint32(o + 4, little) : view.getInt32(o + 4, little);
          out.push(den === 0 ? 0 : num / den);
          break;
        }
        default:
          return null;
      }
    }
    return count === 1 ? out[0] : out;
  }

  function readIfd(view, tiffStart, dirStart, little, tagMap, into) {
    if (dirStart + 2 > view.byteLength) return;
    var count = view.getUint16(dirStart, little);
    for (var i = 0; i < count; i++) {
      var entry = dirStart + 2 + i * 12;
      if (entry + 12 > view.byteLength) return;
      var name = tagMap[view.getUint16(entry, little)];
      if (!name) continue;
      var value = readValue(view, tiffStart, entry, little);
      if (value !== null && value !== '') into[name] = value;
    }
  }

  function read(arrayBuffer) {
    try {
      var view = new DataView(arrayBuffer);
      var tiffStart = findTiffStart(view);
      if (tiffStart < 0) return null;

      var byteOrder = view.getUint16(tiffStart);
      if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) return null;
      var little = byteOrder === 0x4949;
      if (view.getUint16(tiffStart + 2, little) !== 0x002a) return null;

      var out = {};
      readIfd(view, tiffStart, tiffStart + view.getUint32(tiffStart + 4, little), little, IFD0_TAGS, out);

      if (out.exifIfdPointer) {
        readIfd(view, tiffStart, tiffStart + out.exifIfdPointer, little, EXIF_TAGS, out);
        delete out.exifIfdPointer;
      }

      return Object.keys(out).length ? out : null;
    } catch (err) {
      return null;
    }
  }

  /*
   * JPEG の SOF マーカーから画素数を読む。
   * 画像全体をデコードせずに実寸が判るので、はじめから縮小した大きさで
   * デコードでき、30 メガピクセル級の写真でもメモリを無駄に使わずに済む。
   * Orientation が 5〜8（90度回転）なら縦横を入れ替えて返す。
   */
  function readSize(arrayBuffer, exif) {
    try {
      var view = new DataView(arrayBuffer);
      if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return null;

      var offset = 2;
      while (offset + 9 <= view.byteLength) {
        if (view.getUint8(offset) !== 0xff) return null;
        var marker = view.getUint8(offset + 1);
        if (marker === 0xda || marker === 0xd9) return null;

        // SOF0〜SOF15。ただし 0xC4(DHT)、0xC8、0xCC は画像フレームではない。
        var isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof) {
          var height = view.getUint16(offset + 5);
          var width = view.getUint16(offset + 7);
          if (!width || !height) return null;
          var orientation = exif && exif.orientation;
          var rotated = orientation >= 5 && orientation <= 8;
          return rotated ? { width: height, height: width } : { width: width, height: height };
        }

        var length = view.getUint16(offset + 2);
        if (length < 2) return null;
        offset += 2 + length;
      }
      return null;
    } catch (err) {
      return null;
    }
  }

  /* 「NIKON CORPORATION」＋「NIKON Z 6」のような重複を避けて機種名を作る。 */
  function cameraName(exif) {
    var make = (exif.make || '').trim();
    var model = (exif.model || '').trim();
    if (!model) return make;
    if (!make) return model;
    var firstWord = make.split(/\s+/)[0].toLowerCase();
    if (model.toLowerCase().indexOf(firstWord) === 0) return model;
    return make + ' ' + model;
  }

  /* 上段: 機種 / レンズ */
  function formatPrimary(exif) {
    if (!exif) return '';
    var parts = [cameraName(exif)];
    var lens = (exif.lensModel || '').trim();
    if (lens && lens.toLowerCase() !== 'unknown') parts.push(lens);
    return parts.filter(Boolean).join(' / ');
  }

  function formatShutter(t) {
    if (!t) return '';
    if (t >= 1) return (t % 1 === 0 ? t : t.toFixed(1)) + 's';
    return '1/' + Math.round(1 / t) + 's';
  }

  /* 下段: 24mm · f/1.8 · 1/250s · ISO 400 */
  function formatSecondary(exif) {
    if (!exif) return '';
    var parts = [];
    var focal = exif.focalLength || exif.focalLength35mm;
    if (focal) parts.push(Math.round(focal) + 'mm');
    if (exif.fNumber) parts.push('f/' + (exif.fNumber % 1 === 0 ? exif.fNumber : exif.fNumber.toFixed(1)));
    var shutter = formatShutter(exif.exposureTime);
    if (shutter) parts.push(shutter);
    var iso = Array.isArray(exif.iso) ? exif.iso[0] : exif.iso;
    if (iso) parts.push('ISO ' + iso);
    return parts.join(' · ');
  }

  global.BF_EXIF = {
    read: read,
    readSize: readSize,
    formatPrimary: formatPrimary,
    formatSecondary: formatSecondary,
  };
})(window);
