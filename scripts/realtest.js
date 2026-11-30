'use strict';
/**
 * 真机测试：在真实磁盘上造一张「卡」，跑完整流转，逐项验证。
 *
 * 和 selftest 的区别：这里的文件是真的写到盘上、真的走系统 IO，
 * 能测出 selftest 测不出来的东西——实际吞吐、大文件拷贝、移动语义、盘上目录结构。
 *
 * 用法：
 *   node scripts/realtest.js                 默认用 E:\RelayTest
 *   node scripts/realtest.js D:\某目录        指定目录（名字须含 RelayTest）
 *   node scripts/realtest.js --keep          跑完保留现场，方便自己翻目录
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const { collect, planEdge, runFlow, pendingByNode, setLedger, clearCardCache } = require('../src/core/flow');
const { normalizeFlow } = require('../src/core/model');

const argv = process.argv.slice(2);
const keep = argv.includes('--keep');
const root = path.resolve(argv.find((a) => !a.startsWith('--')) || 'E:\\RelayTest');

if (!/Relay-?Test/i.test(root)) {
  console.error(`测试目录名要含 RelayTest，避免误删：${root}`);
  process.exit(1);
}

let pass = 0;
let fail = 0;
const t0 = Date.now();

function check(ok, label, extra) {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${label}${extra ? `  ${extra}` : ''}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${label}${extra ? `  ${extra}` : ''}`);
  }
}

function fmtBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(1)} ${units[i]}`;
}

/** 分块写，别把 300MB 的 buffer 一次塞进内存 */
async function makeFile(file, size, seed) {
  const chunk = Buffer.alloc(1024 * 1024, seed);
  const fh = await fsp.open(file, 'w');
  let left = size;
  while (left > 0) {
    const n = Math.min(left, chunk.length);
    await fh.write(chunk, 0, n);
    left -= n;
  }
  // 落盘再关，否则测出来的「写入速度」只是内存带宽
  await fh.sync();
  await fh.close();
}

function sha(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

/** 目录里所有文件的相对路径，排序好方便比 */
async function listFiles(dir, base = dir) {
  const out = [];
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await listFiles(full, base));
    else out.push(path.relative(base, full));
  }
  return out.sort();
}

const CARD = path.join(root, 'card');
const DCIM = path.join(CARD, 'DCIM');
const P1 = path.join(DCIM, '100NIKON');
const P2 = path.join(DCIM, '101NIKON');
const OUT = path.join(root, 'out');

// 三天的活，模拟「一天拍一场」
const PLAN = [
  // 目录, 文件名, 字节, 日期
  [P1, 'DSC_0001.NEF', 24 * 1024 * 1024, '2026-11-29T14:30:22'],
  [P1, 'DSC_0002.NEF', 22 * 1024 * 1024, '2026-11-29T14:31:05'],
  [P1, 'DSC_0003.NEF', 26 * 1024 * 1024, '2026-11-29T18:02:41'],
  [P1, 'DSC_0004.NEF', 21 * 1024 * 1024, '2026-11-27T09:15:10'],
  [P1, 'DSC_0005.NEF', 23 * 1024 * 1024, '2026-11-27T09:18:55'],
  [P1, 'DSC_0006.NEF', 25 * 1024 * 1024, '2026-11-25T16:44:03'],
  [P1, 'DSC_0100.JPG', 6 * 1024 * 1024, '2026-11-29T14:30:23'],
  [P1, 'DSC_0101.JPG', 5 * 1024 * 1024, '2026-11-25T16:44:04'],
  [P2, 'DSC_0200.MOV', 320 * 1024 * 1024, '2026-11-29T14:45:00'],
  [P2, 'DSC_0201.MOV', 280 * 1024 * 1024, '2026-11-25T17:02:12'],
];

async function buildCard() {
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.mkdir(P1, { recursive: true });
  await fsp.mkdir(P2, { recursive: true });

  let n = 0;
  for (const [dir, name, size, iso] of PLAN) {
    const file = path.join(dir, name);
    n += 1;
    // 每个文件内容不同，哈希才有意义
    await makeFile(file, size, n);
    const t = new Date(iso);
    await fsp.utimes(file, t, t);
  }
}

async function main() {
  console.log(`\n真机测试  盘上根目录：${root}\n`);

  /* ---------- 1. 造卡 ---------- */
  console.log('1. 造一张卡（真实文件大小、真实日期）');
  const tb = Date.now();
  await buildCard();
  const totalBytes = PLAN.reduce((s, p) => s + p[2], 0);
  console.log(`   写入 ${PLAN.length} 个文件，${fmtBytes(totalBytes)}，用时 ${((Date.now() - tb) / 1000).toFixed(1)}s`);
  const writeSpeed = totalBytes / ((Date.now() - tb) / 1000) / 1024 / 1024;
  console.log(`   写入速度约 ${writeSpeed.toFixed(0)} MB/s\n`);

  /* ---------- 2. 扫描 ---------- */
  console.log('2. 扫卡（类型识别）');
  // 走引擎真实路径：collect 认目录根下的 DCIM
  const cardNode = { id: 'card', type: 'folder', name: '卡', path: CARD, parentId: null };
  const collected = await collect(cardNode);
  const photos = collected.files.filter((f) => f.kind === 'photo');
  const videos = collected.files.filter((f) => f.kind === 'video');
  check(collected.files.length === PLAN.length, `扫到 ${collected.files.length} 个素材`, `期望 ${PLAN.length}`);
  check(photos.length === 8, `照片 ${photos.length} 个`, '6 NEF + 2 JPG');
  check(videos.length === 2, `视频 ${videos.length} 个`);
  check(collected.files.every((f) => /^10[01]NIKON\\DSC_\d{4}\.(NEF|JPG|MOV)$/.test(f.rel)),
    '相对路径从 DCIM 算起', collected.files[0].rel);

  /* ---------- 3. 建流程 ---------- */
  console.log('\n3. 建流程：卡 → 照片支（按日期）/ 视频支（按日期平铺、移动）');
  const flow = normalizeFlow({
    nodes: [
      { id: 'card', type: 'folder', name: '卡', path: CARD, parentId: null },
      {
        id: 'raw', type: 'folder', name: '01_RAW', path: path.join(OUT, 'photo'), parentId: 'card',
        landing: { mode: 'date' }, filter: { mode: 'photo' }, action: 'copy',
      },
      {
        id: 'vid', type: 'folder', name: '01_VIDEO', path: path.join(OUT, 'video'), parentId: 'card',
        landing: { mode: 'dateFlat' }, filter: { mode: 'video' }, action: 'move',
      },
      {
        id: 'work', type: 'folder', name: '02_WORK', path: path.join(OUT, 'work'), parentId: 'raw',
        landing: { mode: 'mirror' }, filter: { mode: 'all' }, action: 'copy',
      },
    ],
  });

  setLedger(null);
  process.env.PHOTOCOPY_MOCK = CARD;

  // 拍摄日期要到落点规划时才读
  const byId = (id) => flow.nodes.find((n) => n.id === id);
  const photoPlan = await planEdge(cardNode, byId('raw'));
  const videoPlan = await planEdge(cardNode, byId('vid'));
  const dates = [...new Set([...photoPlan.files, ...videoPlan.files].map((f) => f.date))].sort();
  check(dates.length === 3, `分到 ${dates.length} 个拍摄日`, dates.join(' / '));
  check(dates.includes('2026-11-29') && dates.includes('2026-11-27') && dates.includes('2026-11-25'),
    '日期取自文件时间', dates.join(' '));

  const pend = await pendingByNode(flow);
  check(pend.raw && pend.raw.pending === 8, `照片支待流转 ${pend.raw && pend.raw.pending}`, '期望 8');
  check(pend.vid && pend.vid.pending === 2, `视频支待流转 ${pend.vid && pend.vid.pending}`, '期望 2');
  check(pend.raw && pend.raw.filtered === 2, `照片支滤掉 ${pend.raw && pend.raw.filtered} 个视频`, '期望 2');

  /* ---------- 4. 跑第一遍 ---------- */
  console.log('\n4. 第一次流转');
  const t1 = Date.now();
  const progress = [];
  const reports = await runFlow(flow, {
    verify: true,
    onProgress: (p) => progress.push(p),
  });
  const secs = (Date.now() - t1) / 1000;

  // 大文件会分成很多块，每块回调一次；每条边自己的 bytesDone 必须只增不减
  const lastSeen = new Map();
  let monotonic = true;
  let regressAt = '';
  for (const p of progress) {
    const k = `${p.from}→${p.to}`;
    if (lastSeen.has(k) && p.bytesDone < lastSeen.get(k)) {
      monotonic = false;
      regressAt = `${k} ${lastSeen.get(k)} → ${p.bytesDone}`;
    }
    lastSeen.set(k, p.bytesDone);
  }
  check(monotonic && progress.length > PLAN.length, '进度条字节数只增不减',
    monotonic ? `${progress.length} 次回调` : `回退于 ${regressAt}`);
  const movedBytes = reports.reduce((s, r) => s + r.bytes, 0);
  const failed = reports.reduce((s, r) => s + r.failed.length, 0);
  console.log(`   ${secs.toFixed(1)}s，${fmtBytes(movedBytes)}，${(movedBytes / secs / 1024 / 1024).toFixed(0)} MB/s`);
  check(failed === 0, `没有失败项`, failed ? `${failed} 个` : '');

  /* ---------- 5. 落点规则 ---------- */
  console.log('\n5. 检查落点结构');
  const photoFiles = await listFiles(path.join(OUT, 'photo'));
  const videoFiles = await listFiles(path.join(OUT, 'video'));
  const workFiles = await listFiles(path.join(OUT, 'work'));

  check(photoFiles.includes(path.join('2026', '2026-11-29', 'DSC_0001.NEF')),
    '照片按 年/日 分组', photoFiles.slice(0, 3).join(' | '));
  check(videoFiles.includes(path.join('2026-11-29', 'DSC_0200.MOV')),
    '视频按 日 平铺（没有年份包一层）', videoFiles.join(' | '));
  check(workFiles.includes(path.join('100NIKON', 'DSC_0001.NEF')) ||
        workFiles.includes(path.join('2026', '2026-11-29', 'DSC_0001.NEF')),
    '02_WORK 沿用上游结构', workFiles.slice(0, 3).join(' | '));
  check(photoFiles.length === 8, `照片目录 ${photoFiles.length} 个文件`, '期望 8');
  check(workFiles.length === 8, `02_WORK 拿到 ${workFiles.length} 个`, '期望 8');

  /* ---------- 6. 内容校验 ---------- */
  console.log('\n6. 逐字节校验（SHA-256）');
  const sample = [
    [path.join(P1, 'DSC_0001.NEF'), path.join(OUT, 'photo', '2026', '2026-11-29', 'DSC_0001.NEF')],
    [path.join(P1, 'DSC_0100.JPG'), path.join(OUT, 'photo', '2026', '2026-11-29', 'DSC_0100.JPG')],
  ];
  for (const [src, dst] of sample) {
    const a = await sha(src);
    const b = await sha(dst).catch(() => 'missing');
    check(a === b, `${path.basename(src)} 内容一致`, a.slice(0, 12));
  }
  const [s1, d1] = await Promise.all([fsp.stat(sample[0][0]), fsp.stat(sample[0][1])]);
  check(Math.abs(s1.mtimeMs - d1.mtimeMs) < 50, '修改时间与源文件一致',
    `${new Date(d1.mtimeMs).toISOString().slice(0, 10)}（源 ${new Date(s1.mtimeMs).toISOString().slice(0, 10)}）`);

  /* ---------- 7. 移动语义 ---------- */
  console.log('\n7. 移动语义（视频支 move）');
  const cardLeft = await listFiles(CARD);
  check(!cardLeft.some((f) => f.endsWith('.MOV')), '卡上的 MOV 已移走', `剩 ${cardLeft.length} 个资源`);
  check(cardLeft.filter((f) => f.endsWith('.NEF')).length === 6, 'NEF 一个没少', '6 个');
  check(videoFiles.length === 2, '视频目录收到 2 个');

  /* ---------- 8. 增量 ---------- */
  console.log('\n8. 再跑一遍：应该全部跳过');
  const before = (await fsp.stat(path.join(OUT, 'photo'))).mtimeMs;
  const again = await runFlow(flow, { verify: true });
  const againBytes = again.reduce((s, r) => s + r.bytes, 0);
  const againOk = again.reduce((s, r) => s + r.ok.length, 0);
  check(againOk === 0 && againBytes === 0, '没有重复拷贝', `写入 ${fmtBytes(againBytes)}`);
  const after = (await fsp.stat(path.join(OUT, 'photo'))).mtimeMs;
  check(before === after, '目标目录没被碰过');

  /* ---------- 9. 重名拦截 ---------- */
  console.log('\n9. 重名拦截：两个不同目录的同名文件落到同一天');
  const D1 = path.join(DCIM, '200ABCD');
  const D2 = path.join(DCIM, '201ABCD');
  await fsp.mkdir(D1, { recursive: true });
  await fsp.mkdir(D2, { recursive: true });
  for (const d of [D1, D2]) {
    const f = path.join(d, 'DUP_0001.NEF');
    await makeFile(f, 2 * 1024 * 1024, 7);
    const t = new Date('2026-11-28T10:00:00');
    await fsp.utimes(f, t, t);
  }
  const dupFlow = normalizeFlow({
    nodes: [
      { id: 'c2', type: 'folder', name: '卡', path: CARD, parentId: null },
      {
        id: 'd2', type: 'folder', name: '重名测试', path: path.join(OUT, 'dup'), parentId: 'c2',
        landing: { mode: 'date' }, filter: { mode: 'photo' }, action: 'copy',
      },
    ],
  });
  // 刚往卡上加过文件，缓存要清掉，否则看不到新的两个 DUP
  clearCardCache();
  const dupReport = await runFlow(dupFlow, { verify: true });
  const dup = dupReport[0];
  check(dup.conflicts === 1, `拦下 ${dup.conflicts} 个重名`, '期望 1');
  check(dup.failed.length === 1 && /重名/.test(dup.failed[0].error), '失败原因写清楚了',
    dup.failed[0] && dup.failed[0].error);
  const dupFiles = await listFiles(path.join(OUT, 'dup'));
  const dupCount = dupFiles.filter((f) => f.endsWith('DUP_0001.NEF')).length;
  check(dupCount === 1, `同名文件只落了一个`, `目录里 ${dupCount} 个`);

  /* ---------- 收尾 ---------- */
  const all = Date.now() - t0;
  console.log(`\n${fail === 0 ? '✓ 全部通过' : '✗ 有失败项'}  ${pass} 项通过${fail ? `，${fail} 项失败` : ''}，总耗时 ${(all / 1000).toFixed(1)}s`);

  if (keep) {
    console.log(`\n现场保留在 ${root}（--keep），自己看完记得删`);
  } else {
    await fsp.rm(root, { recursive: true, force: true });
    console.log(`已清理 ${root}`);
  }

  if (fail) process.exitCode = 1;
}

main().catch(async (err) => {
  console.error(`\n测试中断：${err.message}`);
  try {
    await fsp.rm(root, { recursive: true, force: true });
    console.log(`已清理 ${root}`);
  } catch { /* ignore */ }
  process.exitCode = 1;
});
