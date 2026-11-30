/**
 * 视图与布局
 *
 * 平移缩放、坐标换算、自动布局、新节点落点。
 * （从旧的单文件 app.js 按职责拆出，逻辑未改动）
 */
'use strict';
/* ---------- 坐标与视图 ---------- */

function applyView() {
  world.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.k})`;
  // 网格跟着平移和缩放走，才有「在同一张纸上移动」的感觉
  const g = 26 * view.k;
  viewport.style.backgroundSize = `${g}px ${g}px`;
  viewport.style.backgroundPosition = `${view.x}px ${view.y}px`;
  $('zoomPct').textContent = `${Math.round(view.k * 100)}%`;
}

function screenToWorld(cx, cy) {
  const r = viewport.getBoundingClientRect();
  return {
    x: (cx - r.left - view.x) / view.k,
    y: (cy - r.top - view.y) / view.k,
  };
}

function zoomAt(factor, cx, cy) {
  const r = viewport.getBoundingClientRect();
  const px = cx - r.left;
  const py = cy - r.top;
  const next = clamp(view.k * factor, MIN_K, MAX_K);
  const real = next / view.k;
  // 让鼠标底下那个点在缩放前后停在原处
  view.x = px - (px - view.x) * real;
  view.y = py - (py - view.y) * real;
  view.k = next;
  applyView();
}

function contentBox() {
  const nodes = state.flow.nodes;
  if (!nodes.length) return null;
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const n of nodes) {
    x1 = Math.min(x1, n.x);
    y1 = Math.min(y1, n.y);
    x2 = Math.max(x2, n.x + NODE_W);
    y2 = Math.max(y2, n.y + NODE_H);
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** 内容装不下或超出视口时校正视图。视口尺寸不可信时返回 false，交给调用方重试 */
function fitView() {
  const r = viewport.getBoundingClientRect();
  // 窗口还没显示时这里可能是 0，照着 0 算会把内容推到视口左上角外，
  // 表现就是「画布一片空白，只在边上露出半张卡片」
  if (r.width < 20 || r.height < 20) return false;

  const box = contentBox();
  if (!box) {
    view.x = 0;
    view.y = 0;
    view.k = 1;
    applyView();
    return true;
  }

  const pad = 96;
  const k = clamp(
    Math.min((r.width - pad * 2) / box.w, (r.height - pad * 2) / box.h),
    0.55,
    1.15,
  );
  view.k = k;
  view.x = (r.width - box.w * k) / 2 - box.x * k;
  view.y = (r.height - box.h * k) / 2 - box.y * k;
  applyView();
  return true;
}

let fittedOnce = false;

/** 只在第一次真正可见时居中一次，之后用户怎么缩放都不再动 */
function fitOnce() {
  if (fittedOnce) return;
  if (!state.flow.nodes.length) return;
  if (document.visibilityState !== 'visible') return;
  if (fitView()) fittedOnce = true;
}

/** 新节点放在视口外的话，把它带回来 */
function revealNode(id) {
  const n = nodeById(id);
  if (!n) return;
  const r = viewport.getBoundingClientRect();
  const pad = 48;
  const sx = n.x * view.k + view.x;
  const sy = n.y * view.k + view.y;
  const sw = NODE_W * view.k;
  const sh = NODE_H * view.k;
  if (sx >= pad && sy >= pad && sx + sw <= r.width - pad && sy + sh <= r.height - pad) return;
  view.x = (r.width - sw) / 2 - n.x * view.k;
  view.y = (r.height - sh) / 2 - n.y * view.k;
  applyView();
}

/* ---------- 位置：没有坐标的老数据用自动布局补上 ---------- */

/** 按树的形状算一份从左到右的坐标，只用于「整理」和补老数据 */
function autoLayout() {
  const nodes = state.flow.nodes;
  const kids = new Map();
  for (const n of nodes) {
    const k = n.parentId || '';
    if (!kids.has(k)) kids.set(k, []);
    kids.get(k).push(n);
  }
  const ids = new Set(nodes.map((n) => n.id));
  const roots = nodes.filter((n) => !n.parentId || !ids.has(n.parentId));

  const pos = new Map();
  const seen = new Set();
  let slot = 0;

  const walk = (n, depth) => {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    const ch = (kids.get(n.id) || []).filter((c) => c.id !== n.id && !seen.has(c.id));
    if (!ch.length) {
      pos.set(n.id, { x: depth * COL, y: slot * ROW });
      slot += 1;
      return;
    }
    ch.forEach((c) => walk(c, depth + 1));
    const ys = ch.map((c) => pos.get(c.id)).filter(Boolean).map((p) => p.y);
    pos.set(n.id, {
      x: depth * COL,
      y: ys.length ? (Math.min(...ys) + Math.max(...ys)) / 2 : (slot++) * ROW,
    });
  };

  roots.forEach((r) => walk(r, 0));
  return pos;
}

function ensurePositions() {
  const missing = state.flow.nodes.filter((n) => !Number.isFinite(n.x) || !Number.isFinite(n.y));
  if (!missing.length) return false;
  const auto = autoLayout();
  for (const n of missing) {
    const p = auto.get(n.id) || { x: 0, y: 0 };
    n.x = Math.round(p.x);
    n.y = Math.round(p.y);
  }
  return true;
}

function avoidOverlap(pos) {
  for (let i = 0; i < 60; i += 1) {
    const hit = state.flow.nodes.some((n) => (
      pos.x < n.x + NODE_W + GAP && pos.x + NODE_W + GAP > n.x
      && pos.y < n.y + NODE_H + GAP && pos.y + NODE_H + GAP > n.y
    ));
    if (!hit) break;
    pos.y += NODE_H + GAP;
  }
  return pos;
}

/** 新节点的坐标：拖到哪儿放哪儿，没给落点就摆在父节点右边 */
function placeNew(parentId, at) {
  let pos;
  if (at) {
    pos = { x: Math.round(at.x - NODE_W / 2), y: Math.round(at.y - NODE_H / 2) };
  } else {
    const p = parentId ? nodeById(parentId) : null;
    if (p) {
      const sibs = childrenOf(parentId);
      pos = { x: p.x + COL, y: p.y + sibs.length * ROW };
    } else {
      const box = contentBox();
      pos = box ? { x: box.x + box.w + COL, y: box.y } : { x: 0, y: 0 };
    }
  }
  return avoidOverlap(pos);
}

/* ---------- 交互：平移与缩放 ---------- */

function onViewportDown(e) {
  if (e.button !== 0 && e.button !== 1) return;
  // 这些是「浮在画布上的界面」，按在上面不该拖动画布。
  // 尤其是 .empty-state：里面有按钮，被画布抢走指针后 click 就不会触发了
  if (e.target.closest('.node') || e.target.closest('.hud')
      || e.target.closest('.hintline') || e.target.closest('.empty-state')) return;
  pan = { sx: e.clientX, sy: e.clientY, ox: view.x, oy: view.y, moved: false };
  viewport.setPointerCapture(e.pointerId);
  viewport.classList.add('panning');
}

function onViewportMove(e) {
  if (!pan) return;
  const dx = e.clientX - pan.sx;
  const dy = e.clientY - pan.sy;
  if (!pan.moved && Math.hypot(dx, dy) > 3) pan.moved = true;
  view.x = pan.ox + dx;
  view.y = pan.oy + dy;
  applyView();
}

function onViewportUp() {
  if (!pan) return;
  const moved = pan.moved;
  pan = null;
  viewport.classList.remove('panning');
  if (!moved && selectedEdge) {
    selectedEdge = null;
    drawEdges();
  }
}

function onWheel(e) {
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) {
    // 触控板双指捏合同样走这里。系数别调大：一格滚轮 100~120，
    // 0.002 刚好是一步约 1.25 倍，0.012 会直接冲到上限
    zoomAt(Math.exp(-e.deltaY * 0.002), e.clientX, e.clientY);
  } else {
    view.x -= e.deltaX;
    view.y -= e.deltaY;
    applyView();
  }
}

function zoomCenter(factor) {
  const r = viewport.getBoundingClientRect();
  zoomAt(factor, r.left + r.width / 2, r.top + r.height / 2);
}
