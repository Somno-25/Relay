/**
 * 画布交互
 *
 * 拖节点、拉线、执行菜单。只改 state 与 view，不直接写盘。
 * （从旧的单文件 app.js 按职责拆出，逻辑未改动）
 */
'use strict';
/* ---------- 执行菜单 ---------- */

let runMenuFor = null;

function openRunMenu(nodeId, anchor) {
  const node = nodeById(nodeId);
  if (!node) return;
  runMenuFor = nodeId;

  const menu = $('runMenu');
  // 菜单里的「关闭自动」和进度区的「停止」是两个按钮，ID 不能撞——
  // 上一版撞在一起，$('runStop') 永远拿到进度区那个，「关闭自动」就永远隐身了
  $('runStopAuto').hidden = !(node.run && node.run.mode && node.run.mode !== 'manual');

  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let x = r.right - mw;
  let y = r.bottom + 8;
  if (y + mh > window.innerHeight - 10) y = r.top - mh - 8;
  if (x < 8) x = 8;
  if (x + mw > window.innerWidth - 8) x = window.innerWidth - mw - 8;
  menu.style.left = `${Math.round(x)}px`;
  menu.style.top = `${Math.round(y)}px`;
}

function closeRunMenu() {
  $('runMenu').hidden = true;
  runMenuFor = null;
}

async function onRunMenuPick(e) {
  const btn = e.target.closest('button[data-mode]');
  if (!btn) return;
  const id = runMenuFor;
  const node = nodeById(id);
  closeRunMenu();
  if (!node) return;

  const mode = btn.dataset.mode;

  if (mode === 'once') {
    await runBranch(id);
    return;
  }

  if (mode === 'manual') {
    node.run = { mode: 'manual' };
    await saveFlow();
    render();
    setStatus(`「${node.name}」已改为手动执行`, '');
    return;
  }

  if (mode === 'interval') {
    node.run = { mode: 'interval', every: Number(btn.dataset.every) || 900 };
    await saveFlow();
    render();
    setStatus(`「${node.name}」每 ${Math.round(node.run.every / 60)} 分钟自动执行`, '');
    await runBranch(id);
    return;
  }

  if (mode === 'watch') {
    node.run = { mode: 'watch' };
    await saveFlow();
    render();
    setStatus(`「${node.name}」会在出现新素材时自动执行`, '');
  }
}

function render() {
  // 重建 DOM 会把正在拖的元素销毁，先把交互状态清掉，免得指针捕获悬空
  drag = null;
  link = null;
  pan = null;
  document.body.classList.remove('linking');

  drawEdges();

  layer.innerHTML = '';
  for (const n of state.flow.nodes) layer.appendChild(nodeEl(n));

  updateHints();
  updateTopStat();
  applyView();
}

function updateTopStat() {
  const total = state.flow.nodes.length;
  if (!total) {
    $('topStat').textContent = '';
    return;
  }
  let waiting = 0;
  for (const p of Object.values(state.pending)) waiting += (p && p.pending) || 0;
  $('topStat').innerHTML = waiting > 0
    ? `<b>${total}</b> 个节点 · 待流转 <b>${waiting}</b>`
    : `<b>${total}</b> 个节点`;
}

function updateHints() {
  const hasFolder = state.flow.nodes.some((n) => n.type === 'folder');
  const hasImmich = state.flow.nodes.some((n) => n.type === 'immich');

  $('emptyState').hidden = state.flow.nodes.length > 0;
  // 引导看完就够了，卡片一多就不该再摆一条常驻提示；空态自带说明，也别重复
  $('hintline').hidden = state.flow.nodes.length === 0 || state.flow.nodes.length >= 3;

  if (state.flow.nodes.length < 2) {
    $('hintline').innerHTML = '点卡片右侧的 <b>＋</b> 添加节点';
  } else if (hasFolder) {
    $('hintline').innerHTML = '拖动卡片调整位置，从 <b>＋</b> 拉线连接下游；末端节点的 <b>▶</b> 执行这一支';
  } else if (hasImmich) {
    $('hintline').innerHTML = '这一支直接上传到 Immich，点卡片填写服务器与 API Key';
  } else {
    $('hintline').innerHTML = '从 <b>＋</b> 拉线连接下游，拖到空白处即新建节点';
  }
}

function updateMeta() {
  for (const n of state.flow.nodes) {
    const el = document.querySelector(`.node[data-id="${n.id}"] .node-meta`);
    if (el) el.innerHTML = metaHtml(n);
  }
}

/* ---------- 交互：拖节点 ---------- */

function startNodeDrag(e, node, el) {
  drag = {
    node,
    el,
    sx: e.clientX,
    sy: e.clientY,
    ox: node.x,
    oy: node.y,
    moved: false,
  };
  el.setPointerCapture(e.pointerId);
  el.classList.add('drag');
}

/* ---------- 交互：拉线 ---------- */

function canConnect(from, side, target) {
  if (!target || !from) return false;
  if (target.id === from.id) return false;
  if (side === 'out') {
    // 实际执行 target.parentId = from.id：不能把自己的祖先接到自己下面，否则成环
    if (from.type === 'immich') return false;
    if (subtreeIds(target.id).has(from.id)) return false;
    return true;
  }
  // side === 'in'：实际执行 from.parentId = target.id：不能挂到自己子孙或图库下面
  if (target.type === 'immich') return false;
  if (subtreeIds(from.id).has(target.id)) return false;
  return true;
}

function startLink(e, node, side) {
  link = {
    node,
    side,
    sx: e.clientX,
    sy: e.clientY,
    moved: false,
    from: side === 'out' ? outAnchor(node) : inAnchor(node),
    cur: screenToWorld(e.clientX, e.clientY),
  };
  document.body.classList.add('linking');
  setTemp(link.from, link.cur);
  window.addEventListener('pointermove', onLinkMove);
  window.addEventListener('pointerup', onLinkUp);
}

function onLinkMove(e) {
  if (!link) return;
  if (Math.hypot(e.clientX - link.sx, e.clientY - link.sy) > 4) link.moved = true;
  link.cur = screenToWorld(e.clientX, e.clientY);
  setTemp(link.from, link.cur);

  document.querySelectorAll('.node.drop').forEach((n) => n.classList.remove('drop'));
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  const card = hit && hit.closest ? hit.closest('.node') : null;
  if (!card) return;
  const target = nodeById(card.dataset.id);
  if (canConnect(link.node, link.side, target)) card.classList.add('drop');
}

async function onLinkUp(e) {
  window.removeEventListener('pointermove', onLinkMove);
  window.removeEventListener('pointerup', onLinkUp);
  document.body.classList.remove('linking');
  document.querySelectorAll('.node.drop').forEach((n) => n.classList.remove('drop'));
  if (!link) return;

  const l = link;
  link = null;
  clearTemp();

  const hit = document.elementFromPoint(e.clientX, e.clientY);
  const card = hit && hit.closest ? hit.closest('.node') : null;
  const target = card ? nodeById(card.dataset.id) : null;

  // 只是点了一下端口：等于按了「＋」
  if (!l.moved) {
    if (l.side === 'out') openAddDialog(l.node.id, null);
    return;
  }

  /** 拖线改上游后若与兄弟分支重叠，不能保留「移动」以免运行时报错或抽空源 */
  const guardMoveAfterReparent = async (child) => {
    if (child.action !== 'move' || !child.parentId) return '';
    try {
      const res = await window.api.canMove({
        flow: state.flow,
        nodeId: child.id,
        parentId: child.parentId,
        filter: child.filter,
      });
      if (res && res.blocker) {
        child.action = 'copy';
        return `（与「${res.blocker.name}」素材重叠，已自动改回复制）`;
      }
    } catch { /* ignore */ }
    return '';
  };

  if (l.side === 'out') {
    if (target) {
      if (!canConnect(l.node, 'out', target)) {
        setStatus('不能连成闭环（对方已是自己的上游）', 'bad');
        return;
      }
      target.parentId = l.node.id;
      const note = await guardMoveAfterReparent(target);
      await saveFlow();
      render();
      setStatus(`已将「${target.name}」接到「${l.node.name}」下游${note}`, '');
    } else {
      // 拖到空白：就地新建，落点就是松开的地方
      openAddDialog(l.node.id, screenToWorld(e.clientX, e.clientY));
    }
    return;
  }

  // side === 'in'：把这一支的线头换到别的节点上
  if (target) {
    if (!canConnect(l.node, 'in', target)) {
      setStatus('不能连到自己的下游；图库节点不能作为上游', 'bad');
      return;
    }
    l.node.parentId = target.id;
    const note = await guardMoveAfterReparent(l.node);
    await saveFlow();
    render();
    setStatus(`已将「${l.node.name}」的上游改为「${target.name}」${note}`, '');
  } else if (l.node.parentId) {
    // 把线头扔在空白处 = 断开
    l.node.parentId = null;
    await saveFlow();
    render();
    setStatus(`「${l.node.name}」已断开上游`, '');
  }
}

async function cutEdge(toId) {
  const n = nodeById(toId);
  if (!n) return;
  n.parentId = null;
  selectedEdge = null;
  await saveFlow();
  render();
  setStatus(`「${n.name}」已断开上游`, '');
}
