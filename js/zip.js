/*
 * 無圧縮(store)方式の ZIP を組み立てる。
 * 中身は JPEG/PNG で圧縮済みなので deflate しても縮まない。
 * この方式なら外部ライブラリなしで数十行に収まる。
 */
(function (global) {
  'use strict';

  var CRC_TABLE = (function () {
    var table = new Uint32Array(256);
    for (var i = 0; i < 256; i++) {
      var c = i;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    var c = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function dosDateTime(date) {
    var year = Math.max(1980, date.getFullYear());
    return {
      time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
      date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    };
  }

  function writer(size) {
    var buf = new Uint8Array(size);
    var view = new DataView(buf.buffer);
    var pos = 0;
    return {
      bytes: buf,
      u16: function (v) {
        view.setUint16(pos, v, true);
        pos += 2;
      },
      u32: function (v) {
        view.setUint32(pos, v >>> 0, true);
        pos += 4;
      },
      raw: function (b) {
        buf.set(b, pos);
        pos += b.length;
      },
    };
  }

  /*
   * entries: [{ name: string, blob: Blob, crc: number }]
   * crc は書き出し時に1枚ずつ計算しておいたものを受け取る。ここで全ファイルを
   * メモリに読み込むと、原寸の写真が何十枚もあるときに一気に数GBを抱えてしまうため。
   * 返り値: Blob（中身の Blob をつなぐだけなので、大きくてもメモリに展開しない）
   * ZIP64 には対応していないので、1つの ZIP は 4GB 未満に収めること。
   */
  function build(entries, now) {
    var stamp = dosDateTime(now || new Date());
    var encoder = new TextEncoder();
    var parts = [];
    var central = [];
    var offset = 0;

    entries.forEach(function (entry) {
      var name = encoder.encode(entry.name);
      var size = entry.blob.size;
      var crc = entry.crc;

      var local = writer(30 + name.length);
      local.u32(0x04034b50);
      local.u16(20); // version needed
      local.u16(0x0800); // ファイル名は UTF-8
      local.u16(0); // method: store
      local.u16(stamp.time);
      local.u16(stamp.date);
      local.u32(crc);
      local.u32(size);
      local.u32(size);
      local.u16(name.length);
      local.u16(0);
      local.raw(name);

      parts.push(local.bytes, entry.blob);

      var cd = writer(46 + name.length);
      cd.u32(0x02014b50);
      cd.u16(20); // version made by
      cd.u16(20); // version needed
      cd.u16(0x0800);
      cd.u16(0);
      cd.u16(stamp.time);
      cd.u16(stamp.date);
      cd.u32(crc);
      cd.u32(size);
      cd.u32(size);
      cd.u16(name.length);
      cd.u16(0); // extra
      cd.u16(0); // comment
      cd.u16(0); // disk
      cd.u16(0); // internal attrs
      cd.u32(0); // external attrs
      cd.u32(offset);
      cd.raw(name);
      central.push(cd.bytes);

      offset += local.bytes.length + size;
    });

    var centralSize = central.reduce(function (sum, b) {
      return sum + b.length;
    }, 0);

    var end = writer(22);
    end.u32(0x06054b50);
    end.u16(0);
    end.u16(0);
    end.u16(entries.length);
    end.u16(entries.length);
    end.u32(centralSize);
    end.u32(offset);
    end.u16(0);

    return new Blob(parts.concat(central, [end.bytes]), { type: 'application/zip' });
  }

  global.BF_ZIP = { build: build, crc32: crc32 };
})(window);
