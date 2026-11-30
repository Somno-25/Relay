'use strict';
/**
 * 分流条件。
 *
 * 一个节点可以从上游只收一部分素材——照片走一支、视频走另一支。
 * 条件挂在**接收方节点**上，和落点规则对称：
 *   条件 = 收什么（从上游挑哪些）
 *   落点 = 放成什么样（收进来摆哪）
 * 两条都描述「这个节点怎么接收」，所以都归它自己管。
 */
const path = require('path');

const FILTERS = [
  { id: 'all', label: '全部素材', short: '', hint: '上游有什么就收什么' },
  { id: 'photo', label: '只要照片', short: '照片', hint: '只收 NEF / JPG / TIFF 这类静态图' },
  { id: 'video', label: '只要视频', short: '视频', hint: '只收 MOV / MP4 这类视频文件' },
  { id: 'custom', label: '按扩展名', short: '', hint: '自己写，逗号分隔，例如 nef, dng' },
];

const FILTER_MAP = new Map(FILTERS.map((f) => [f.id, f]));

function normalizeFilter(filter) {
  if (typeof filter === 'string' && filter) return { mode: filter, ext: '' };
  if (filter && typeof filter === 'object' && filter.mode) {
    return { mode: filter.mode, ext: filter.ext || '' };
  }
  return { mode: 'all', ext: '' };
}

/** 'nef, .DNG' → Set(['nef','dng']) */
function parseExt(ext) {
  return new Set(
    String(ext || '')
      .split(/[\s,;]+/)
      .map((s) => s.trim().replace(/^\./, '').toLowerCase())
      .filter(Boolean)
  );
}

function matches(file, filter) {
  const { mode, ext } = normalizeFilter(filter);
  if (mode === 'all') return true;
  if (mode === 'photo') return file.kind === 'photo';
  if (mode === 'video') return file.kind === 'video';
  if (mode === 'custom') {
    const set = parseExt(ext);
    if (!set.size) return false; // 写了「按扩展名」却一个都没填，不要偷偷全收
    return set.has(path.extname(file.src || file.name || '').replace(/^\./, '').toLowerCase());
  }
  return true;
}

function labelOf(filter) {
  const { mode, ext } = normalizeFilter(filter);
  if (mode === 'custom') {
    const list = String(ext || '').trim();
    return list ? `只要 ${list}` : '按扩展名（未填）';
  }
  const f = FILTER_MAP.get(mode);
  return f && mode !== 'all' ? f.label : '';
}

module.exports = { FILTERS, normalizeFilter, matches, labelOf };
