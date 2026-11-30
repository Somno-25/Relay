/**
 * 画布渲染
 *
 * 连线绘制 + 节点卡片 DOM。render() 是唯一的整层重建入口。
 * （从旧的单文件 app.js 按职责拆出，逻辑未改动）
 */
'use strict';
/* ---------- 连线 ---------- */

function curveControl(a, b) {
  const dx = Math.abs(b.x - a.x);
  const c = clamp(dx * 0.55, 50, 200);
  return {
    c1: { x: a.x + c, y: a.y },
    c2: { x: b.x - c, y: b.y },
  };
}

function curveD(a, b) {
  const { c1, c2 } = curveControl(a, b);
  return `M ${a.x} ${a.y} C ${c1.x} ${c1.y} ${c2.x} ${c2.y} ${b.x} ${b.y}`;
}

/** 贝塞尔在 t=0.5 处的点，用来放「断开」按钮 */
function curveMid(a, b) {
  const { c1, c2 } = curveControl(a, b);
  return {
    x: (a.x + 3 * c1.x + 3 * c2.x + b.x) / 8,
    y: (a.y + 3 * c1.y + 3 * c2.y + b.y) / 8,
  };
}

function outAnchor(n) {
  return { x: n.x + NODE_W, y: n.y + NODE_H / 2 };
}

function inAnchor(n) {
  return { x: n.x, y: n.y + NODE_H / 2 };
}

function drawEdges() {
  edgeG.innerHTML = '';
  tempPath = null;

  // 一次建成索引：原来每条边都 call 一次 nodeById（内部是 find，O(n)），
  // 节点上千时拖一帧要跑几十万次比较
  const byId = new Map(state.flow.nodes.map((x) => [x.id, x]));

  for (const n of state.flow.nodes) {
    if (!n.parentId) continue;
    const a = byId.get(n.parentId);
    if (!a || a.id === n.id || a.type === 'immich') continue;

    const from = outAnchor(a);
    const to = inAnchor(n);
    const sel = selectedEdge === n.id;

    const pend = state.pending[n.id];
    const active = !sel && !!(pend && pend.pending > 0);

    const path = document.createElementNS(SVGNS, 'path');
    path.setAttribute('d', curveD(from, to));
    path.dataset.to = n.id;
    path.setAttribute('class', sel ? 'edge sel' : (active ? 'edge active' : 'edge'));
    path.setAttribute('marker-end', sel ? 'url(#arrowhead-sel)'
      : (active ? 'url(#arrowhead-active)' : 'url(#arrowhead)'));
    path.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      selectedEdge = sel ? null : n.id;
      drawEdges();
    });
    edgeG.appendChild(path);

    if (sel) {
      const mid = curveMid(from, to);
      const g = document.createElementNS(SVGNS, 'g');
      g.setAttribute('class', 'edge-cut');
      g.setAttribute('transform', `translate(${mid.x} ${mid.y})`);
      g.innerHTML = '<circle r="10"></circle><path d="M-3.6 -3.6L3.6 3.6M3.6 -3.6L-3.6 3.6"></path>';
      g.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        cutEdge(n.id);
      });
      edgeG.appendChild(g);
    }
  }
}

/**
 * 拖动节点时只更新连线路径，不重建整层 SVG。
 * 重建会把选中态、临时线、事件绑定全部推倒重来，拖动过程中用不着这么大动静。
 */
function updateEdgePaths() {
  const byId = new Map(state.flow.nodes.map((x) => [x.id, x]));
  for (const path of edgeG.querySelectorAll('.edge')) {
    if (path.classList.contains('temp')) continue;
    const toId = path.dataset && path.dataset.to;
    if (!toId) continue;
    const n = byId.get(toId);
    const a = n && n.parentId ? byId.get(n.parentId) : null;
    if (!n || !a) continue;
    path.setAttribute('d', curveD(outAnchor(a), inAnchor(n)));
  }

  // 选中线上的「断开」圆钮是独立元素，不跟着挪就会留在原地
  if (selectedEdge) {
    const n = byId.get(selectedEdge);
    const a = n && n.parentId ? byId.get(n.parentId) : null;
    const cut = edgeG.querySelector('.edge-cut');
    if (n && a && cut) {
      const mid = curveMid(outAnchor(a), inAnchor(n));
      cut.setAttribute('transform', `translate(${mid.x} ${mid.y})`);
    }
  }
}

/** 待办数变了，只改线的颜色；重建整层会让正在进行的操作闪一下 */
function updateEdgeColors() {
  for (const path of edgeG.querySelectorAll('.edge')) {
    if (path.classList.contains('temp') || path.classList.contains('sel')) continue;
    const p = state.pending[path.dataset.to];
    const active = !!(p && p.pending > 0);
    path.classList.toggle('active', active);
    path.setAttribute('marker-end', active ? 'url(#arrowhead-active)' : 'url(#arrowhead)');
  }
}

function setTemp(a, b) {
  if (!tempPath) {
    tempPath = document.createElementNS(SVGNS, 'path');
    tempPath.setAttribute('class', 'edge temp');
    edgeG.appendChild(tempPath);
  }
  tempPath.setAttribute('d', curveD(a, b));
}

function clearTemp() {
  if (tempPath) {
    tempPath.remove();
    tempPath = null;
  }
}

/* ---------- 渲染 ---------- */

function metaFor(node) {
  // 起点节点不是谁的下游，没有「待流转」可言，只标一下盘符
  if (!node.parentId) {
    const m = /^([A-Za-z]):[\\/]?$/.exec(node.path || '');
    return m ? `<span class="badge ok">${m[1]}:</span>` : '';
  }

  if (node.type === 'immich') {
    if (!node.immich || !node.immich.server) return '<span class="badge wait">未配置</span>';
    const p = state.pending[node.id];
    if (!p) return '<span class="muted">统计中</span>';
    if (p.error) return `<span class="bad">${escapeHtml(p.error)}</span>`;
    const head = p.pending > 0
      ? `<span class="badge">待上传 ${p.pending}</span>`
      : '<span class="badge ok">已同步</span>';
    const filtered = p.filtered
      ? `<span class="muted" title="上游 ${p.upstream} 个，其中 ${p.filtered} 个不符合这一支的条件">过滤 ${p.filtered}</span>`
      : '';
    return `${head}${filtered}`;
  }

  if (!node.path) return '<span class="badge wait">未设置</span>';

  const p = state.pending[node.id];
  if (!p) return '<span class="muted">统计中</span>';
  if (p.error) return `<span class="bad">${escapeHtml(p.error)}</span>`;

  const head = p.pending > 0
    ? `<span class="badge">待流转 ${p.pending}</span>`
    : '<span class="muted">无待流转</span>';
  const clash = p.conflicts ? `<span class="badge bad" title="两个文件落到同一路径">重名 ${p.conflicts}</span>` : '';
  const filtered = p.filtered ? `<span class="muted" title="上游 ${p.upstream} 个，其中 ${p.filtered} 个不符合这一支的条件">过滤 ${p.filtered}</span>` : '';
  return `${head}${clash}${filtered}`;
}

function metaHtml(node) {
  // 「分几路」不写：画布上几条线摆在那儿，比文字清楚，也省得卡片挤
  return metaFor(node);
}

/**
 * 这个节点是不是一张「现在插着的卡」。
 * 卡在数据模型里就是普通文件夹（根下有 DCIM 的目录），这里只是展示层认一下：
 * 路径正好是某张插着的卡的根目录，就换卡的样子；拔了卡自动变回文件夹。
 */
function cardDriveOf(node) {
  const p = String(node.path || '').toLowerCase();
  if (!p) return null;
  return (state.drives || []).find((d) => String(d.path || '').toLowerCase() === p) || null;
}

function nodeEl(node) {
  const el = document.createElement('div');
  el.className = 'node';
  el.dataset.id = node.id;
  if (cardDriveOf(node)) el.classList.add('card');
  el.style.left = `${node.x}px`;
  el.style.top = `${node.y}px`;
  // 起点没有规则条也没有待办数字，内容少，靠上摆会显得下半张是空的
  if (!node.parentId) el.classList.add('start');
  if (node.type === 'immich') el.classList.add('immich');
  if (node.type === 'folder' && !node.path) el.classList.add('missing');

  // 上传是终点，没有出口
  const outPort = node.type === 'immich'
    ? ''
    : '<div class="port out" data-port="out" title="拖出去接下游；点一下新建">+</div>';
  const inPort = '<div class="port in" data-port="in" title="拖到别的节点上，改这一支的上游"></div>';

  // 只有线条末端才放执行按钮：中间节点点了也没意义，它后面还有半条链
  const isLeaf = childrenOf(node.id).length === 0;
  const runMode = (node.run && node.run.mode) || 'manual';
  const runCls = runMode === 'interval' ? ' auto' : (runMode === 'watch' ? ' watch' : '');
  const runTitle = runMode === 'interval'
    ? `每 ${Math.round((node.run.every || 900) / 60)} 分钟自动执行 · 点开改`
    : (runMode === 'watch' ? '新素材自动跟随 · 点开改' : '执行这一支');
  const runBtn = isLeaf
    ? `<button class="node-run${runCls}" title="${runTitle}">
         <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true">
           <path d="M2 1 L9 5 L2 9 Z" fill="currentColor" />
         </svg>
       </button>`
    : '';

  el.innerHTML = `
    <button class="node-del" title="删除这个节点">×</button>
    ${outPort}${inPort}${runBtn}
    <div class="icon"></div>
    <div class="node-name"></div>
    <div class="node-path"></div>
    <div class="node-rule"></div>
    <div class="node-meta"></div>
  `;

  el.querySelector('.node-name').textContent = node.name;

  const iconEl = el.querySelector('.icon');
  const pathEl = el.querySelector('.node-path');
  const ruleEl = el.querySelector('.node-rule');

  // 图标：卡（当前插着的卡根）> 图库 > 默认文件夹。
  // 注意图标选择和下面的内容填充是两件事——上一版把它们耦在一个分支里，
  // 卡节点只换了图标，路径和规则就没填，卡片上留了一条空白
  if (cardDriveOf(node)) {
    // 卡的剪影：左上缺角，和添加对话框里的存储卡图标一个形状
    iconEl.classList.add('card');
  } else if (node.type === 'immich') {
    iconEl.classList.add('svg');
    iconEl.innerHTML = IMMICH_ICON;
  }

  if (node.type === 'immich') {
    pathEl.textContent = (node.immich && node.immich.server) || '未填服务器地址';
    if (!node.immich || !node.immich.server) pathEl.classList.add('unset');
    // 全收是默认，不用在卡片上再说一遍
    const fLabel = filterLabel(node);
    if (fLabel) ruleEl.textContent = fLabel;
    else ruleEl.classList.add('hidden');
  } else {
    pathEl.textContent = node.path ? shortPath(node.path) : '未设置文件夹';
    if (node.path) {
      pathEl.title = `${node.path}\n点击打开这个文件夹`;
      pathEl.classList.add('clickable');
      // 拦在冒泡之前，否则按下就走拖拽、松手就成了「打开设置」
      pathEl.addEventListener('pointerdown', (e) => e.stopPropagation());
      pathEl.addEventListener('click', (e) => {
        e.stopPropagation();
        window.api.openPath(node.path);
      });
    } else {
      pathEl.classList.add('unset');
    }
    if (!node.parentId) {
      // 起点没有上游，落点规则对它没有意义，别在卡片上误导人
      ruleEl.classList.add('hidden');
    } else {
      const fLabel = filterLabel(node);
      ruleEl.textContent = fLabel ? `${fLabel} · ${landingLabel(node)}` : landingLabel(node);
    }
  }

  el.querySelector('.node-meta').innerHTML = metaHtml(node);

  /* --- 拖节点：动过就是拖，没动就是点开设置 --- */
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.port') || e.target.closest('.node-del') || e.target.closest('.node-run')) {
      e.stopPropagation();
      return;
    }
    e.stopPropagation();
    startNodeDrag(e, node, el);
  });

  el.addEventListener('pointermove', (e) => {
    if (!drag || drag.el !== el) return;
    const dxs = e.clientX - drag.sx;
    const dys = e.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dxs, dys) < 4) return;
    drag.moved = true;
    node.x = Math.round(drag.ox + dxs / view.k);
    node.y = Math.round(drag.oy + dys / view.k);
    el.style.left = `${node.x}px`;
    el.style.top = `${node.y}px`;
    updateEdgePaths();
  });

  el.addEventListener('pointerup', () => {
    if (!drag || drag.el !== el) return;
    const moved = drag.moved;
    drag = null;
    el.classList.remove('drag');
    if (moved) {
      drawEdges();
      scheduleSave();
    } else {
      openNodeDialog(node.id);
    }
  });

  el.addEventListener('pointercancel', () => {
    if (!drag || drag.el !== el) return;
    drag = null;
    el.classList.remove('drag');
    scheduleSave();
  });

  const out = el.querySelector('.port.out');
  if (out) {
    out.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      if (e.button === 0) startLink(e, node, 'out');
    });
  }
  const pin = el.querySelector('.port.in');
  if (pin) {
    pin.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      if (e.button === 0) startLink(e, node, 'in');
    });
  }

  el.querySelector('.node-del').onclick = (e) => {
    e.stopPropagation();
    removeNode(node.id);
  };

  const runEl = el.querySelector('.node-run');
  if (runEl) {
    runEl.onclick = (e) => {
      e.stopPropagation();
      openRunMenu(node.id, runEl);
    };
  }

  return el;
}
