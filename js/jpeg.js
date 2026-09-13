/*
 * 書き出した JPEG に、元ファイルの EXIF を戻すための道具。
 *
 * canvas を通すとメタデータは全部落ちる。元ファイルから APP1(Exif) セグメントを
 * まるごと取り出しておいて、出力の JPEG に差し込み直せば撮影情報が残る。
 *
 * そのまま差し込むと辻褄が合わなくなる項目が3つあるので直してから入れる。
 *   - Orientation: 回転はもう canvas で焼き込んであるので 1（無回転）にする。
 *     そのままだと閲覧アプリが二重に回してしまう。
 *   - PixelXDimension / PixelYDimension: 出力の実寸に書き換える。
 *   - IFD1（埋め込みサムネイル）: 枠なしの古い絵なので参照ごと切り離す。
 */
(function (global) {
  'use strict';

  var SOI = 0xffd8;
  var APP1 = 0xe1;
  var EXIF_SIG = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
  var TIFF_OFFSET = 10; // セグメント先頭から TIFF ヘッダまで（FFE1 + 長さ2 + 署名6）

  /* 元ファイルから APP1(Exif) セグメントを丸ごと切り出す。無ければ null。 */
  function extractExif(arrayBuffer) {
    try {
      var view = new DataView(arrayBuffer);
      if (view.byteLength < 4 || view.getUint16(0) !== SOI) return null;

      var offset = 2;
      while (offset + 4 <= view.byteLength) {
        if (view.getUint8(offset) !== 0xff) return null;
        var marker = view.getUint8(offset + 1);
        if (marker === 0xda || marker === 0xd9) return null;

        var length = view.getUint16(offset + 2);
        if (length < 2) return null;

        if (marker === APP1 && offset + 4 + EXIF_SIG.length <= view.byteLength) {
          var matched = true;
          for (var i = 0; i < EXIF_SIG.length; i++) {
            if (view.getUint8(offset + 4 + i) !== EXIF_SIG[i]) {
              matched = false;
              break;
            }
          }
          if (matched) {
            var end = offset + 2 + length;
            if (end > view.byteLength) return null;
            return new Uint8Array(arrayBuffer.slice(offset, end));
          }
        }

        offset += 2 + length;
      }
      return null;
    } catch (err) {
      return null;
    }
  }

  /* IFD 内のタグを探して、値が4バイト以内に収まっている場合だけ書き換える。 */
  function setInlineTag(view, dirStart, little, tag, value) {
    if (dirStart + 2 > view.byteLength) return false;
    var count = view.getUint16(dirStart, little);
    for (var i = 0; i < count; i++) {
      var entry = dirStart + 2 + i * 12;
      if (entry + 12 > view.byteLength) return false;
      if (view.getUint16(entry, little) !== tag) continue;

      var type = view.getUint16(entry + 2, little);
      if (type === 3) {
        view.setUint16(entry + 8, value, little);
        return true;
      }
      if (type === 4) {
        view.setUint32(entry + 8, value, little);
        return true;
      }
      return false;
    }
    return false;
  }

  function findTagValue(view, dirStart, little, tag) {
    if (dirStart + 2 > view.byteLength) return null;
    var count = view.getUint16(dirStart, little);
    for (var i = 0; i < count; i++) {
      var entry = dirStart + 2 + i * 12;
      if (entry + 12 > view.byteLength) return null;
      if (view.getUint16(entry, little) === tag) return view.getUint32(entry + 8, little);
    }
    return null;
  }

  /*
   * 出力に合わせてセグメントの中身を直す。渡された Uint8Array を書き換えるので、
   * 呼び出し側は必要ならコピーを渡すこと。
   */
  function normalize(segment, output) {
    try {
      var view = new DataView(segment.buffer, segment.byteOffset, segment.byteLength);
      var order = view.getUint16(TIFF_OFFSET);
      if (order !== 0x4949 && order !== 0x4d4d) return segment;
      var little = order === 0x4949;
      if (view.getUint16(TIFF_OFFSET + 2, little) !== 0x002a) return segment;

      var ifd0 = TIFF_OFFSET + view.getUint32(TIFF_OFFSET + 4, little);
      if (ifd0 + 2 > segment.length) return segment;

      // 回転は焼き込み済みなので無回転にする
      setInlineTag(view, ifd0, little, 0x0112, 1);

      // 埋め込みサムネイル（IFD1）への参照を切る
      var entryCount = view.getUint16(ifd0, little);
      var nextIfdAt = ifd0 + 2 + entryCount * 12;
      if (nextIfdAt + 4 <= segment.length) view.setUint32(nextIfdAt, 0, little);

      // 画素数を出力の実寸に合わせる
      var exifPointer = findTagValue(view, ifd0, little, 0x8769);
      if (exifPointer) {
        var exifIfd = TIFF_OFFSET + exifPointer;
        setInlineTag(view, exifIfd, little, 0xa002, output.width);
        setInlineTag(view, exifIfd, little, 0xa003, output.height);
      }

      return segment;
    } catch (err) {
      return segment;
    }
  }

  /* JPEG のバイト列に APP1 セグメントを差し込む（SOI の直後）。 */
  function insertExif(jpegBytes, segment) {
    if (!segment || jpegBytes.length < 2 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) return jpegBytes;
    var out = new Uint8Array(jpegBytes.length + segment.length);
    out.set(jpegBytes.subarray(0, 2), 0);
    out.set(segment, 2);
    out.set(jpegBytes.subarray(2), 2 + segment.length);
    return out;
  }

  /*
   * 書き出した JPEG の Blob に EXIF を戻して新しい Blob を返す。
   * PNG には EXIF を入れないのでそのまま返す。
   */
  async function attachExif(blob, segment, output) {
    if (!segment || blob.type !== 'image/jpeg') return blob;
    try {
      var bytes = new Uint8Array(await blob.arrayBuffer());
      var patched = normalize(new Uint8Array(segment), output);
      return new Blob([insertExif(bytes, patched)], { type: 'image/jpeg' });
    } catch (err) {
      return blob;
    }
  }

  global.BF_JPEG = {
    extractExif: extractExif,
    normalize: normalize,
    insertExif: insertExif,
    attachExif: attachExif,
  };
})(window);
