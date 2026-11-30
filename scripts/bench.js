'use strict';
/**
 * 引擎性能测量。只看时间，不验证正确性（那是 selftest / realtest 的活）。
 *
 * 重点测三个会被文件数量放大的地方：
 *   1. 扫目录（collect）
 *   2. 每个节点待办数（pendingByNode）—— 界面每 15 秒跑一次
 *   3. 流转吞吐（runFlow）
 *
 * 用法：node scripts/bench.js [测试根目录]
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const { collect, pendingByNode, runFlow, clearCardCache, setLedger } = require('../src/core/flow');
const { normalizeFlow } = require('../src/core/model');

const root = path.resolve(process.argv[2] || 'E:\\RelayBench');
if (!/RelayBench/i.test(root)) {
  console.error(`测试目录名要含 RelayBench：${root}`);
  process.exit(1);
}

const rows = [];
function row(name, ms, extra) {
  rows.push({ name, ms, extra });
  console.log(`  ${name.padEnd(34)} ${String(ms.toFixed(0)).padStart(7)} ms   ${extra || ''}`);
}

async function makeFile(file, size, seed = 1) {
  const chunk = Buffer.alloc(64 * 1024, seed);
  const fh = await fsp.open(file, 'w');
  let left = size;
  while (left > 0) {
    const n = Math.min(left, chunk.length);
    await fh.write(chunk, 0, n);
    left -= n;
  }
  await fh.close();
}

async function build(dir, count, size) {
  await fsp.mkdir(dir, { recursive: true });
  for (let i = 0; i < count; i += 1) {
    const name = `DSC_${String(i).padStart(4, '0')}.NEF`;
    await makeFile(path.join(dir, name), size, (i % 250) + 1);
  }
}

async function main() {
  setLedger(null);
  await fsp.rm(root, { recursive: true, force: true });

  /* ---------- 1. 扫目录 ---------- */
  console.log('\n1. 扫目录（collect）');
  const scanDir = path.join(root, 'scan');
  const SIZES = [500, 2000, 5000];

  for (const n of SIZES) {
    await build(scanDir, n, 20 * 1024);
    clearCardCache();
    const t = Date.now();
    const got = await collect({ id: 'x', name: 'src', path: scanDir });
    const ms = Date.now() - t;
    row(`${n} 个文件`, ms, `${(ms / n * 1000).toFixed(0)} µs/文件 · ${got.files.length} 个入库`);
  }

  /* ---------- 2. 待办统计 ---------- */
  console.log('\n2. 待办统计（pendingByNode，界面每 15 秒跑一次）');
  const bigSrc = path.join(root, 'pending');

  // 一条 4 节点链，源 5000 个文件
  await build(path.join(bigSrc, 'src'), 5000, 20 * 1024);
  const chainDirs = ['a', 'b', 'c'].map((d) => path.join(bigSrc, d));
  for (const d of chainDirs) await fsp.mkdir(d, { recursive: true });

  const chain = normalizeFlow({
    nodes: [
      { id: 's', type: 'folder', name: '源', path: path.join(bigSrc, 'src'), parentId: null },
      { id: 'a', type: 'folder', name: 'a', path: chainDirs[0], parentId: 's' },
      { id: 'b', type: 'folder', name: 'b', path: chainDirs[1], parentId: 'a' },
      { id: 'c', type: 'folder', name: 'c', path: chainDirs[2], parentId: 'b' },
    ],
  });

  clearCardCache();
  let t = Date.now();
  await pendingByNode(chain);
  row('4 节点链 · 源 5000 文件（首次）', Date.now() - t, '要扫源目录三次');

  clearCardCache();
  t = Date.now();
  await pendingByNode(chain);
  row('同上（缓存已清，重算）', Date.now() - t, '');

  // 一棵 1 源 8 分的树
  const fanDirs = Array.from({ length: 8 }, (_, i) => path.join(bigSrc, `f${i}`));
  for (const d of fanDirs) await fsp.mkdir(d, { recursive: true });
  const fan = normalizeFlow({
    nodes: [
      { id: 's', type: 'folder', name: '源', path: path.join(bigSrc, 'src'), parentId: null },
      ...fanDirs.map((d, i) => ({
        id: `f${i}`, type: 'folder', name: `f${i}`, path: d, parentId: 's',
      })),
    ],
  });
  clearCardCache();
  t = Date.now();
  await pendingByNode(fan);
  row('1 源 8 分支 · 源 5000 文件', Date.now() - t, '分叉共用一次扫描');

  /* ---------- 3. 流转吞吐 ---------- */
  console.log('\n3. 流转吞吐（runFlow）');
  const xferSrc = path.join(root, 'xfer', 'src');
  const xferDst = path.join(root, 'xfer', 'dst');
  await build(xferSrc, 8, 48 * 1024 * 1024); // 8 × 48MB = 384MB
  await fsp.mkdir(xferDst, { recursive: true });
  const xfer = normalizeFlow({
    nodes: [
      { id: 's', type: 'folder', name: '源', path: xferSrc, parentId: null },
      { id: 'd', type: 'folder', name: 'dst', path: xferDst, parentId: 's', landing: { mode: 'mirror' } },
    ],
  });

  clearCardCache();
  t = Date.now();
  const rep = await runFlow(xfer, { verify: false });
  const ms1 = Date.now() - t;
  const bytes = rep.reduce((s, r) => s + r.bytes, 0);
  row('384 MB · 不校验', ms1, `${(bytes / ms1 / 1024 * 1000 / 1024).toFixed(0)} MB/s`);

  await fsp.rm(xferDst, { recursive: true, force: true });
  await fsp.mkdir(xferDst, { recursive: true });
  clearCardCache();
  t = Date.now();
  const rep2 = await runFlow(xfer, { verify: true });
  const ms2 = Date.now() - t;
  const bytes2 = rep2.reduce((s, r) => s + r.bytes, 0);
  row('384 MB · 带 SHA-256 校验', ms2, `${(bytes2 / ms2 / 1024 * 1000 / 1024).toFixed(0)} MB/s`);

  /* ---------- 4. 内存 ---------- */
  const mem = process.memoryUsage();
  console.log('\n4. 内存');
  console.log(`  常驻 ${(mem.rss / 1024 / 1024).toFixed(0)} MB · 堆 ${(mem.heapUsed / 1024 / 1024).toFixed(0)} MB`);

  console.log('');
  await fsp.rm(root, { recursive: true, force: true });
  console.log(`已清理 ${root}`);
}

main().catch(async (err) => {
  console.error(err);
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  process.exitCode = 1;
});
