// fonts/*.woff2 を base64 data URI にして fonts.css を生成する。
//
// なぜ必要か: このアプリは index.html をダブルクリックして file:// で開く前提だが、
// ブラウザは file:// の @font-face で外部ファイルを読みに行くのをブロックする。
// data URI にしておけば外部リクエストが発生しないので確実に読める。
//
//   node tools/embed-fonts.mjs
//
// フォントを差し替えたときだけ実行すればよい。生成された fonts.css はコミットする。

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Inter (SIL Open Font License 1.1) の latin サブセット・可変ウェイト版。
// 1ファイルで 400〜700 をまかなえるので @font-face はひとつで済む。
const FACES = [
  {
    file: 'fonts/inter-latin-var.woff2',
    family: 'Inter',
    style: 'normal',
    weight: '100 900',
  },
];

const blocks = await Promise.all(
  FACES.map(async (face) => {
    const buf = await readFile(join(root, face.file));
    const uri = `data:font/woff2;base64,${buf.toString('base64')}`;
    return [
      '@font-face {',
      `  font-family: '${face.family}';`,
      `  font-style: ${face.style};`,
      `  font-weight: ${face.weight};`,
      '  font-display: block;',
      `  src: url(${uri}) format('woff2');`,
      '}',
    ].join('\n');
  })
);

const header = [
  '/* 自動生成ファイル — 直接編集しないこと。`node tools/embed-fonts.mjs` で作り直す。',
  ' * Inter は SIL Open Font License 1.1 (fonts/OFL.txt) の下で同梱している。',
  ' */',
].join('\n');

await writeFile(join(root, 'fonts.css'), `${header}\n\n${blocks.join('\n\n')}\n`);
console.log(`fonts.css を生成した (${FACES.length} face)`);
