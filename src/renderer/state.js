/**
 * 状态与工具
 *
 * 全局状态、常量、小工具，以及「树的读法」。
 * （从旧的单文件 app.js 按职责拆出，逻辑未改动）
 */
'use strict';

const $ = (id) => document.getElementById(id);

// 渲染层出错时别静默：启动流程中断的话，界面会「看起来正常但按钮全没反应」
window.addEventListener('error', (e) => console.error('RENDER-ERROR', e.message));
window.addEventListener('unhandledrejection', (e) => {
  console.error('RENDER-REJECT', (e.reason && e.reason.message) || e.reason);
});
const SVGNS = 'http://www.w3.org/2000/svg';

/* 卡片尺寸。位置由用户自己拖，这几个常数只在「整理」和新建节点落点时会用到 */
const NODE_W = 192;
const NODE_H = 144;
const COL = 300; // 整理时的列间距
const ROW = 180; // 整理时的行间距
const GAP = 18;  // 新建节点避免压住别人的留白

/* 画布：k 是缩放倍数，x/y 是画布原点在视口里的位置 */
const MIN_K = 0.3;
const MAX_K = 2.4;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const state = {
  flow: { nodes: [] },
  pending: {},
  drives: [],
  running: false,
  editingId: null,
  addingTo: null,
  addingAt: null, // 拖线松开时落在画布上的位置
  presets: [],
  tokens: [],
  filters: [],
  lastPresetTpl: '',
};

const view = { x: 0, y: 0, k: 1 };

let viewport;
let world;
let edgeG;
let layer;

let pan = null;          // 空白处拖动平移
let drag = null;         // 拖动节点
let link = null;         // 从端口拉出的连线
let tempPath = null;     // 拉线时的临时虚线
let selectedEdge = null; // 选中的边（存的是下游节点 id）
let saveTimer = 0;

/* Immich 节点的图标：圆形 + 上传箭头。文件夹是 CSS 画的，这个用内联 SVG 更省事 */
const IMMICH_ICON = `<svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true">
  <circle cx="15" cy="15" r="15" fill="#7a5cf0" />
  <path d="M15 21.5V10.5" stroke="#fff" stroke-width="2" stroke-linecap="round" />
  <path d="M10.6 14.8L15 10.2l4.4 4.6" stroke="#fff" stroke-width="2"
        stroke-linecap="round" stroke-linejoin="round" fill="none" />
</svg>`;

/* ---------- 工具 ---------- */

function uid() {
  return `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 路径只留最后两段，前面全是没信息的盘符和用户名 */
function shortPath(p) {
  const str = String(p || '');
  if (!str) return '';
  const parts = str.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return str;
  return `…\\${parts.slice(-2).join('\\')}`;
}

function baseName(p) {
  const parts = String(p).split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : p;
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function setStatus(text, kind) {
  const el = $('statusText');
  el.textContent = text;
  el.className = kind || '';
  const undo = $('btnUndoDel');
  if (undo) undo.hidden = true;
  syncDock();
}

let flashTimer = 0;

/** 设目录前的最后一道闸：和其它节点的目录嵌套 = 素材来源和落点滚雪球 */
async function assertPathOK(p, excludeId, hintEl) {
  const res = await window.api.checkPath({ path: p, excludeId, flow: state.flow });
  if (res && res.conflict) {
    const what = res.conflict === 'same' ? '同一个文件夹'
      : res.conflict === 'inside' ? '在其它节点的文件夹里面'
      : '包含了其它节点的文件夹';
    const msg = `目录和「${res.withNode}」嵌套（${what}）——会把拷进去的文件当成新素材，一轮一轮翻倍，换一个目录`;
    if (hintEl) {
      hintEl.textContent = msg;
      hintEl.hidden = false;
    } else {
      setStatus(msg, 'bad');
    }
    return false;
  }
  if (hintEl) {
    hintEl.textContent = '';
    hintEl.hidden = true;
  }
  return true;
}

/** 一闪而过的提示：设置改完、复制路径这类，不该一直挂在底部 */
function flash(text, kind) {
  setStatus(text, kind);
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    if ($('statusText').textContent === text) setStatus('', '');
  }, 3500);
}

/** 底部只在有话说的时候占地方，平时画布一直顶到底 */
function syncDock() {
  const hasText = !!$('statusText').textContent;
  const runVisible = !$('runBox').hidden;
  $('dock').hidden = !hasText && !runVisible;
}

/** 流转中的进度区（两行 + 进度条）和普通消息（单行）互斥显示 */
function showRun(on) {
  $('runBox').hidden = !on;
  $('statusLine').hidden = on;
  if (on) {
    $('runStop').disabled = false;
    $('runStop').textContent = '停止';
  }
  syncDock();
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 时 ${m % 60} 分`;
}

function setBar(ratio) {
  const pct = Math.max(0, Math.min(1, ratio || 0));
  $('barFill').style.width = `${(pct * 100).toFixed(1)}%`;
  $('statusPct').textContent = `${Math.round(pct * 100)}%`;
}

/* ---------- 树的读法 ---------- */

function childrenOf(id) {
  return state.flow.nodes.filter((n) => n.parentId === id);
}

function nodeById(id) {
  return state.flow.nodes.find((n) => n.id === id) || null;
}

function subtreeIds(id) {
  const out = new Set([id]);
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop();
    for (const n of state.flow.nodes) {
      if (n.parentId === cur && !out.has(n.id)) {
        out.add(n.id);
        stack.push(n.id);
      }
    }
  }
  return out;
}

function landingOf(node) {
  const l = node && node.landing;
  if (l && l.mode) return l;
  return { mode: 'mirror', template: '' };
}

function filterOf(node) {
  const f = node && node.filter;
  if (f && f.mode) return f;
  return { mode: 'all', ext: '' };
}

function landingLabel(node) {
  const p = state.presets.find((x) => x.id === landingOf(node).mode);
  if (!p) return '保持结构';
  return p.short || p.label;
}

/** 卡片上只放最短的说法；条件为「全部」时返回空串，那一行就不显示条件 */
function filterLabel(node) {
  const f = filterOf(node);
  if (f.mode === 'all') return '';
  if (f.mode === 'custom') return String(f.ext || '').trim() || '按扩展名';
  const p = state.filters.find((x) => x.id === f.mode);
  if (!p) return '';
  return p.short || p.label;
}

/* 注意：这里的 childrenOf / subtreeIds 与 core/model.js 的同名函数各有一份
 * （file:// 下渲染层无法 require core），改动任一侧必须核对另一侧。 */
