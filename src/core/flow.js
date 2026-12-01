'use strict';
/**
 * 流转引擎。
 *
 * 模型只有两个概念：
 *   节点（node）= 一个文件夹（或一张卡）
 *   边（edge）  = 相邻节点之间的一次流转
 *
 * 「加一个节点就流转」的含义：节点按顺序串成链，上一位的产物自动流向下一节点。
 * 引擎的全部工作就是——沿着链，把上游有新、下游没有的文件搬过去。
 *
 * 每个节点自己带一条落点规则（landing），决定收进来的东西怎么摆。
 * 规则在 landing.js 里，这里只负责套用它。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const { copyOne } = require('./copy');
const { kindOf, shootDate, ymd } = require('./scan');

const { normalizeFlow, edgeList, childrenOf } = require('./model');
const { requiresDate, resolveRel } = require('./landing');
const { matches } = require('./filter');
const immich = require('./immich');

/** 上传台账由主进程注入，纯逻辑模块不自己碰磁盘 */
let ledger = null;
function setLedger(l) {
  ledger = l;
}

function isImmich(node) {
  return !!node && node.type === 'immich';
}

/* 一条边能收哪些「种类」。自定义扩展名算不出来，返回 null 表示不确定。 */
const KIND_SETS = {
  all: ['photo', 'video'],
  photo: ['photo'],
  video: ['video'],
};

function filterKinds(filter) {
  const mode = (filter && filter.mode) || 'all';
  if (mode === 'custom') return null;
  return KIND_SETS[mode] || KIND_SETS.all;
}

function kindsOverlap(a, b) {
  if (!a || !b) return true; // 有一个不确定就按重叠算，宁可保守
  return a.some((k) => b.includes(k));
}

/**
 * 分叉下的「移动」会不会出事。
 *
 * 原来的规则是「上游有多个下游就一律禁止移动」，太粗：照片走一边、视频走另一边时，
 * 两边碰的根本不是同一批文件，移动是安全的。真正危险的是两个分支收的素材有重叠——
 * 先跑的那支把源移走了，后跑的那支就什么也找不到。
 * 返回发生冲突的那个兄弟节点，没有冲突返回 null。
 */
function moveConflict(flow, to, from) {
  const kids = childrenOf(flow.nodes, from.id);
  if (kids.length < 2) return null;
  const mine = filterKinds(to.filter);
  for (const sib of kids) {
    if (sib.id === to.id) continue;
    if (kindsOverlap(mine, filterKinds(sib.filter))) return sib;
  }
  return null;
}

/**
 * 界面上问「这一路能不能选移动」。
 *
 * draft 是弹窗里还没保存的值——用户可能刚改了上游或条件，
 * 得按他改完的样子判断，不能拿磁盘上那份旧数据回答。
 */
function moveBlockers(flow, nodeId, draft = {}) {
  const f = normalizeFlow(flow);
  const node = f.nodes.find((n) => n.id === nodeId);
  if (!node) return null;

  const parentId = 'parentId' in draft ? draft.parentId : node.parentId;
  if (!parentId) return null;

  const sibs = childrenOf(f.nodes, parentId).filter((n) => n.id !== nodeId);
  if (!sibs.length) return null;

  const mine = filterKinds(draft.filter || node.filter);
  for (const sib of sibs) {
    if (kindsOverlap(mine, filterKinds(sib.filter))) return sib;
  }
  return null;
}

/**
 * 从某个节点往上一直追到根，返回这条链上的节点 id。
 * 给「只跑这一支」用：单独点一个末端节点时，只需要跑通往它的那几段。
 */
function chainIds(nodes, targetId) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const ids = new Set();
  let cur = byId.get(targetId);
  let guard = 0;
  while (cur && guard <= nodes.length) {
    ids.add(cur.id);
    cur = cur.parentId ? byId.get(cur.parentId) : null;
    guard += 1;
  }
  return ids;
}

async function walk(root, dir, out, relBase) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'System Volume Information' || e.name === '$RECYCLE.BIN') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      await walk(root, full, out, relBase);
    } else if (e.isFile()) {
      if (!kindOf(e.name)) continue;
      let st;
      try {
        st = await fsp.stat(full);
      } catch {
        continue;
      }
      out.push({ src: full, rel: path.relative(relBase, full), size: st.size, mtimeMs: st.mtimeMs });
    }
  }
}

/* ---------- 目录扫描的短缓存：分叉后多条边共用同一次扫描 ---------- */

const dirCache = new Map();

function clearCardCache() {
  dirCache.clear();
}

/** 限量并发地跑一批异步任务。磁盘扛不住无上限并发，但串行又太浪费 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) || 1 }, async () => {
    for (;;) {
      const idx = next;
      next += 1;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * 收集某节点的全部素材，统一成 { src, rel, size, kind } —— rel 是它在源里的原始相对路径。
 *
 * 相机卡不再是独立类型：任何目录，只要根下有 DCIM，就按卡来扫，
 * 相对路径从 DCIM 算起（否则目标目录里会凭空多一层 DCIM\100NIKON）。
 * 这样「卡」和「文件夹」走的是同一条代码路径，落点规则也完全一致。
 */
async function collect(node) {
  if (!node.path) {
    const err = new Error(`节点「${node.name}」还没设置文件夹`);
    err.code = 'NO_PATH';
    throw err;
  }

  const hit = dirCache.get(node.path);
  if (hit && hit.value && Date.now() - hit.at < 15000) return hit.value;
  // 分叉的几条边会同时来问同一个上游目录，让它们等同一份结果，而不是各扫一遍
  if (hit && hit.promise) return hit.promise;

  const job = (async () => {
    let base = node.path;
    try {
      const st = await fsp.stat(path.join(node.path, 'DCIM'));
      if (st.isDirectory()) base = path.join(node.path, 'DCIM');
    } catch { /* 不是相机卡，就从目录本身算 */ }

    const out = [];
    await walk(base, base, out, base);
    return { drive: '', files: out.map((f) => ({ ...f, kind: kindOf(f.src) })) };
  })();

  dirCache.set(node.path, { promise: job });
  try {
    const value = await job;
    dirCache.set(node.path, { at: Date.now(), value });
    return value;
  } catch (err) {
    dirCache.delete(node.path);
    throw err;
  }
}

/* ---------- 拍摄日期（按需读取，读过的记住） ---------- */

const dateCache = new Map();

async function dateOf(f) {
  if (f.date) return f.date;
  const key = `${f.src}|${f.size}|${f.mtimeMs || 0}`;
  const hit = dateCache.get(key);
  if (hit) return hit;
  const d = await shootDate(f.src, { mtime: new Date(f.mtimeMs || Date.now()) });
  const s = ymd(d);
  if (dateCache.size > 60000) dateCache.clear();
  dateCache.set(key, s);
  return s;
}

/** 只有规则用得上日期时才去读 EXIF，别让「保持结构」白白读几万个文件 */
async function fillDates(files) {
  const todo = files.filter((f) => !f.date);
  if (!todo.length) return;
  let i = 0;
  const worker = async () => {
    while (i < todo.length) {
      const f = todo[i];
      i += 1;
      f.date = await dateOf(f);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, todo.length) }, worker));
}

/* ---------- 一条边的计划 ---------- */

/**
 * 算出一条边要搬哪些文件、每个文件落在哪。
 * 先按下游节点的「收哪些」筛一遍，再套「放成什么样」。
 * countPending 和 transfer 都用它，保证「预览的数字」和「实际搬的」是同一份计划。
 *
 * Immich 节点没有落点（它不写本地目录），所以只做筛选，不算 dest。
 */
/**
 * 上下游目录相同或互为父子 = 拷贝会写进自己的素材来源里：
 * 文件数每轮翻倍，还会被当成新素材滚雪球。谁都不该建出这种流程。
 * 返回冲突描述：'same' / 'inside'（b 在 a 里）/ 'outside'（a 在 b 里），无冲突为 null。
 */
function pathConflict(a, b) {
  const norm = (p) => {
    if (!p) return '';
    let s = path.resolve(String(p)).toLowerCase().replace(/[\\/]+$/, '');
    return /^[a-z]:$/.test(s) ? s + '\\' : s;
  };
  const A = norm(a);
  const B = norm(b);
  if (!A || !B) return null;
  if (A === B) return 'same';
  const sep = path.sep;
  if (B.startsWith(A + sep) || A.startsWith(B + sep)) {
    return A.length < B.length ? 'inside' : 'outside';
  }
  return null;
}

async function planEdge(from, to) {
  const remote = isImmich(to);

  if (!remote && !to.path) {
    const err = new Error(`节点「${to.name}」还没设置文件夹`);
    err.code = 'NO_PATH';
    throw err;
  }
  if (!remote && from.path) {
    const rel = pathConflict(from.path, to.path);
    if (rel) {
      const err = new Error(rel === 'same'
        ? `「${from.name}」和「${to.name}」是同一个文件夹——把素材拷回它自己会滚雪球`
        : rel === 'inside'
          ? `「${to.name}」在「${from.name}」里面——拷进去的文件会被当成新素材，一轮一轮翻倍`
          : `「${from.name}」在「${to.name}」里面——同理，素材来源和落点嵌套会滚雪球`);
      err.code = 'PATH_CONFLICT';
      throw err;
    }
  }

  const collected = await collect(from);
  const kept = collected.files.filter((f) => matches(f, to.filter));
  if (!remote && requiresDate(to.landing)) await fillDates(kept);

  const base = {
    landing: remote ? null : to.landing,
    filter: to.filter,
    conflicts: [],
    // 上游有多少个文件被这一支的条件挡在外面
    filtered: collected.files.length - kept.length,
    upstream: collected.files.length,
  };

  if (remote) {
    return { ...base, files: kept.map((f) => ({ ...f })) };
  }

  const seen = new Map();
  const conflicts = [];
  const planned = kept.map((f) => {
    const dest = resolveRel(f, to.landing);
    const key = dest.toLowerCase();
    if (seen.has(key)) {
      const prev = seen.get(key);
      if (prev.src !== f.src) conflicts.push({ dest, kept: prev.rel, dropped: f.rel });
    } else {
      seen.set(key, { src: f.src, rel: f.rel });
    }
    return { ...f, dest };
  });

  return { ...base, conflicts, files: planned };
}

/** 只数一下有多少待流转，不动文件 */
async function countPending(from, to) {
  if (isImmich(to)) return countImmichPending(from, to);

  const { files, conflicts, filtered, upstream } = await planEdge(from, to);
  let pending = 0;
  let bytes = 0;
  // 一次拍摄动辄几千个文件，逐个 stat 串行下去就是几秒
  await mapLimit(files, 24, async (f) => {
    const st = await fsp.stat(path.join(to.path, f.dest)).catch(() => null);
    if (!st || st.size !== f.size) {
      pending += 1;
      bytes += f.size;
    }
  });
  return {
    total: files.length,
    pending,
    bytes,
    conflicts: conflicts.length,
    filtered,
    upstream,
    sample: files[0] ? files[0].dest : '',
  };
}

/* ---------- Immich：待上传统计与上传 ---------- */

/**
 * 上传节点的待办数。
 * 只查本地台账，不连服务器 —— 界面每次刷新都打一轮网络请求是不能接受的。
 * 台账漏判的（比如别处也传过）由上传前的 bulk-check 兜住，不会重复传。
 */
async function countImmichPending(from, to) {
  const cfg = to.immich || {};
  const { files, filtered, upstream } = await planEdge(from, to);
  let pending = 0;
  let bytes = 0;
  for (const f of files) {
    if (ledger && ledger.isUploaded(f.src, f.size, f.mtimeMs, cfg.server)) continue;
    pending += 1;
    bytes += f.size;
  }
  return {
    total: files.length,
    pending,
    bytes,
    conflicts: 0,
    filtered,
    upstream,
    sample: files[0] ? files[0].rel : '',
  };
}

/** 上传时要给 Immich 一个拍摄时间，读过的记住，别每张都重新解 EXIF */
const fullDateCache = new Map();
async function dateTimeOf(f) {
  const key = `${f.src}|${f.size}|${f.mtimeMs || 0}`;
  const hit = fullDateCache.get(key);
  if (hit) return hit;
  const d = await shootDate(f.src, { mtime: new Date(f.mtimeMs || Date.now()) });
  if (fullDateCache.size > 20000) fullDateCache.clear();
  fullDateCache.set(key, d);
  return d;
}

/**
 * 一条边的上传。
 *
 * 分三步，任何一步失败都记进 failed，不中断整批：
 *   1. 算 SHA1（台账命中就跳过读盘）
 *   2. bulk-check 问服务端哪些已经有了
 *   3. 只传缺的
 */
async function uploadEdge(from, to, opts = {}) {
  const { onProgress } = opts;
  const cfg = to.immich || {};
  const { files } = await planEdge(from, to);

  const report = {
    from: from.name,
    to: to.name,
    dir: '',
    kind: 'immich',
    ok: [],
    skipped: [],
    failed: [],
    duplicated: 0,
    bytes: 0,
  };

  if (!cfg.server || !cfg.apiKey) {
    const err = new Error(`节点「${to.name}」还没配置 Immich 服务器或 API Key`);
    err.code = 'NO_IMMICH';
    throw err;
  }

  // 台账先筛掉确定传过的
  const todo = [];
  for (const f of files) {
    if (ledger && ledger.isUploaded(f.src, f.size, f.mtimeMs, cfg.server)) {
      report.skipped.push(f.rel);
    } else {
      todo.push(f);
    }
  }

  if (!todo.length) {
    if (onProgress) {
      onProgress({ phase: 'done', kind: 'immich', from: from.name, to: to.name, bytesDone: 0, bytesTotal: 0 });
    }
    return report;
  }

  /* 1. SHA1 —— 3 路并发，读盘是瓶颈但不是唯一瓶颈 */
  let hashIdx = 0;
  const hashed = [];
  const hashWorker = async () => {
    while (hashIdx < todo.length) {
      if (opts.isCancelled && opts.isCancelled()) {
        report.cancelled = true;
        return;
      }
      const f = todo[hashIdx];
      hashIdx += 1;
      const cached = ledger && ledger.get(f.src, f.size, f.mtimeMs, cfg.server);
      let sum = cached && cached.sha1;
      if (!sum) {
        try {
          sum = await immich.sha1File(f.src);
        } catch (err) {
          report.failed.push({ name: f.rel, error: `读取失败：${err.message}` });
          continue;
        }
        if (ledger) ledger.setChecksum(f.src, f.size, f.mtimeMs, sum, cfg.server);
      }
      f.sha1 = sum;
      hashed.push(f);
      if (onProgress) {
        onProgress({
          phase: 'hash',
          kind: 'immich',
          from: from.name,
          to: to.name,
          index: hashed.length,
          total: todo.length,
          current: path.basename(f.src),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, todo.length) }, hashWorker));

  if (report.cancelled || (opts.isCancelled && opts.isCancelled())) {
    report.cancelled = true;
    if (onProgress) {
      onProgress({ phase: 'done', kind: 'immich', from: from.name, to: to.name, bytesDone: 0, bytesTotal: 0 });
    }
    return report;
  }

  if (!hashed.length) {
    if (onProgress) {
      onProgress({ phase: 'done', kind: 'immich', from: from.name, to: to.name, bytesDone: 0, bytesTotal: 0 });
    }
    return report;
  }

  /*
   * 1.5 同一批里内容相同的只留一份。
   * 上游有副本时（同一张照片放在两个目录、或者重复导入过），
   * bulk-check 对两份都还查不到——因为那时都还没传上去。
   * 不在这里拦，就要白传一遍几十 MB，最后才被服务端判成 duplicate。
   */
  const byChecksum = new Map();
  const uniqueList = [];
  for (const f of hashed) {
    const list = byChecksum.get(f.sha1);
    if (list) {
      list.push(f);
      report.skipped.push(f.rel);
      report.duplicated += 1;
    } else {
      byChecksum.set(f.sha1, [f]);
      uniqueList.push(f);
    }
  }

  /* 2. 问服务端：这些 checksum 里哪些已经有了 */
  let verdict;
  try {
    verdict = await immich.bulkCheck({
      server: cfg.server,
      apiKey: cfg.apiKey,
      items: uniqueList.map((f, i) => ({ id: String(i), checksum: f.sha1 })),
      insecure: !!cfg.insecure,
    });
  } catch (err) {
    // 鉴权失败、证书错误、服务器连不上属于确定性故障：直接中止，别对几百个文件逐一撞墙
    if (
      err.status === 401
      || err.status === 403
      || err.selfSigned
      || err.code === 'ECONNREFUSED'
      || err.code === 'ENOTFOUND'
      || err.code === 'EHOSTUNREACH'
    ) {
      throw err;
    }
    // 其余（如旧版接口不兼容）退化成「全部上传」，让 Immich 自己的 checksum 兜底
    verdict = new Map();
  }

  const toUpload = [];
  for (const f of uniqueList) {
    const v = verdict.get(f.sha1);
    if (v && v.action === 'reject') {
      if (v.reason === 'duplicate') {
        report.skipped.push(f.rel);
        report.duplicated += 1;
        // 内容相同的副本一起记账，下次不用再问
        for (const twin of byChecksum.get(f.sha1) || [f]) {
          if (ledger) ledger.setUploaded(twin.src, twin.size, twin.mtimeMs, twin.sha1, v.assetId || '', cfg.server);
        }
      } else {
        report.failed.push({
          name: f.rel,
          error: v.reason === 'unsupported-format' ? 'Immich 不支持这个格式' : (v.reason || '被服务端拒绝'),
        });
      }
      continue;
    }
    toUpload.push(f);
  }

  /* 3. 逐个上传（串行：并发只会把家用 NAS 打得更慢） */
  const totalBytes = toUpload.reduce((s, f) => s + f.size, 0);
  let done = 0;

  for (let i = 0; i < toUpload.length; i += 1) {
    if (opts.isCancelled && opts.isCancelled()) {
      report.cancelled = true;
      break;
    }
    const f = toUpload[i];
    const base = done;
    const emit = (phase) => {
      if (!onProgress) return;
      onProgress({
        phase,
        kind: 'immich',
        from: from.name,
        to: to.name,
        index: i + 1,
        total: toUpload.length,
        current: path.basename(f.src),
        bytesDone: done,
        bytesTotal: totalBytes,
      });
    };

    try {
      emit('upload');
      let sent = 0;
      const createdAt = await dateTimeOf(f);
      const res = await immich.uploadAsset({
        server: cfg.server,
        apiKey: cfg.apiKey,
        filePath: f.src,
        fileName: path.basename(f.src),
        checksum: f.sha1,
        createdAt,
        modifiedAt: new Date(f.mtimeMs || Date.now()),
        // 大视频要给足时间：按 2MB/s 的保守速度估，最少 5 分钟
        timeout: Math.max(5 * 60 * 1000, Math.ceil(f.size / (2 * 1024 * 1024)) * 1000),
        insecure: !!cfg.insecure,
        onBytes: (n) => {
          sent += n;
          done = base + sent;
          emit('upload');
        },
      });
      done = base + f.size;

      if (res.status === 'duplicate') {
        report.skipped.push(f.rel);
        report.duplicated += 1;
      } else {
        report.ok.push(f.rel);
        report.bytes += f.size;
      }
      // 内容相同的副本一起记账，下次都跳过
      for (const twin of byChecksum.get(f.sha1) || [f]) {
        if (ledger) ledger.setUploaded(twin.src, twin.size, twin.mtimeMs, twin.sha1, res.id, cfg.server);
      }
    } catch (err) {
      done = base;
      report.failed.push({ name: f.rel, error: err.message });
    }
  }

  if (onProgress) {
    onProgress({
      phase: 'done',
      kind: 'immich',
      from: from.name,
      to: to.name,
      bytesDone: done,
      bytesTotal: totalBytes,
    });
  }
  return report;
}

/** 扫描模式已去掉：这个应用只做「上传」，不管外部库 */
async function pendingByNode(flow) {
  const f = normalizeFlow(flow);
  clearCardCache();
  const out = {};
  // 各条边互不依赖，串行跑等于把等待时间加起来；上游目录由 collect 的并发合并兜住
  await Promise.all(edgeList(f).map(async (edge) => {
    try {
      out[edge.to.id] = await countPending(edge.from, edge.to);
    } catch (err) {
      out[edge.to.id] = { error: err.message };
    }
  }));
  return out;
}

/**
 * 一条边的流转。
 * @param {object} from 上游节点
 * @param {object} to   下游节点
 * @param {object} opts { verify, action:'copy'|'move', onProgress }
 */
async function transfer(from, to, opts = {}) {
  const { verify = true, action = 'copy', onProgress } = opts;

  const { files, conflicts, landing } = await planEdge(from, to);
  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  const report = {
    from: from.name,
    to: to.name,
    dir: to.path,
    landing: landing,
    ok: [],
    skipped: [],
    failed: [],
    conflicts: conflicts.length,
    bytes: 0,
  };

  const touched = new Map();
  let done = 0;

  for (let i = 0; i < files.length; i += 1) {
    if (opts.isCancelled && opts.isCancelled()) {
      // 当前文件拷完再停（单文件最长也就一两秒），已经写完的不回滚
      report.cancelled = true;
      break;
    }
    const f = files[i];
    const dst = path.join(to.path, f.dest);
    const destKey = f.dest.toLowerCase();

    const emit = (phase) => {
      if (!onProgress) return;
      onProgress({
        phase,
        from: from.name,
        to: to.name,
        index: i + 1,
        total: files.length,
        current: path.basename(f.src),
        bytesDone: done,
        bytesTotal: totalBytes,
      });
    };

    // 同一条边里两个文件算出同一个落点：先到的留下，后来的不覆盖，直接报错让人看见
    if (touched.has(destKey) && touched.get(destKey) !== f.src) {
      report.failed.push({ name: f.dest, error: `落点与「${path.basename(touched.get(destKey))}」重名` });
      continue;
    }
    touched.set(destKey, f.src);

    const base = done;
    try {
      const st = await fsp.stat(dst).catch(() => null);
      if (st && st.size === f.size) {
        done += f.size;
        report.skipped.push(f.dest);
        emit('skip');
        continue;
      }

      emit('copy');
      let sent = 0;
      await copyOne({
        src: f.src,
        dst,
        verify,
        // 源文件的修改时间要带过去
        mtime: f.mtimeMs ? new Date(f.mtimeMs) : null,
        onBytes: (n) => {
          // n 是「这一块多大」，得自己累加；原来写成 base + n，进度条会满地乱跳
          sent += n;
          done = base + sent;
          emit('copy');
        },
      });
      done = base + f.size;
      report.ok.push(f.dest);
      report.bytes += f.size; // 只算真正写进去的，跳过的体积不计入

      if (action === 'move') {
        try {
          await fsp.unlink(f.src);
        } catch (unlinkErr) {
          // 目标已落盘校验通过，但删源失败（写保护卡、文件被占用）必须说出来，不能静默装作移走了
          report.failed.push({ name: f.dest, error: `已拷贝，但删除源文件失败：${unlinkErr.message}` });
        }
      }
    } catch (err) {
      done = base;
      report.failed.push({ name: f.dest, error: err.message });
    }
  }

  if (onProgress) {
    onProgress({ phase: 'done', from: from.name, to: to.name, bytesDone: done, bytesTotal: totalBytes });
  }
  return report;
}

/**
 * 沿整棵树跑一遍。
 * 边按上游深度排序，所以一个节点总是等它的上游搬完才动。
 */
async function runFlow(flow, opts = {}) {
  const f = normalizeFlow(flow);
  let edges = edgeList(f);

  // 只跑通往某个节点的那条链（点末端节点上的执行按钮时用）
  if (opts.onlyTo) {
    const chain = chainIds(f.nodes, opts.onlyTo);
    if (!chain.size) {
      const err = new Error('找不到要执行的节点');
      err.code = 'NO_TARGET';
      throw err;
    }
    edges = edges.filter((e) => chain.has(e.from.id) && chain.has(e.to.id));
  }

  // 分叉 + 移动 = 数据会凭空少一份：先到的分支把源删了，后面的分支就搬空了。
  // 但只在两支收的素材有重叠时才禁止——照片走一边、视频走另一边是安全的。
  for (const { from, to } of edges) {
    if (to.action !== 'move') continue;
    const clash = moveConflict(f, to, from);
    if (clash) {
      const err = new Error(
        `「${from.name}」下面，「${to.name}」和「${clash.name}」收的素材有重叠，` +
        `这一路只能复制，否则先跑的那支会把源移走。`
      );
      err.code = 'MOVE_WITH_FORK';
      throw err;
    }
  }

  // 整条链上任意祖先与后代的目录嵌套都会形成多跳滚雪球（A → B → C 且 C 在 A 内），先统一拦截
  const byId = new Map(f.nodes.map((n) => [n.id, n]));
  for (const { to } of edges) {
    if (isImmich(to) || !to.path) continue;
    let cur = to.parentId ? byId.get(to.parentId) : null;
    let guard = 0;
    while (cur && guard <= f.nodes.length) {
      if (!isImmich(cur) && cur.path) {
        const rel = pathConflict(cur.path, to.path);
        if (rel) {
          const err = new Error(rel === 'same'
            ? `「${cur.name}」和「${to.name}」是同一个文件夹——把素材拷回它自己会滚雪球`
            : rel === 'inside'
              ? `「${to.name}」在「${cur.name}」里面——拷进去的文件会被当成新素材，一轮一轮翻倍`
              : `「${cur.name}」在「${to.name}」里面——素材来源和落点嵌套会滚雪球`);
          err.code = 'PATH_CONFLICT';
          throw err;
        }
      }
      cur = cur.parentId ? byId.get(cur.parentId) : null;
      guard += 1;
    }
  }

  clearCardCache();

  const reports = [];
  for (const { from, to } of edges) {
    if (opts.isCancelled && opts.isCancelled()) break;
    // 上传是终点动作，没有「落到哪个目录」这回事
    const r = isImmich(to)
      ? await uploadEdge(from, to, { onProgress: opts.onProgress, isCancelled: opts.isCancelled })
      : await transfer(from, to, {
        verify: opts.verify,
        action: to.action || 'copy',
        onProgress: opts.onProgress,
        isCancelled: opts.isCancelled,
      });
    reports.push(r);
    opts.onEdgeDone && opts.onEdgeDone(r);
    if (r.cancelled) break;
  }
  return reports;
}

/**
 * 把一轮执行的结果压成一条历史记录。
 *
 * 记的是「这次发生了什么」而不是「跑了哪些节点」：哪一支、谁触发的、
 * 每一段从哪到哪、落到哪个目录、各自几个文件、失败的是谁。
 * 半年后回来查，这些是能看懂的东西。
 */
function summarizeRun(reports, opts = {}) {
  const steps = reports.map((r) => ({
    from: r.from,
    to: r.to,
    dir: r.dir || '',
    copied: r.kind === 'immich' ? 0 : r.ok.length,
    uploaded: r.kind === 'immich' ? r.ok.length : 0,
    skipped: r.skipped.length,
    duplicated: r.duplicated || 0,
    failed: r.failed.length,
    bytes: r.bytes,
  }));

  const failures = [];
  for (const r of reports) {
    for (const f of r.failed) {
      if (failures.length < 20) failures.push({ name: f.name, error: f.error });
    }
  }

  const sum = (k) => steps.reduce((total, x) => total + x[k], 0);
  return {
    at: new Date().toISOString(),
    trigger: opts.trigger || 'manual',
    branch: opts.branch || '',
    steps,
    copied: sum('copied'),
    uploaded: sum('uploaded'),
    skipped: sum('skipped'),
    duplicated: sum('duplicated'),
    failed: sum('failed'),
    bytes: sum('bytes'),
    failures,
    ms: Math.max(0, Math.round(opts.ms || 0)),
  };
}

/**
 * 空跑不值得记：定时每 15 分钟一次，0 个文件也写的话，
 * 一天 96 条会把真正有内容的记录挤没。
 */
function worthRecording(entry) {
  return !!entry && (entry.copied + entry.uploaded + entry.failed > 0);
}

module.exports = {
  pathConflict,
  summarizeRun,
  worthRecording,
  runFlow,
  transfer,
  uploadEdge,
  countPending,
  countImmichPending,
  pendingByNode,
  planEdge,
  collect,
  kindOf,
  chainIds,
  moveBlockers,
  clearCardCache,
  setLedger,
  isImmich,
};
