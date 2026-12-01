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

/** 「存储卡」那一项的状态：有卡就列出盘符，没卡就置灰说清楚 */
function updateCardOption() {
  const drives = state.drives || [];
  const cardBtn = $('addCard');
  const hint = $('addCardHint');
  if (drives.length) {
    cardBtn.disabled = false;
    hint.textContent = `当前 ${drives.map((d) => d.drive).join(' / ')}`;
  } else {
    cardBtn.disabled = true;
    hint.textContent = '没有检测到卡';
  }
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

async function addCardChild(parentId) {
  const drives = state.drives || [];
  if (!drives.length) {
    setStatus('没有检测到存储卡', 'bad');
    return;
  }
  const card = drives[0];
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

  await afterAdd(true);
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
  state.flow.nodes.push({
    id,
    type: 'folder',
    name: baseName(folder),
    path: folder,
    parentId: parentId || null,
    x: pos.x,
    y: pos.y,
    action: 'copy',
    // 卡后面当然按日期；链上其他位置沿用上游结构，不擅自改人目录
    // 从起点接出来的第一层默认按拍摄日期分组，再往后沿用上游结构
    landing: { mode: !parent || !parent.parentId ? 'date' : 'mirror', template: '' },
    filter: { mode: 'all', ext: '' },
  });

  // 落点已经明确，可以立刻把上游的东西流进去
  await afterAdd(true);
  revealNode(id);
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
    immich: known ? { ...known.immich } : { server: '', apiKey: '' },
  };
  state.flow.nodes.push(node);
  saveFlow().then(() => {
    render();
    revealNode(id);
  });
  // 没配置就先把弹窗打开，别让人对着一个「待配置」的卡片发呆
  setTimeout(() => openNodeDialog(id), 60);
}

async function removeNode(id) {
  const node = nodeById(id);
  if (!node) return;

  // 删掉中间节点不能连带把下游一起毁掉：下游改挂到它上游
  for (const child of childrenOf(id)) child.parentId = node.parentId || null;
  state.flow.nodes = state.flow.nodes.filter((n) => n.id !== id);

  await saveFlow();
  await refresh();
}
