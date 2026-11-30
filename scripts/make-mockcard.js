'use strict';
/**
 * 生成一张「假卡」用于开发调试：不会碰真实磁盘。
 * 用法：node scripts/make-mockcard.js [目标目录]
 * 产物：<目标>\DCIM\100NIKON\*.NEF|*.MOV，并设定不同的拍摄日期
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(process.argv[2] || path.join(__dirname, '..', 'data', '.mockcard'));
const dir = path.join(root, 'DCIM', '100NIKON');
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

const files = [
  // name, 字节, 日期
  ['DSC_0001.NEF', 2_400_000, '2026-11-29T14:30:22'],
  ['DSC_0002.NEF', 2_700_000, '2026-11-29T14:31:05'],
  ['DSC_0003.NEF', 2_100_000, '2026-11-29T18:02:41'],
  ['DSC_0004.NEF', 2_900_000, '2026-11-27T09:15:10'],
  ['DSC_0005.NEF', 2_300_000, '2026-11-27T09:18:55'],
  ['DSC_0006.NEF', 3_100_000, '2026-11-25T16:44:03'],
  ['DSC_0007.MOV', 18_000_000, '2026-11-29T14:45:00'],
  ['DSC_0008.MOV', 24_000_000, '2026-11-25T17:02:12'],
];

for (const [name, size, iso] of files) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(size, 0x2a));
  const t = new Date(iso);
  fs.utimesSync(p, t, t);
}

console.log(`假卡已生成：${root}`);
console.log(`  ${files.length} 个文件，共 ${(files.reduce((s, f) => s + f[1], 0) / 1024 / 1024).toFixed(1)} MB`);
