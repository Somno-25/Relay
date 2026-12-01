'use strict';
/**
 * 自检：不依赖 Electron，直接跑核心模块。
 * 用法：node scripts/selftest.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const { makePng } = require('../src/core/icon');
const { createStore } = require('../src/core/store');
const { copyOne } = require('../src/core/copy');
const { volumeSerial } = require('../src/core/drives');
const { resolveRel, requiresDate } = require('../src/core/landing');
const { decideInterval, decideWatch, everyMsOf } = require('../src/core/scheduler');
const { normalizeFlow, edgeList, childrenOf } = require('../src/core/model');
const {
  collect, planEdge, countPending, transfer, pendingByNode, runFlow, uploadEdge,
  summarizeRun, worthRecording, pathConflict, setLedger,
} = require('../src/core/flow');
const { createLedger } = require('../src/core/ledger');
const immich = require('../src/core/immich');
const http = require('http');
const crypto = require('crypto');
const vm = require('vm');

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'photocopy-test-'));
  let pass = 0;

  // 1. 图标能生成合法的 PNG
  const png = makePng(16);
  assert.strictEqual(png.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG 签名错误');
  assert.ok(png.length > 100, 'PNG 太小，可能是空图');
  pass += 1;
  console.log(`✓ 图标生成  ${png.length} bytes`);

  // 2. 配置读写 + 原子写；空流程要能留住
  const store = createStore(path.join(tmp, 'data'));
  assert.strictEqual(store.getConfig().verify, true, '默认值未合并');
  store.saveConfig({ verify: false });
  assert.strictEqual(store.getConfig().verify, false);
  store.saveConfig({ verify: true });
  store.addHistory({ serial: 'AB12-CD34', fileCount: 3 });
  assert.strictEqual(store.getHistory()[0].serial, 'AB12-CD34');
  pass += 1;
  console.log('✓ 配置与历史读写');

  // nodes 为空是用户自己删光的，不是「还没有流程」；重启后不能再给人冒出一个来
  store.saveFlow({ version: 4, nodes: [] });
  assert.strictEqual(store.getFlow().nodes.length, 0, '删光节点后不应回到默认起点');
  pass += 1;
  console.log('✓ 空流程保持为空');

  // 文件写坏时不能默默覆盖：原件改名留档，程序用默认值继续，并且报出来
  const brokenDir = path.join(tmp, 'broken');
  const broken = createStore(brokenDir);
  fs.writeFileSync(path.join(brokenDir, 'flow.json'), '{ "nodes": [ 这句不是 JSON');
  const recovered = broken.getFlow();
  assert.strictEqual(recovered.nodes.length, 1, '读不出来时应回默认流程');
  assert.strictEqual(broken.corrupted.length, 1, '应记下这次损坏');
  const kept = fs.readdirSync(brokenDir).filter((f) => f.startsWith('flow.json.corrupt-'));
  assert.strictEqual(kept.length, 1, `坏文件应改名留档，实际目录里：${fs.readdirSync(brokenDir).join(' ')}`);
  assert.ok(fs.readFileSync(path.join(brokenDir, kept[0]), 'utf8').includes('这句不是 JSON'), '留档内容应是原文');
  pass += 1;
  console.log(`✓ 坏文件留档  ${kept[0]}`);

  // 3. 伪造一张卡：DCIM/100NIKON 下放几个文件。
  //    修改时间故意设成过去——既让日期分组可预期，也用来验证「拷贝保留 mtime」
  const card = path.join(tmp, 'CARD');
  const dcim = path.join(card, 'DCIM', '100NIKON');
  fs.mkdirSync(dcim, { recursive: true });
  const SHOT_AT = new Date('2026-11-20T08:00:00');
  const put = (name, size, fill) => {
    const file = path.join(dcim, name);
    fs.writeFileSync(file, Buffer.alloc(size, fill));
    fs.utimesSync(file, SHOT_AT, SHOT_AT);
    return file;
  };
  put('DSC_0001.NEF', 2048, 7);
  put('DSC_0002.NEF', 4096, 9);
  put('DSC_0001.MOV', 8192, 3);
  put('readme.txt', 64, 1); // 不是素材，不该被收进来

  const srcNode = { id: 'src', name: '卡', path: card, parentId: null };
  const out = path.join(tmp, 'out');
  const photoNode = {
    id: 'p', name: '01_RAW', path: path.join(out, '01_RAW'), parentId: 'src',
    landing: { mode: 'date' }, filter: { mode: 'photo' }, action: 'copy',
  };
  const videoNode = {
    id: 'v', name: '01_VIDEO', path: path.join(out, '01_VIDEO'), parentId: 'src',
    landing: { mode: 'date' }, filter: { mode: 'video' }, action: 'copy',
  };

  // 扫描走引擎真实路径：collect 认目录根下的 DCIM，planEdge 负责读日期、算落点
  const collected = await collect(srcNode);
  assert.strictEqual(collected.files.length, 3, `应识别 3 个素材，实际 ${collected.files.length}`);
  assert.strictEqual(collected.files.filter((f) => f.kind === 'photo').length, 2);
  assert.strictEqual(collected.files.filter((f) => f.kind === 'video').length, 1);
  assert.ok(
    collected.files.every((f) => /^100NIKON\\DSC_000[12]\.(NEF|MOV)$/.test(f.rel)),
    `相对路径应从 DCIM 算起：${collected.files.map((f) => f.rel).join(' | ')}`,
  );

  const photoPlan = await planEdge(srcNode, photoNode);
  const videoPlan = await planEdge(srcNode, videoNode);
  assert.strictEqual(photoPlan.files.length, 2, '照片支应规划 2 个');
  assert.strictEqual(videoPlan.files.length, 1, '视频支应规划 1 个');
  const dates = [...new Set([...photoPlan.files, ...videoPlan.files].map((f) => f.date))];
  assert.deepStrictEqual(dates, ['2026-11-20'], `没有 EXIF 时日期应回退到文件时间：${dates}`);
  pass += 1;
  console.log(`✓ 扫描分组  照片 2 / 视频 1，分 ${dates.length} 组（${dates[0]}）`);

  // 4. 拷到落点并校验
  const report = await transfer(srcNode, photoNode, { verify: true });
  const reportV = await transfer(srcNode, videoNode, { verify: true });

  assert.strictEqual(report.ok.length + reportV.ok.length, 3, `应拷成功 3 个，实际 ${report.ok.length + reportV.ok.length}`);
  assert.strictEqual(report.failed.length + reportV.failed.length, 0,
    `不应有失败：${JSON.stringify([...report.failed, ...reportV.failed])}`);
  pass += 1;

  // 路径形状：out/01_RAW/YYYY/YYYY-MM-DD/DSC_0001.NEF
  const date = photoPlan.files[0].date;
  const [y] = date.split('-');
  const expectPath = path.join(out, '01_RAW', y, date, 'DSC_0001.NEF');
  assert.ok(fs.existsSync(expectPath), `目标路径不对：${expectPath}`);
  assert.equal(fs.statSync(expectPath).size, 2048, '拷贝后大小不符');
  assert.ok(fs.existsSync(path.join(out, '01_VIDEO', y, date, 'DSC_0001.MOV')), '视频未落到 01_VIDEO');
  console.log(`✓ 拷贝并校验  ${expectPath.replace(tmp, '')}`);
  pass += 1;

  // 修改时间要跟源文件一致。以前这里写成了「现在」，拷完的 NEF 全变成当天
  const copied = fs.statSync(expectPath).mtimeMs;
  assert.ok(Math.abs(copied - SHOT_AT.getTime()) < 50,
    `拷贝应保留源文件的修改时间：源 ${SHOT_AT.toISOString()}，目标 ${new Date(copied).toISOString()}`);
  pass += 1;
  console.log(`✓ 保留修改时间  ${new Date(copied).toISOString()}`);

  // 5. 再跑一次应全部跳过
  const again = await transfer(srcNode, photoNode, { verify: true });
  const againV = await transfer(srcNode, videoNode, { verify: true });
  assert.strictEqual(again.skipped.length + againV.skipped.length, 3, '重复拷贝应全部跳过');
  pass += 1;
  console.log('✓ 重复拷贝全部跳过');

  // 6. 落点规则：每种预设都要算出预期路径
  const f = { src: 'DSC_0001.NEF', rel: '100NIKON\\DSC_0001.NEF', kind: 'photo', date: '2026-11-29' };
  const mov = { src: 'DSC_0002.MOV', rel: '100NIKON\\DSC_0002.MOV', kind: 'video', date: '2026-11-29' };
  const root = { src: 'DSC_0009.NEF', rel: 'DSC_0009.NEF', kind: 'photo', date: '2026-01-05' };

  const cases = [
    [{ mode: 'mirror' }, f, '100NIKON\\DSC_0001.NEF'],
    [{ mode: 'date' }, f, '2026\\2026-11-29\\DSC_0001.NEF'],
    [{ mode: 'dateFlat' }, f, '2026-11-29\\DSC_0001.NEF'],
    [{ mode: 'month' }, f, '2026\\2026-11\\DSC_0001.NEF'],
    [{ mode: 'kind' }, mov, '视频\\DSC_0002.MOV'],
    [{ mode: 'flat' }, f, 'DSC_0001.NEF'],
    [{ mode: 'custom', template: '{yyyy}\\{base}_{date}.{ext}' }, f, '2026\\DSC_0001_2026-11-29.NEF'],
  ];
  for (const [landing, file, want] of cases) {
    const got = resolveRel(file, landing);
    const normalized = want.split('\\').join(path.sep);
    assert.strictEqual(got, normalized, `${landing.mode} 落点错：期望 ${normalized}，实际 ${got}`);
  }

  // 日期只在规则需要时才读；flat 不该逼着去解析 EXIF
  assert.strictEqual(requiresDate({ mode: 'mirror' }), false);
  assert.strictEqual(requiresDate({ mode: 'flat' }), false);
  assert.strictEqual(requiresDate({ mode: 'date' }), true);

  // 占位符解析成空串时不能留下多余分隔符；.. 也不能穿出根目录；大写占位符与 requiresDate 保持一致
  assert.strictEqual(resolveRel(root, { mode: 'custom', template: '{dir}\\{name}' }), 'DSC_0009.NEF');
  assert.strictEqual(resolveRel(root, { mode: 'custom', template: '..\\..\\{name}' }), 'DSC_0009.NEF');
  assert.strictEqual(requiresDate({ mode: 'custom', template: '{YYYY}\\{name}' }), true);
  assert.strictEqual(resolveRel(root, { mode: 'custom', template: '{YYYY}\\{name}' }), `2026${path.sep}DSC_0009.NEF`);
  pass += 1;
  console.log(`✓ 落点规则  ${cases.length} 种预设 + 越界与大小写防护`);

  // 7. 老流程（线性链、没有 parentId）自动迁移成树，并补齐默认值
  const legacy = {
    nodes: [
      { type: 'card', name: 'SD 卡' },
      { type: 'folder', name: '01_RAW', path: out },
      { type: 'folder', name: '02_WORK', path: out },
    ],
  };
  normalizeFlow(legacy);
  assert.strictEqual(legacy.version, 4, '应标成新版本');
  assert.strictEqual(legacy.nodes[0].type, 'folder', '老的卡节点应降级成普通文件夹');
  assert.strictEqual(legacy.nodes[0].path, '', '降级后路径为空，等用户自己选目录');
  assert.strictEqual(legacy.nodes[0].parentId, null, '第一个节点应是根');
  assert.strictEqual(legacy.nodes[1].parentId, legacy.nodes[0].id, '第二个应接在第一个下面');
  assert.strictEqual(legacy.nodes[2].parentId, legacy.nodes[1].id, '第三个应接在第二个下面');
  assert.strictEqual(legacy.nodes[1].landing.mode, 'date', '卡之后应默认按日期');
  assert.strictEqual(legacy.nodes[2].landing.mode, 'mirror', '文件夹之后应默认保持结构');
  assert.strictEqual(legacy.nodes[2].filter.mode, 'all', '默认收全部');
  pass += 1;
  console.log('✓ 线性链自动迁移成树');

  // 8. 「全部平铺」把不同子目录的同名文件挤到一起时，必须报出来而不是悄悄覆盖
  const srcA = path.join(tmp, 'src', 'a');
  const srcB = path.join(tmp, 'src', 'b');
  fs.mkdirSync(srcA, { recursive: true });
  fs.mkdirSync(srcB, { recursive: true });
  fs.writeFileSync(path.join(srcA, 'DSC_0001.NEF'), Buffer.alloc(1000, 1));
  fs.writeFileSync(path.join(srcB, 'DSC_0001.NEF'), Buffer.alloc(2000, 2));

  const fromNode = { type: 'folder', name: 'src', path: path.join(tmp, 'src') };
  const toNode = { type: 'folder', name: 'dst', path: path.join(tmp, 'dst'), landing: { mode: 'flat' }, action: 'copy' };

  const plan = await countPending(fromNode, toNode);
  assert.strictEqual(plan.conflicts, 1, `应识别 1 处落点重名，实际 ${plan.conflicts}`);

  const clash = await transfer(fromNode, toNode, { verify: true, action: 'copy' });
  assert.strictEqual(clash.ok.length, 1, '重名时只应写进一个');
  assert.strictEqual(clash.failed.length, 1, '另一个应报错而不是覆盖');
  assert.ok(/重名/.test(clash.failed[0].error), `失败原因不对：${clash.failed[0].error}`);
  pass += 1;
  console.log(`✓ 落点重名拦住  写入 1，拦下 1（${clash.failed[0].error}）`);

  // 9. 分叉：同一个源按条件分成照片一支、视频一支
  const forkSrc = path.join(tmp, 'fork', 'src');
  fs.mkdirSync(forkSrc, { recursive: true });
  fs.writeFileSync(path.join(forkSrc, 'A.NEF'), Buffer.alloc(300, 1));
  fs.writeFileSync(path.join(forkSrc, 'B.NEF'), Buffer.alloc(310, 2));
  fs.writeFileSync(path.join(forkSrc, 'C.MOV'), Buffer.alloc(320, 3));

  const forkFlow = {
    nodes: [
      { id: 'root', type: 'folder', name: '素材', path: forkSrc, parentId: null },
      {
        id: 'p', type: 'folder', name: '照片支',
        path: path.join(tmp, 'fork', 'photo'), parentId: 'root',
        landing: { mode: 'mirror' }, filter: { mode: 'photo' }, action: 'copy',
      },
      {
        id: 'v', type: 'folder', name: '视频支',
        path: path.join(tmp, 'fork', 'video'), parentId: 'root',
        landing: { mode: 'mirror' }, filter: { mode: 'video' }, action: 'copy',
      },
    ],
  };
  normalizeFlow(forkFlow);

  assert.strictEqual(edgeList(forkFlow).length, 2, '一棵树应产生 2 条边');
  assert.strictEqual(childrenOf(forkFlow.nodes, 'root').length, 2, '根应有两个下游');

  const pend = await pendingByNode(forkFlow);
  assert.strictEqual(pend.p.total, 2, `照片支应收到 2 个，实际 ${pend.p.total}`);
  assert.strictEqual(pend.v.total, 1, `视频支应收到 1 个，实际 ${pend.v.total}`);
  assert.strictEqual(pend.p.filtered, 1, '照片支应挡下 1 个视频');

  await runFlow(forkFlow, { verify: true });
  const photoDir = fs.readdirSync(path.join(tmp, 'fork', 'photo')).sort();
  const videoDir = fs.readdirSync(path.join(tmp, 'fork', 'video')).sort();
  assert.deepStrictEqual(photoDir, ['A.NEF', 'B.NEF'], `照片支落点不对：${photoDir}`);
  assert.deepStrictEqual(videoDir, ['C.MOV'], `视频支落点不对：${videoDir}`);
  assert.strictEqual(fs.readdirSync(forkSrc).length, 3, '复制分叉后源应完好');
  pass += 1;
  console.log(`✓ 分叉分流  照片 ${photoDir.join(' ')} / 视频 ${videoDir.join(' ')}`);

  // 10. 分叉 + 移动：只有两支收的素材重叠时才会出事。
  //     照片走一边、视频走另一边，移动是安全的（这是最常见的用法）。
  const resetFork = () => {
    for (const d of ['photo', 'video']) {
      fs.rmSync(path.join(tmp, 'fork', d), { recursive: true, force: true });
      fs.mkdirSync(path.join(tmp, 'fork', d), { recursive: true });
    }
    fs.writeFileSync(path.join(forkSrc, 'A.NEF'), Buffer.alloc(300, 1));
    fs.writeFileSync(path.join(forkSrc, 'B.NEF'), Buffer.alloc(310, 2));
    fs.writeFileSync(path.join(forkSrc, 'C.MOV'), Buffer.alloc(320, 3));
  };

  resetFork();
  forkFlow.nodes[1].action = 'move';
  await runFlow(forkFlow, { verify: true });
  assert.ok(!fs.existsSync(path.join(forkSrc, 'A.NEF')), '移动之后源里不该还有 A.NEF');
  assert.ok(fs.existsSync(path.join(forkSrc, 'C.MOV')), '视频不该被照片支动到');
  assert.deepStrictEqual(fs.readdirSync(path.join(tmp, 'fork', 'photo')).sort(), ['A.NEF', 'B.NEF']);
  pass += 1;
  console.log('✓ 分叉 + 移动  照片支移走照片，视频支不受影响');

  // 10b. 两支都收照片时，移动会让先跑的那支把另一支的源抽走 → 必须拦住
  resetFork();
  forkFlow.nodes[1].action = 'move';
  forkFlow.nodes[2].filter = { mode: 'photo' };
  let guarded = null;
  try {
    await runFlow(forkFlow, { verify: true });
  } catch (err) {
    guarded = err;
  }
  assert.ok(guarded, '素材重叠 + 移动 应当报错');
  assert.ok(/只能复制/.test(guarded.message), `报错文案不对：${guarded.message}`);
  assert.strictEqual(fs.existsSync(path.join(forkSrc, 'A.NEF')), true, '报错时应一个字都没动');
  forkFlow.nodes[2].filter = { mode: 'video' };
  pass += 1;
  console.log('✓ 素材重叠时仍禁止「移动」');

  // 11. 历史条目：只记事实，空跑不记
  const runReports = [
    {
      from: '卡', to: '01_RAW', dir: 'E:////Photo////01_RAW',
      ok: ['A.NEF', 'B.NEF'], skipped: ['C.NEF'], failed: [{ name: 'D.NEF', error: '落点重名' }], bytes: 300,
    },
    {
      from: '01_RAW', to: 'Immich', dir: '', kind: 'immich',
      ok: ['A.NEF'], skipped: [], failed: [], duplicated: 2, bytes: 100,
    },
  ];
  const entry = summarizeRun(runReports, { trigger: 'watch', branch: '01_RAW', ms: 1234 });
  assert.strictEqual(entry.copied, 2, '复制数不对');
  assert.strictEqual(entry.uploaded, 1, '上传数不对');
  assert.strictEqual(entry.skipped, 1, '跳过数不对');
  assert.strictEqual(entry.failed, 1, '失败数不对');
  assert.strictEqual(entry.duplicated, 2, '图库已有数不对');
  assert.strictEqual(entry.bytes, 400, '字节数应该是各段之和');
  assert.strictEqual(entry.steps.length, 2, '每段都要留一行');
  assert.strictEqual(entry.steps[0].dir, 'E:////Photo////01_RAW', '落点目录要记下来');
  assert.strictEqual(entry.failures[0].name, 'D.NEF', '失败明细要留文件名');
  assert.strictEqual(entry.trigger, 'watch');
  assert.ok(worthRecording(entry), '动了文件就该记');

  const idle = summarizeRun([{ from: 'a', to: 'b', ok: [], skipped: ['x'], failed: [], bytes: 0 }]);
  assert.ok(!worthRecording(idle), '全跳过等于没干活，不该记——否则定时任务会把历史刷满');
  pass += 1;
  console.log(`✓ 历史记录  变动 ${entry.copied} 复制 / ${entry.uploaded} 上传 / ${entry.failed} 失败，空跑不记`);

  // 12. 自动执行的时机：这段逻辑平时看不见，出问题往往是几天后才发现
  const T = 1000 * 1000; // 随便一个时间原点
  const every15 = { run: { mode: 'interval', every: 900 } };

  const first = decideInterval(every15, 0, T);
  assert.strictEqual(first.run, false, '刚打开应用不该立刻跑一次');
  assert.strictEqual(first.nextAt, T + 900000, '首次应只上弦，排到 15 分钟后');

  const early = decideInterval(every15, T + 900000, T + 1000);
  assert.strictEqual(early.run, false, '没到点不该跑');
  assert.strictEqual(early.nextAt, T + 900000, '没到点不该改时间点');

  const due = decideInterval(every15, T, T + 1);
  assert.strictEqual(due.run, true, '到点应执行');
  assert.strictEqual(due.nextAt, T + 1 + 900000, '执行后从当前时刻重新排期');

  // 机器睡了三天：不该攒出「补跑三次」，只跑一次然后重新排
  const afterSleep = decideInterval(every15, T - 3 * 86400000, T);
  assert.strictEqual(afterSleep.run, true);
  assert.strictEqual(afterSleep.nextAt, T + 900000, '挂机期间不补跑');

  assert.strictEqual(everyMsOf({ run: { every: 1 } }), 5000, '间隔下限应兜住 5 秒');
  assert.strictEqual(everyMsOf({ run: {} }), 900000, '没设置时按 15 分钟');
  assert.strictEqual(everyMsOf({ run: { every: 0 } }), 900000, '填 0 当没设置');

  // 跟随：第一次就查（用户刚设完想立刻看到效果），之后按检查间隔
  assert.strictEqual(decideWatch(0, T, 60000).run, true, '跟随模式首次应立刻检查');
  assert.strictEqual(decideWatch(T + 60000, T, 60000).run, false, '没到检查点不该查');
  pass += 1;
  console.log('✓ 自动执行时机  首次上弦 / 到点执行 / 挂机不补跑 / 间隔有下限');

  // 15. 目录嵌套 = 素材来源和落点滚雪球，计划阶段就要拦住
  const nestFrom = { id: 'nf', type: 'folder', name: '上游', path: path.join(tmp, 'nest-src'), parentId: null };
  const nestSame = { id: 'ns', type: 'folder', name: '同目录', path: nestFrom.path, parentId: 'nf' };
  const nestInside = { id: 'ni', type: 'folder', name: '里面', path: path.join(nestFrom.path, 'inside'), parentId: 'nf' };
  for (const [label, to] of [['同目录', nestSame], ['子目录', nestInside]]) {
    let err = null;
    try { await planEdge(nestFrom, to); } catch (e) { err = e; }
    assert.ok(err && err.code === 'PATH_CONFLICT', `${label}应被拦下，实际：${err ? err.code : '没有报错'}`);
  }
  assert.strictEqual(pathConflict('E:////A', 'E:////A////B'), 'inside', '子目录应判 inside');
  assert.strictEqual(pathConflict('E:////A////B', 'E:////A'), 'outside', '父目录应判 outside');
  assert.strictEqual(pathConflict('E:////A', 'E:////B'), null, '兄弟目录不冲突');
  assert.strictEqual(pathConflict('E:////A////', 'E:////A'), 'same', '尾斜杠应归一化');
  // 合法的边不受影响
  const okPlan = await planEdge(nestFrom, { id: 'nok', type: 'folder', name: '外面', path: path.join(tmp, 'nest-out'), parentId: 'nf' });
  assert.ok(okPlan.files.length === 0, '外部落点应正常规划');
  pass += 1;
  console.log('✓ 目录嵌套拦截  同目录 / 子目录 / 父目录，外部落点不受影响');

  // 16. 台账按服务器隔离：换服务器后台账失效，不会漏传
  const led = createLedger(path.join(tmp, 'ledger-server.json'));
  led.setUploaded(path.join(tmp, 'x.NEF'), 100, 1000, 'shaA', 'asset-1', 'https://old-server');
  assert.strictEqual(led.isUploaded(path.join(tmp, 'x.NEF'), 100, 1000, 'https://old-server'), true,
    '同一服务器应命中');
  assert.strictEqual(led.isUploaded(path.join(tmp, 'x.NEF'), 100, 1000, 'https://new-server'), false,
    '换了服务器必须视为没传过，否则照片会静默丢失');
  // checksum 记录同样按服务器隔离
  led.setChecksum(path.join(tmp, 'y.NEF'), 100, 1000, 'shaB', 'https://old-server');
  assert.strictEqual(led.get(path.join(tmp, 'y.NEF'), 100, 1000, 'https://new-server'), null,
    'checksum 记录也不该跨服务器命中');
  pass += 1;
  console.log('✓ 台账按服务器隔离  换服务器自动失效');

  /* ---------------- Immich ---------------- */

  // 12. 图库节点：没有落点、不能有下游、只能是复制语义
  const withImmich = normalizeFlow({
    nodes: [
      { id: 'c', type: 'folder', name: '素材', path: out },
      { id: 'f', type: 'folder', name: '01_RAW', path: out, parentId: 'c' },
      { id: 'i', type: 'immich', name: 'Immich', parentId: 'f', landing: { mode: 'date', template: '' } },
      { id: 'x', type: 'folder', name: '03_OUT', path: out, parentId: 'i' },
    ],
  });
  const imNode = withImmich.nodes.find((n) => n.id === 'i');
  assert.strictEqual(imNode.landing, undefined, '图库节点不该带落点规则');
  assert.strictEqual(imNode.path, '', '图库节点没有本地路径');
  assert.strictEqual(imNode.action, 'copy', '图库节点只能是复制语义');
  assert.ok(imNode.immich && typeof imNode.immich.server === 'string', '应补出 immich 配置对象');
  const imEdges = edgeList(withImmich);
  assert.ok(!imEdges.some((e) => e.from.id === 'i'), '图库是终点，不能有下游边');
  pass += 1;
  console.log('✓ 图库节点没有落点、不能有下游');

  // 13. 上传链路：起一个假 Immich，把查重和 multipart 都真跑一遍
  const fake = await startFakeImmich();
  const srcDir = path.join(tmp, 'upload-src');
  fs.mkdirSync(srcDir, { recursive: true });
  const made = [
    ['A.NEF', Buffer.alloc(4096, 0x41)],
    ['B.NEF', Buffer.alloc(2048, 0x42)],
    ['C.MOV', Buffer.alloc(1024, 0x43)],
  ];
  for (const [name, buf] of made) fs.writeFileSync(path.join(srcDir, name), buf);
  // 和 A.NEF 内容完全相同、只有文件名不同：上游有副本的情形
  fs.writeFileSync(path.join(srcDir, 'A-副本.NEF'), Buffer.alloc(4096, 0x41));

  const upFrom = { id: 'f', type: 'folder', name: '01_RAW', path: srcDir };
  const upTo = {
    id: 'i',
    type: 'immich',
    name: 'Immich',
    parentId: 'f',
    filter: { mode: 'all', ext: '' },
    immich: { server: `http://127.0.0.1:${fake.port}`, apiKey: 'API_test' },
  };

  setLedger(createLedger(path.join(tmp, 'ledger-a.json')));
  const up1 = await uploadEdge(upFrom, upTo, {});
  assert.strictEqual(up1.failed.length, 0, `不该有失败：${JSON.stringify(up1.failed)}`);
  assert.strictEqual(up1.ok.length, 3, '三个不同内容应上传');
  assert.strictEqual(up1.duplicated, 1, '内容相同的副本应在批内就去重，不该白传一遍');
  assert.strictEqual(fake.state.uploads.length, 3, '服务端应只收到三次上传');

  // multipart 字段名和校验头都要对，否则 Immich 会 400
  // 别写死 uploads[0]：目录顺序不保证，而且先撞上「A-副本」时正本会被批内去重跳过，
  // 所以按内容找那条 0x41 的上传
  const probe = fake.state.uploads.find((u) => u.body.includes('A'.repeat(256)));
  assert.ok(probe, '应收到 A 内容的上传');
  assert.ok(/multipart\/form-data; boundary=/.test(probe.contentType), 'Content-Type 缺 boundary');
  for (const field of ['name="assetData"; filename="', 'name="deviceAssetId"', 'name="deviceId"', 'name="fileCreatedAt"', 'name="fileModifiedAt"']) {
    assert.ok(probe.body.includes(field), `multipart 缺字段 ${field}`);
  }
  assert.ok(probe.checksum, '应带 x-immich-checksum');
  // 声明了长度才不会走 chunked，而且长度算错会让服务端要么提前截断要么干等
  assert.ok(probe.contentLength > 0, '应声明 Content-Length');
  assert.strictEqual(probe.contentLength, probe.bodyLength,
    `Content-Length 与实际字节数不符：声明 ${probe.contentLength}，实收 ${probe.bodyLength}`);
  assert.ok(probe.body.includes('A'.repeat(64)), '文件内容没有完整进入 body');

  // 第二次：台账命中，不该再碰网络（副本也一起记了账）
  const beforeSecond = fake.state.uploads.length;
  const up2 = await uploadEdge(upFrom, upTo, {});
  assert.strictEqual(up2.ok.length, 0, '台账命中后不该再上传');
  assert.strictEqual(up2.skipped.length, 4, '四个文件都该跳过（含副本）');
  assert.strictEqual(fake.state.uploads.length, beforeSecond, '第二次不该有网络上传');

  // 第三次：换一份空台账，靠服务端 checksum 判重
  setLedger(createLedger(path.join(tmp, 'ledger-b.json')));
  const up3 = await uploadEdge(upFrom, upTo, {});
  assert.strictEqual(up3.ok.length, 0, '服务端说重复就不该传');
  assert.strictEqual(up3.duplicated, 4, '三个判重 + 一个批内副本');
  assert.strictEqual(fake.state.uploads.length, beforeSecond, '判重之后不该再传');
  pass += 1;
  console.log('✓ 上传链路  multipart 字段齐全，台账 / 批内副本 / 服务端 checksum 三级判重');

  // 14. 没填服务器要给出明确错误，而不是静默跳过
  setLedger(null);
  let noServer = '';
  try {
    await uploadEdge(upFrom, { ...upTo, immich: { server: '', apiKey: '' } }, {});
  } catch (err) {
    noServer = err.message;
  }
  assert.ok(/服务器|API Key/.test(noServer), '缺配置应抛错');
  pass += 1;
  console.log('✓ 图库没配置时明确报错');

  // 17. Immich 待办统计（countImmichPending / pendingByNode）+ 协议头归一化 + 无 assetId 也能命中台账
  const imLedger = createLedger(path.join(tmp, 'ledger-pending.json'));
  setLedger(imLedger);
  const imPendingFlow = normalizeFlow({
    nodes: [
      { id: 'f', type: 'folder', name: '01_RAW', path: srcDir, parentId: null },
      {
        id: 'i', type: 'immich', name: 'Immich', parentId: 'f',
        filter: { mode: 'all', ext: '' },
        immich: { server: `127.0.0.1:${fake.port}`, apiKey: 'API_test' },
      },
    ],
  });
  const pBefore = await pendingByNode(imPendingFlow);
  assert.ok(pBefore.i && !pBefore.i.error, `Immich 待办统计不应报错：${pBefore.i && pBefore.i.error}`);
  assert.strictEqual(pBefore.i.pending, 4, `上传前应有 4 个待上传，实际 ${pBefore.i.pending}`);
  // 写入带 http:// 的服务器且 assetId 为空（模拟 201 空 body），无协议头的配置也应命中同一台账
  const aPath = path.join(srcDir, 'A.NEF');
  const aStat = fs.statSync(aPath);
  imLedger.setUploaded(aPath, aStat.size, aStat.mtimeMs, 'sha-a', '', `http://127.0.0.1:${fake.port}/`);
  const pAfter = await pendingByNode(imPendingFlow);
  assert.strictEqual(pAfter.i.pending, 3, `命中台账后应剩 3 个待上传，实际 ${pAfter.i.pending}`);
  // 文件被改写后 setChecksum 不得继承旧版本的 uploaded/assetId
  imLedger.setChecksum(aPath, aStat.size + 1, aStat.mtimeMs + 1000, 'sha-new', `http://127.0.0.1:${fake.port}`);
  assert.strictEqual(imLedger.isUploaded(aPath, aStat.size + 1, aStat.mtimeMs + 1000, `127.0.0.1:${fake.port}`), false,
    '文件变更后 setChecksum 不应继承旧的已上传标记');
  pass += 1;
  console.log('✓ Immich 待办统计  协议头归一化 / 空 assetId 命中 / 改写失效');

  // 18. 鉴权失败（401）时 bulkCheck 直接中止，不该对所有文件逐个重试上传
  setLedger(null);
  const beforeAuthFail = fake.state.uploads.length;
  let authErr = null;
  try {
    await uploadEdge(upFrom, { ...upTo, immich: { server: `http://127.0.0.1:${fake.port}`, apiKey: 'BAD_KEY' } }, {});
  } catch (err) {
    authErr = err;
  }
  assert.ok(authErr && authErr.status === 401, `无效 Key 应直接 401 中止，实际：${authErr && authErr.message}`);
  assert.strictEqual(fake.state.uploads.length, beforeAuthFail, '401 后不应继续逐个发起上传');
  pass += 1;
  console.log('✓ Immich 鉴权失败直接中止，不雪崩重试');

  // 19. runFlow 取消信号透传：中途取消应停止当前边并跳过后续边
  const cancelRoot = path.join(tmp, 'cancel');
  const cSrc = path.join(cancelRoot, 'src');
  const cMid = path.join(cancelRoot, 'mid');
  const cEnd = path.join(cancelRoot, 'end');
  fs.mkdirSync(cSrc, { recursive: true });
  for (let i = 1; i <= 4; i += 1) fs.writeFileSync(path.join(cSrc, `C_${i}.NEF`), Buffer.alloc(1024, i));
  const cancelFlow = normalizeFlow({
    nodes: [
      { id: 'c1', type: 'folder', name: '源', path: cSrc, parentId: null },
      { id: 'c2', type: 'folder', name: '中转', path: cMid, parentId: 'c1', landing: { mode: 'mirror' } },
      { id: 'c3', type: 'folder', name: '终点', path: cEnd, parentId: 'c2', landing: { mode: 'mirror' } },
    ],
  });
  let copiedSoFar = 0;
  let shouldCancel = false;
  const cReports = await runFlow(cancelFlow, {
    verify: false,
    isCancelled: () => shouldCancel,
    onProgress: (p) => {
      if (p.phase === 'copy' && p.index >= 1) {
        copiedSoFar = p.index;
        shouldCancel = true;
      }
    },
  });
  assert.strictEqual(cReports.length, 1, `取消后应跳过后续边，实际跑了 ${cReports.length} 条边`);
  assert.strictEqual(cReports[0].cancelled, true, '第一条边应标记为 cancelled');
  assert.ok(cReports[0].ok.length < 4 && copiedSoFar >= 1, `应只拷部分文件就停，实际拷了 ${cReports[0].ok.length}`);
  assert.strictEqual(fs.existsSync(cEnd), false, '下游边不应被执行');
  pass += 1;
  console.log(`✓ 流转取消生效  拷 ${cReports[0].ok.length}/4 即停并跳过后续边`);

  // 20. 多跳目录嵌套拦截（A → B → C 且 C 在 A 里面）
  const hopFlow = normalizeFlow({
    nodes: [
      { id: 'h1', type: 'folder', name: 'A', path: path.join(tmp, 'hopA'), parentId: null },
      { id: 'h2', type: 'folder', name: 'B', path: path.join(tmp, 'hopB'), parentId: 'h1' },
      { id: 'h3', type: 'folder', name: 'C', path: path.join(tmp, 'hopA', 'nestedC'), parentId: 'h2' },
    ],
  });
  let hopErr = null;
  try { await runFlow(hopFlow, { verify: false }); } catch (e) { hopErr = e; }
  assert.ok(hopErr && hopErr.code === 'PATH_CONFLICT', `多跳目录嵌套应报 PATH_CONFLICT，实际：${hopErr && hopErr.code}`);
  pass += 1;
  console.log('✓ 多跳目录嵌套提前拦截');

  // 21. copyOne 失败应自动清理残留 .part 文件；不校验时也应正常拷贝
  const partDst = path.join(tmp, 'part-check', 'missing.NEF');
  let copyErr = null;
  try {
    await copyOne({ src: path.join(tmp, 'does-not-exist.NEF'), dst: partDst, verify: true });
  } catch (e) { copyErr = e; }
  assert.ok(copyErr, '源文件不存在应报错');
  assert.strictEqual(fs.existsSync(`${partDst}.part`), false, '拷贝失败后不应残留 .part 文件');
  const fastDst = path.join(tmp, 'part-check', 'fast.NEF');
  await copyOne({ src: path.join(srcDir, 'A.NEF'), dst: fastDst, verify: false });
  assert.strictEqual(fs.statSync(fastDst).size, 4096, '关闭校验时应正常完成拷贝');
  pass += 1;
  console.log('✓ 拷贝异常清理 .part + 关闭校验直拷');

  // 22. Windows 卷序列号解析（cmd /d /c vol）
  if (process.platform === 'win32') {
    const ser = await volumeSerial('C:');
    assert.ok(/^[0-9A-F]{4}-[0-9A-F]{4}$/.test(ser), `C: 卷序列号应符合 XXXX-XXXX，实际：${ser}`);
    pass += 1;
    console.log(`✓ Windows 卷序列号  C: → ${ser}`);
  }

  // 23. 渲染层核心逻辑：拉线防环方向 / 多起点编辑不串根 / 删除可撤销
  await testRendererLogic();
  pass += 1;
  console.log('✓ 渲染层逻辑  拉线防环方向 / 多起点编辑保留根 / 删除与撤销');

  fake.server.close();
  if (fake.server.closeAllConnections) fake.server.closeAllConnections();

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n全部 ${pass} 项通过`);
}
/**
 * 在极简 DOM 桩的 vm 沙箱里跑真实渲染层脚本，
 * 守住最容易回归的三条交互边界：拉线成环方向、多起点编辑、节点删除撤销。
 */
async function testRendererLogic() {
  const dir = path.join(__dirname, '..', 'src', 'renderer');
  const makeEl = (id, tag = 'div') => ({
    id,
    tagName: tag.toUpperCase(),
    value: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    checked: false,
    type: 'text',
    className: '',
    children: [],
    classList: { toggle() {}, add() {}, remove() {} },
    appendChild(c) { this.children.push(c); return c; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    focus() {},
  });
  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id, id.startsWith('sel') ? 'select' : 'div'));
    return els.get(id);
  };
  const ctx = {
    assert,
    window: {
      addEventListener: () => {},
      api: {
        saveFlow: async (f) => JSON.parse(JSON.stringify(f)),
        checkPath: async () => ({ conflict: null }),
        canMove: async () => ({ blocker: null }),
        previewLanding: async () => ({ dest: '2026/2026-11-29/DSC_0001.NEF' }),
        listDrives: async () => [],
        getPending: async () => ({}),
      },
    },
    document: {
      getElementById: getEl,
      createElement: (tag) => makeEl('', tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      body: { classList: { remove() {}, add() {} } },
    },
    console, setTimeout, clearTimeout, Math, Date, Object, Array, Set, Map, Number, String, JSON,
  };
  vm.createContext(ctx);
  for (const f of ['state.js', 'interact.js', 'data.js', 'dialogs.js']) {
    vm.runInContext(fs.readFileSync(path.join(dir, f), 'utf8'), ctx, { filename: f });
  }
  await vm.runInContext(`(async () => {
    render = () => {};
    refresh = async () => {};

    state.flow = {
      nodes: [
        { id: 'A', type: 'folder', name: 'A', path: 'D:\\\\A', parentId: null, action: 'copy', landing: { mode: 'date', template: '' }, filter: { mode: 'all', ext: '' } },
        { id: 'B', type: 'folder', name: 'B', path: 'D:\\\\B', parentId: 'A', action: 'copy', landing: { mode: 'mirror', template: '' }, filter: { mode: 'all', ext: '' } },
        { id: 'C', type: 'folder', name: 'C', path: 'D:\\\\C', parentId: 'B', action: 'copy', landing: { mode: 'mirror', template: '' }, filter: { mode: 'all', ext: '' } },
        { id: 'I', type: 'immich', name: 'I', parentId: 'B', immich: { server: '', apiKey: '', insecure: false }, filter: { mode: 'all', ext: '' } },
        { id: 'R2', type: 'folder', name: 'R2', path: 'D:\\\\R2', parentId: null, action: 'copy', landing: { mode: 'date', template: '' }, filter: { mode: 'all', ext: '' } },
      ],
    };
    const [A, B, C, I, R2] = state.flow.nodes;

    // 1. 拉线防环方向：out 是 target.parentId = from.id，in 是 from.parentId = target.id
    assert.strictEqual(canConnect(C, 'out', A), false, 'C.out -> A 会成环，必须拦住');
    assert.strictEqual(canConnect(B, 'out', A), false, 'B.out -> A 会成环，必须拦住');
    assert.strictEqual(canConnect(A, 'out', C), true, 'A.out -> C 跳过 B 重挂合法，应放行');
    assert.strictEqual(canConnect(I, 'out', R2), false, 'Immich 不能通过 out 当上游');
    assert.strictEqual(canConnect(A, 'in', C), false, 'A.in -> C 会成环，必须拦住');
    assert.strictEqual(canConnect(C, 'in', A), true, 'C.in -> A 合法，应放行');
    assert.strictEqual(canConnect(R2, 'in', I), false, 'Immich 不能通过 in 当上游');

    // 2. 多起点场景下编辑起点卡片，必须保持 parentId === null
    openNodeDialog('A');
    assert.strictEqual($('selParent').value, '', '存在其它起点 R2 时，起点 A 的上游仍应为无');
    $('inpName').value = 'A-重命名';
    await saveNode();
    assert.strictEqual(nodeById('A').parentId, null, '保存起点 A 后不应被静默挂到 R2 下');
    assert.strictEqual(nodeById('A').name, 'A-重命名');

    // 3. 删除中间节点后可撤销并恢复原父子关系
    await removeNode('B');
    assert.strictEqual(nodeById('B'), null, 'B 应被删除');
    assert.strictEqual(nodeById('C').parentId, 'A', '删除 B 后 C 应暂挂到 A');
    assert.strictEqual($('btnUndoDel').hidden, false, '应显示撤销按钮');
    await undoDelete();
    assert.ok(nodeById('B'), '撤销后 B 应恢复');
    assert.strictEqual(nodeById('B').parentId, 'A', 'B 上游应恢复为 A');
    assert.strictEqual(nodeById('C').parentId, 'B', 'C 上游应恢复为 B');
  })()`, ctx);
}

/**
 * 一个够用的假 Immich：只实现上传链路会碰到的四个端点。
 * 用来验证 multipart 拼得对不对、查重真的省掉了网络请求。
 */
async function startFakeImmich() {
  const state = { uploads: [], checksums: new Set(), bulkCalls: 0, seq: 0 };

  const send = (res, obj, code = 200) => {
    const b = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': b.length });
    res.end(b);
  };

  const server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);

      if (url === '/api/server/about') return send(res, { version: '1.999.0' });
      if (url === '/api/users/me') return send(res, { name: 'tester', email: 't@example.com', isAdmin: true });

      if (url === '/api/assets/bulk-upload-check') {
        if (req.headers['x-api-key'] === 'BAD_KEY') return send(res, { message: 'Invalid API key' }, 401);
        state.bulkCalls += 1;
        let payload = { assets: [] };
        try {
          payload = JSON.parse(body.toString('utf8'));
        } catch {
          return send(res, { message: 'bad json' }, 400);
        }
        const results = (payload.assets || []).map((a) =>
          state.checksums.has(a.checksum)
            ? { id: a.id, action: 'reject', reason: 'duplicate', assetId: `dup-${a.id}` }
            : { id: a.id, action: 'accept' }
        );
        return send(res, { results });
      }

      if (url === '/api/assets' && req.method === 'POST') {
        const checksum = req.headers['x-immich-checksum'] || '';
        state.checksums.add(checksum);
        state.seq += 1;
        state.uploads.push({
          contentType: req.headers['content-type'] || '',
          checksum,
          contentLength: Number(req.headers['content-length']) || 0,
          // latin1 保留字节，方便直接做子串检查
          body: body.toString('latin1'),
          bodyLength: body.length,
        });
        return send(res, { id: `asset-${state.seq}`, status: 'created' }, 201);
      }

      send(res, { message: 'not found' }, 404);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, state, port: server.address().port };
}

main().catch((err) => {
  console.error('✗ 自检失败：', err.message);
  process.exit(1);
});
