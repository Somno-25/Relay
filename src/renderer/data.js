/**
 * 数据读写与节点操作
 *
 * 存取流程、增删节点、添加入口（存储卡 / 文件夹）。
 * （从旧的单文件 app.js 按职责拆出，逻辑未改动）
 */
'use strict';
/* ---------- 读写 ---------- */

async function saveFlow() {
  state.flow = await window.api.saveFlow(state.flow);
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveFlow(); }, 350);
}

/**
 * 只更新每个节点的待办数字，不重建 DOM。
 * 顶栏的「刷新」去掉了，改由循环自己跑，免得打断正在拖的卡片。
 *
 * 代价会随「节点数 × 文件数」涨：一个源带 8 条分支、5000 个文件要 0.7 秒。
 * 所以量一次耗时，贵就把间隔放慢，别让后台统计跟用户抢磁盘。
 */
let pendingGap = 15000;

async function refreshPending() {
  if (state.running) return;
  const t0 = Date.now();
  const pending = await window.api.getPending();
  const cost = Date.now() - t0;
  if (!pending || pending.__error) return;
  state.pending = pending;
  updateMeta();
  updateTopStat();
  updateEdgeColors();
  pendingGap = cost > 400 ? Math.min(60000, pendingGap * 2) : 15000;
}

function loopPending() {
  setTimeout(async () => {
    if (document.visibilityState === 'visible') await refreshPending();
    loopPending();
  }, pendingGap);
}

async function refresh() {
  // 先画，别等盘符扫描和待办统计——这两个都可能要一两秒，
  // 等完再画的话用户会对着一个「看得见但点不动」的界面
  ensurePositions();
  render();

  const before = JSON.stringify(state.drives || []);
  state.drives = await window.api.listDrives();
  $('dot').classList.toggle('on', state.drives.length > 0);
  // 盘符是「先渲染后补」的数据：到位后如果和渲染时不一样（首次为空、插拔卡），补一次渲染，
  // 否则卡节点会一直顶着文件夹图标（卡片样式要靠 drives 判断）
  if (JSON.stringify(state.drives) !== before) render();

  const pending = await window.api.getPending();
  state.pending = pending && pending.__error ? {} : (pending || {});
  if (pending && pending.__error) setStatus(pending.__error, 'bad');
  updateMeta();
  updateTopStat();
  updateEdgeColors();
}

/* ---------- 节点操作 ---------- */

/** 「存储卡」选项：有几张卡就列几张（双卡槽机身常同时插两张），没卡就置灰说明 */
function updateCardOption() {
  const drives = state.drives || [];
  const wrap = $('addCardWrap');
  if (!wrap) return;
  if (!drives.length) {
    wrap.innerHTML = `<button type="button" class="add-opt" id="addCard" disabled>
      <span class="add-ic card"></span>
      <span class="add-txt">
        <b>存储卡</b>
        <em id="addCardHint">没有检测到卡</em>
      </span>
    </button>`;
    return;
  }
  wrap.innerHTML = drives.map((d, i) => {
    const title = drives.length > 1 ? `存储卡 ${escapeHtml(d.drive)}` : '存储卡';
    const sub = d.serial ? `当前 ${escapeHtml(d.drive)} · 序列号 ${escapeHtml(d.serial)}` : `当前 ${escapeHtml(d.drive)}`;
    return `<button type="button" class="add-opt" data-card-index="${i}">
      <span class="add-ic card"></span>
      <span class="add-txt">
        <b>${title}</b>
        <em>${sub}</em>
      </span>
    </button>`;
  }).join('');
}

/** 接新节点先问接什么：文件夹还是图库。两者参数完全不同，不能都走选目录 */
function openAddDialog(parentId, at) {
  state.addingTo = parentId || null;
  state.addingAt = at || null;
  const parent = parentId ? nodeById(parentId) : null;
  $('addTitle').textContent = parent ? `从「${parent.name}」接一个节点` : '在空白处新建一个节点';

  updateCardOption();
  $('addDlg').showModal();

  // 启动时盘符是异步扫的，弹窗可能比它先出来；等结果到了再补一下
  if (!(state.drives || []).length) {
    window.api.listDrives().then((d) => {
      state.drives = d || [];
      $('dot').classList.toggle('on', state.drives.length > 0);
      if ($('addDlg').open) updateCardOption();
    }).catch(() => {});
  }
  // 焦点落在弹窗本身，而不是第一个按钮——
  // 否则那圈焦点框看起来像「文件夹已被选中」，用户会以为已经选好了
  $('addDlg').focus();
}

async function afterAdd(autoRun) {
  await saveFlow();
  await refresh();
  if (!autoRun) return;
  const waiting = Object.values(state.pending).reduce((s, p) => s + (p && p.pending ? p.pending : 0), 0);
  if (waiting > 0) await run();
}

async function addCardChild(parentId, driveIndex = 0) {
  const drives = state.drives || [];
  if (!drives.length) {
    setStatus('没有检测到存储卡', 'bad');
    return;
  }
  const card = drives[driveIndex] || drives[0];
  if (!(await assertPathOK(card.path, null))) return;
  const pos = placeNew(parentId, state.addingAt);
  state.addingAt = null;

  const id = uid();
  state.flow.nodes.push({
    id,
    type: 'folder',
    name: card.drive,
    path: card.path || `${card.drive}\\`,
    parentId: parentId || null,
    x: pos.x,
    y: pos.y,
    action: 'copy',
    landing: { mode: 'date', template: '' },
    filter: { mode: 'all', ext: '' },
  });

  await afterAdd(false);
  revealNode(id);
}

async function addFolderChild(parentId) {
  const folder = await window.api.pickFolder();
  if (!folder) return;
  if (!(await assertPathOK(folder, null))) return;

  const parent = nodeById(parentId);
  const pos = placeNew(parentId, state.addingAt);
  state.addingAt = null;

  const id = uid();
  const name = baseName(folder);
  state.flow.nodes.push({
    id,
    type: 'folder',
    name,
    path: folder,
    parentId: parentId || null,
    x: pos.x,
    y: pos.y,
    action: 'copy',
    // 从起点接出来的第一层默认按拍摄日期分组，再往后沿用上游结构
    landing: { mode: !parent || !parent.parentId ? 'date' : 'mirror', template: '' },
    filter: { mode: 'all', ext: '' },
  });

  // 不再一添加就全图自动拷贝：用户常要先改「收哪些」（照片/视频）和落点，避免把几十 GB 误拷进错目录
  await afterAdd(false);
  revealNode(id);
  flash(`已添加「${name}」：点卡片可改筛选和落点，点末端 ▶ 开始流转`, '');
}

function addImmichChild(parentId) {
  // 服务器和 Key 一般只配一次，后面的图库节点直接继承，省得反复粘
  const known = state.flow.nodes.find((n) => n.type === 'immich' && n.immich && n.immich.server);
  const pos = placeNew(parentId, state.addingAt);
  state.addingAt = null;

  const id = uid();
  const node = {
    id,
    type: 'immich',
    name: known ? 'Immich' : 'Immich 图库',
    parentId: parentId || null,
    x: pos.x,
    y: pos.y,
    action: 'copy',
    filter: { mode: 'all', ext: '' },
    immich: known ? { ...known.immich } : { server: '', apiKey: '', insecure: false },
  };
  state.flow.nodes.push(node);
  saveFlow().then(() => {
    render();
    revealNode(id);
  });
  // 没配置就先把弹窗打开，别让人对着一个「待配置」的卡片发呆
  setTimeout(() => openNodeDialog(id), 60);
}

let lastDeleted = null;
let undoTimer = 0;

async function removeNode(id) {
  const node = nodeById(id);
  if (!node) return;

  const kids = childrenOf(id);
  lastDeleted = {
    node: JSON.parse(JSON.stringify(node)),
    childIds: kids.map((c) => c.id),
  };

  // 删掉中间节点不能连带把下游一起毁掉：下游改挂到它上游
  for (const child of kids) child.parentId = node.parentId || null;
  state.flow.nodes = state.flow.nodes.filter((n) => n.id !== id);

  await saveFlow();
  await refresh();

  const msg = `已删除「${node.name}」`;
  setStatus(msg, '');
  const undoBtn = $('btnUndoDel');
  if (undoBtn) undoBtn.hidden = false;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(() => {
    lastDeleted = null;
    if ($('statusText').textContent === msg) setStatus('', '');
  }, 6000);
}

async function undoDelete() {
  if (!lastDeleted) return;
  const snap = lastDeleted;
  lastDeleted = null;
  clearTimeout(undoTimer);

  // 如果原父节点已被删，退回起点，避免产生悬空引用
  const parentExists = snap.node.parentId && !!nodeById(snap.node.parentId);
  if (!parentExists) snap.node.parentId = null;

  state.flow.nodes.push(snap.node);
  for (const cid of snap.childIds) {
    const child = nodeById(cid);
    if (child) child.parentId = snap.node.id;
  }

  await saveFlow();
  await refresh();
  flash(`已恢复「${snap.node.name}」`, 'ok');
}
