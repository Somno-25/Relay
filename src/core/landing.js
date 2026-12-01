'use strict';
/**
 * 落点规则。
 *
 * 一个节点的落点规则决定「上游的文件进来之后，在这层里摆成什么样」。
 * 规则属于接收方（下游节点），因为它描述的是「收进来怎么放」。
 *
 * 内置 7 种，覆盖绝大多数习惯；不够用就选「自定义模板」，
 * 模板由占位符拼成，本质和内置的几种是同一套引擎。
 */
const path = require('path');

const PRESETS = [
  {
    id: 'mirror',
    label: '保持结构',
    short: '保持结构',
    hint: '沿用上游的子目录，只换根目录',
    tpl: '{rel}',
  },
  {
    id: 'date',
    label: '按拍摄日期分组',
    short: '按日期分组',
    hint: '年 > 日，一天一个文件夹',
    tpl: '{yyyy}\\{yyyy}-{mm}-{dd}\\{name}',
  },
  {
    id: 'dateFlat',
    label: '按拍摄日期平铺',
    short: '按日期平铺',
    hint: '只要一层日期目录，不要年份包一层',
    tpl: '{yyyy}-{mm}-{dd}\\{name}',
  },
  {
    id: 'month',
    label: '按年月归档',
    short: '按年月',
    hint: '月份粒度，适合长期存档',
    tpl: '{yyyy}\\{yyyy}-{mm}\\{name}',
  },
  {
    id: 'kind',
    label: '按素材类型分开',
    short: '按类型',
    hint: '照片和视频各一个文件夹',
    tpl: '{kind}\\{name}',
  },
  {
    id: 'flat',
    label: '全部平铺',
    short: '平铺',
    hint: '不分层，全放在这一层的根目录',
    tpl: '{name}',
  },
  {
    id: 'custom',
    label: '自定义模板',
    short: '自定义',
    hint: '用占位符自己拼',
    tpl: '{yyyy}\\{name}',
  },
];

const PRESET_MAP = new Map(PRESETS.map((p) => [p.id, p]));

/** 自定义模板里可以用的占位符 */
const TOKENS = [
  { key: '{yyyy}', desc: '年 2026' },
  { key: '{mm}', desc: '月 11' },
  { key: '{dd}', desc: '日 29' },
  { key: '{date}', desc: '2026-11-29' },
  { key: '{name}', desc: '文件名含扩展名' },
  { key: '{base}', desc: '文件名不含扩展名' },
  { key: '{ext}', desc: '扩展名 NEF' },
  { key: '{kind}', desc: '照片 / 视频' },
  { key: '{dir}', desc: '上游子目录' },
  { key: '{rel}', desc: '上游完整相对路径' },
];

const DATE_TOKEN = /\{(yyyy|yy|mm|dd|date)\}/i;

/** 把节点上存的 landing 规整成 { mode, template } */
function normalizeLanding(landing) {
  if (typeof landing === 'string' && landing) return { mode: landing, template: '' };
  if (landing && typeof landing === 'object' && landing.mode) {
    return { mode: landing.mode, template: landing.template || '' };
  }
  return { mode: 'mirror', template: '' };
}

function templateOf(landing) {
  const { mode, template } = normalizeLanding(landing);
  if (mode === 'custom') return (template || '').trim() || '{name}';
  const preset = PRESET_MAP.get(mode);
  return preset ? preset.tpl : PRESETS[0].tpl;
}

function requiresDate(landing) {
  return DATE_TOKEN.test(templateOf(landing));
}

function labelOf(landing) {
  const { mode } = normalizeLanding(landing);
  const preset = PRESET_MAP.get(mode);
  return preset ? preset.label : '保持结构';
}

/* Windows 文件名里的非法字符，一律换成下划线 */
const ILLEGAL = /[<>:"|?*\u0000-\u001f]/g;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function sanitizeSegment(s) {
  let out = String(s).replace(ILLEGAL, '_').trim().replace(/[. ]+$/, '');
  if (!out) out = '_';
  if (RESERVED.test(out.replace(/\.[^.]*$/, ''))) out = `_${out}`;
  return out;
}

function fileBase(file) {
  return path.basename(file.src || file.rel || file.name || '');
}

/**
 * 按模板算出这个文件在下游节点里的相对落点。
 * 返回的是相对路径（不含下游根目录），分隔符用系统分隔符。
 */
function applyTemplate(tpl, file) {
  const base = fileBase(file);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const relRaw = String(file.rel || base).split(/[\\/]+/).filter(Boolean).join('\\');
  const dirRaw = relRaw.includes('\\') ? relRaw.slice(0, relRaw.lastIndexOf('\\')) : '';
  const [y = '', m = '', d = ''] = String(file.date || '').split('-');

  const map = {
    yyyy: y,
    yy: y ? y.slice(-2) : '',
    mm: m,
    dd: d,
    date: y ? `${y}-${m}-${d}` : '',
    name: base,
    base: stem,
    ext: ext.replace(/^\./, ''),
    kind: file.kind === 'video' ? '视频' : '照片',
    dir: dirRaw,
    rel: relRaw,
  };

  const filled = String(tpl || '{name}').replace(/\{(\w+)\}/g, (whole, key) => {
    const k = key.toLowerCase();
    return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : whole;
  });

  // 占位符可能解析成空串（比如 {dir}），空段直接丢掉，免得留下多余的分隔符
  const parts = filled
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..')
    .map(sanitizeSegment);

  if (!parts.length) return sanitizeSegment(base);
  return parts.join(path.sep);
}

function resolveRel(file, landing) {
  return applyTemplate(templateOf(landing), file);
}

const SAMPLE = {
  src: 'DSC_0001.NEF',
  rel: '100NIKON\\DSC_0001.NEF',
  kind: 'photo',
  date: '2026-11-29',
};

/** 给界面用的预览：拿一个样例文件套一遍规则 */
function preview(landing, sample) {
  const f = Object.assign({}, SAMPLE, sample || {});
  try {
    return { dest: resolveRel(f, landing), template: templateOf(landing) };
  } catch (err) {
    return { error: err.message, template: templateOf(landing) };
  }
}

module.exports = {
  PRESETS,
  TOKENS,
  normalizeLanding,
  templateOf,
  requiresDate,
  labelOf,
  resolveRel,
  applyTemplate,
  preview,
};
