'use strict';
/**
 * 流程模型：一棵树。
 *
 * 一个节点最多有一个上游（parentId），可以有任意多个下游——这就是「分叉」。
 * 不做「汇合」（一个节点有多个上游），因为两路同时往一个目录写会带来
 * 「谁先谁后、撞名算谁的」这类没有好答案的问题；摄影的分流是分叉，不是汇聚。
 *
 * 一个节点的全部行为由三个属性描述：
 *   parentId  从哪来
 *   filter    收哪些
 *   landing   放成什么样（immich 节点没有这一项：它不落本地目录）
 *
 * 节点有两种：
 *   folder  往本地目录写
 *   immich  往 Immich 上传。它是终点，不接受下游——
 *           「传上去之后再拷到哪」没有意义，文件已经不在本地了。
 */
const path = require('path');

const { normalizeLanding } = require('./landing');
const { normalizeFilter } = require('./filter');

/** 直接子节点 */
function childrenOf(nodes, id) {
  return nodes.filter((n) => n.parentId === id);
}

/** 没有任何上游的节点（正常只有那张卡） */
function rootsOf(nodes) {
  const ids = new Set(nodes.map((n) => n.id));
  return nodes.filter((n) => !n.parentId || !ids.has(n.parentId) || n.parentId === n.id);
}

/** 自己 + 全部后代，用于禁止把节点挂到自己的子孙下面 */
function subtreeIds(nodes, id) {
  const out = new Set([id]);
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop();
    for (const n of nodes) {
      if (n.parentId === cur && !out.has(n.id)) {
        out.add(n.id);
        stack.push(n.id);
      }
    }
  }
  return out;
}

function depthOf(nodes, node) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  let depth = 0;
  let cur = node;
  const seen = new Set();
  while (cur && cur.parentId && !seen.has(cur.id) && depth <= nodes.length) {
    seen.add(cur.id);
    cur = byId.get(cur.parentId);
    depth += 1;
  }
  return depth;
}

/** 所有边，按上游深度排序 —— 保证上一段跑完再跑下一段 */
function edgeList(flow) {
  const nodes = (flow && flow.nodes) || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = [];
  for (const n of nodes) {
    if (!n.parentId) continue;
    const from = byId.get(n.parentId);
    if (!from || from.id === n.id) continue;
    // 上传是终点：immich 节点不往下传，挂在它后面的节点是数据错误，直接忽略
    if (from.type === 'immich') continue;
    edges.push({ from, to: n, depth: depthOf(nodes, from) });
  }
  edges.sort((a, b) => a.depth - b.depth);
  return edges;
}

/**
 * 把任意来源的 flow 规整成当前模型：
 * 老格式（线性链，没有 parentId）就地迁移成树，缺省属性补齐。
 */
function normalizeFlow(flow) {
  const f = flow && typeof flow === 'object' ? flow : {};
  const nodes = Array.isArray(f.nodes) ? f.nodes.filter(Boolean) : [];
  f.nodes = nodes;
  if (!nodes.length) return f;

  nodes.forEach((n, i) => {
    if (!n.id) n.id = `n${i + 1}`;
  });

  // 老格式是一条链：第 i 个的上游就是第 i-1 个
  const isTree = nodes.some((n) => Object.prototype.hasOwnProperty.call(n, 'parentId'));
  if (!isTree) {
    nodes.forEach((n, i) => {
      n.parentId = i === 0 ? null : nodes[i - 1].id;
    });
  }

  // 坏引用 / 自指 / 环，一律断到根上，别让整条链跑不起来
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const n of nodes) {
    if (!n.parentId) continue;
    if (!byId.has(n.parentId) || n.parentId === n.id) {
      n.parentId = null;
      continue;
    }
    let cur = n;
    let steps = 0;
    while (cur && cur.parentId && steps <= nodes.length) {
      cur = byId.get(cur.parentId);
      steps += 1;
    }
    if (steps > nodes.length) n.parentId = null;
  }

  for (const n of nodes) {
    // 老数据里的「存储卡」节点就地降级成普通文件夹：
    // 卡本来就是一个根下有 DCIM 的目录，不值得单开一种类型
    if (n.type === 'card') {
      n.type = 'folder';
      if (!n.path) n.path = '';
    }

    if (!n.action) n.action = 'copy';

    if (n.type === 'immich') {
      // 上传节点没有本地路径、没有落点规则；它的动作固定是「复制」语义
      n.path = '';
      n.action = 'copy';
      const cfg = n.immich && typeof n.immich === 'object' ? n.immich : {};
      n.immich = {
        server: String(cfg.server || ''),
        apiKey: String(cfg.apiKey || ''),
        insecure: !!cfg.insecure,
      };
      if (!n.filter || !n.filter.mode) n.filter = { mode: 'all', ext: '' };
      else n.filter = normalizeFilter(n.filter);
      delete n.landing;
      continue;
    }

    if (!n.landing || !n.landing.mode) {
      // 从起点接出来的第一层默认按拍摄日期分组，再往后默认保持结构
      const parent = n.parentId ? byId.get(n.parentId) : null;
      const fromStart = !parent || !parent.parentId;
      n.landing = { mode: fromStart ? 'date' : 'mirror', template: '' };
    } else {
      n.landing = normalizeLanding(n.landing);
    }

    if (!n.filter || !n.filter.mode) n.filter = { mode: 'all', ext: '' };
    else n.filter = normalizeFilter(n.filter);
  }

  f.version = 4;
  return f;
}

module.exports = {
  childrenOf,
  rootsOf,
  subtreeIds,
  depthOf,
  edgeList,
  normalizeFlow,
};
