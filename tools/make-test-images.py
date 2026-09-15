"""
原寸モードを試すための大きなテスト画像を作る。

  python tools/make-test-images.py [出力先]   # 既定は test-images/

写真の代わりに、縮小・補間・トリミング・回転ミスが目で見て分かる模様を描く。
  - 画像の外周ぴったりに 1px の赤線（トリミングされると消え、補間されるとにじむ）
  - 100px ごとの 1px の格子線と、中央のゾーンプレート（縮小するとモアレが出る）
  - 左上の赤い四角と "TOP LEFT"（回転の向きの確認用）
JPEG には機種・レンズ・露出の EXIF を入れる。1枚は Orientation=6（縦位置で表示）で保存する。
合計で数百MBになるので、test-images/ は .gitignore に入れてある。
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from PIL.TiffImagePlugin import IFDRational

ROOT = Path(__file__).resolve().parent.parent
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / 'test-images'

EXIF_IFD = 0x8769

# w, h は「表示したときの」縦横。orientation=6 のものだけ、保存時に横倒しにする。
SPECS = [
    dict(name='01_24mp_6000x4000.jpg', w=6000, h=4000, hue=0.05,
         make='SONY', model='ILCE-7M4', lens='FE 35mm F1.8',
         focal=(35, 1), fnum=(28, 10), exposure=(1, 250), iso=100),
    dict(name='02_45mp_8256x5504.jpg', w=8256, h=5504, hue=0.20,
         make='NIKON CORPORATION', model='NIKON Z 7_2', lens='NIKKOR Z 24-70mm f/4 S',
         focal=(50, 1), fnum=(56, 10), exposure=(1, 500), iso=64),
    dict(name='03_61mp_portrait_6336x9504.jpg', w=6336, h=9504, hue=0.35,
         make='SONY', model='ILCE-7RM5', lens='FE 85mm F1.4 GM II',
         focal=(85, 1), fnum=(20, 10), exposure=(1, 1000), iso=100),
    dict(name='04_61mp_orientation6_stored9504x6336.jpg', w=6336, h=9504, hue=0.50, orientation=6,
         make='SONY', model='ILCE-7RM5', lens='FE 24-105mm F4 G OSS',
         focal=(40, 1), fnum=(80, 10), exposure=(1, 160), iso=200),
    dict(name='05_102mp_11648x8736.jpg', w=11648, h=8736, hue=0.65,
         make='FUJIFILM', model='GFX100 II', lens='GF63mmF2.8 R WR',
         focal=(63, 1), fnum=(80, 10), exposure=(1, 125), iso=80),
    dict(name='06_pano_16000x3200.jpg', w=16000, h=3200, hue=0.80,
         make='Apple', model='iPhone 16 Pro', lens='iPhone 16 Pro back triple camera 6.765mm f/1.78',
         focal=(6765, 1000), fnum=(178, 100), exposure=(1, 2000), iso=50),
    # PNG は EXIF なし・ノイズなし（ノイズを入れると PNG が極端に大きくなる）
    dict(name='07_48mp_8000x6000.png', w=8000, h=6000, hue=0.92, noise=False),
]


def render_scene(w, h, hue, noise=True):
    """なめらかなグラデーションに細かいノイズと 1px の格子を重ねた背景。帯ごとに作ってメモリを抑える。"""
    img = Image.new('RGB', (w, h))
    xs = np.arange(w, dtype=np.float32) / w
    wave = (0.12 * np.sin(xs * 2 * np.pi * 1.5))[None, :]
    rng = np.random.default_rng(int(hue * 1000) + w)
    step = 512
    for y0 in range(0, h, step):
        y1 = min(h, y0 + step)
        t = (np.arange(y0, y1, dtype=np.float32) / h)[:, None] + wave
        phase = 2 * np.pi * (t * 0.6 + hue)
        rgb = np.stack(
            [0.45 + 0.35 * np.cos(phase), 0.45 + 0.35 * np.cos(phase + 2.1), 0.45 + 0.35 * np.cos(phase + 4.2)],
            axis=-1,
        ) * 255
        if noise:
            rgb += rng.standard_normal(rgb.shape, dtype=np.float32) * 5
        strip = np.clip(rgb, 0, 255).astype(np.uint8)
        rows = np.arange(y0, y1)
        strip[rows % 100 == 0, :, :] = 25
        strip[:, ::100, :] = 25
        img.paste(Image.fromarray(strip), (0, y0))
    return img


def zone_plate(size):
    """中心から外へ行くほど細かくなる同心円。外周で 1px 周期（ナイキスト）に達する。"""
    c = np.arange(size, dtype=np.float32) - size / 2
    r2 = c[None, :] ** 2 + c[:, None] ** 2
    z = 0.5 + 0.5 * np.cos(np.pi * r2 / size)
    return Image.fromarray((z * 255).astype(np.uint8)).convert('RGB')


def decorate(img, label):
    w, h = img.size
    short = min(w, h)
    draw = ImageDraw.Draw(img)

    plate = min(1600, short // 3)
    img.paste(zone_plate(plate), ((w - plate) // 2, (h - plate) // 2))

    marker = short // 16
    draw.rectangle([0, 0, marker, marker], fill=(220, 30, 30))

    font = ImageFont.load_default(size=max(24, short // 22))
    small = ImageFont.load_default(size=max(18, short // 40))
    pad = short // 50
    draw.text((marker + pad, pad), 'TOP LEFT', font=small, fill=(255, 255, 255), stroke_width=2, stroke_fill=(0, 0, 0))
    draw.text((pad, marker + pad), label, font=font, fill=(255, 255, 255), stroke_width=3, stroke_fill=(0, 0, 0))

    # 外周ぴったりの 1px 赤線
    draw.rectangle([0, 0, w - 1, h - 1], outline=(255, 0, 0), width=1)


def make_exif(spec, stored_w, stored_h, orientation):
    exif = Image.Exif()
    exif[0x010F] = spec['make']
    exif[0x0110] = spec['model']
    exif[0x0112] = orientation
    exif[0x0131] = 'Deckle test image generator'
    sub = exif.get_ifd(EXIF_IFD)
    sub[0x829A] = IFDRational(*spec['exposure'])
    sub[0x829D] = IFDRational(*spec['fnum'])
    sub[0x8827] = spec['iso']
    sub[0x9003] = '2026:09:15 10:00:00'
    sub[0x920A] = IFDRational(*spec['focal'])
    sub[0xA002] = stored_w
    sub[0xA003] = stored_h
    sub[0xA434] = spec['lens']
    return exif


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for spec in SPECS:
        w, h = spec['w'], spec['h']
        mp = w * h / 1e6
        img = render_scene(w, h, spec['hue'], noise=spec.get('noise', True))
        decorate(img, f"{spec['name'].split('_')[0]}  {mp:.0f}MP  {w} x {h}")

        orientation = spec.get('orientation', 1)
        if orientation == 6:
            # 反時計回りに寝かせて保存する。ビューアは Orientation=6 を見て時計回りに起こす。
            img = img.transpose(Image.Transpose.ROTATE_90)

        path = OUT / spec['name']
        if path.suffix == '.png':
            img.save(path, compress_level=6)
        else:
            exif = make_exif(spec, img.width, img.height, orientation)
            img.save(path, quality=92, exif=exif.tobytes())
        print(f"{path.name:45s} {img.width}x{img.height}  {path.stat().st_size / 1048576:6.1f} MB")
        del img


if __name__ == '__main__':
    main()
