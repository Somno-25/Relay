/**
 * 弹窗
 *
 * 节点设置、添加节点、设置、历史、引导。
 * （从旧的单文件 app.js 按职责拆出，逻辑未改动）
 */
'use strict';
/* ---------- 历史 ---------- */

const TRIGGER_LABEL = { manual: '手动', interval: '定时', watch: '跟随' };

function fmtWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return `今天 ${hm}`;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`;
  const sameYear = d.getFullYear() === now.getFullYear();
  const md = `${d.getMonth() + 1}-${d.getDate()}`;
  return sameYear ? `${md} ${hm}` : `${d.getFullYear()}-${md}`;
}

/** 旧版本写的记录没有分段信息，降级成一行，别让整页崩掉 */
function legacySummary(h) {
  const parts = [];
  const n = h.fileCount || 0;
  if (n) parts.push(`${n} 个文件`);
  if (h.failedCount) parts.push(`失败 ${h.failedCount} 个`);
  if (h.uploadedCount) parts.push(`上传 ${h.uploadedCount} 个`);
  return parts.join(' · ') || '没有新素材';
}

function renderHistory(list) {
  const box = $('histList');
  $('histSub').textContent = list.length
    ? `最近 ${list.length} 次 · 只记真正动了文件的`
    : '';

  if (!list.length) {
    box.innerHTML = '<p class="hist-empty">还没有记录。流转过一次之后，这里会写下这一支做了什么、落到了哪里。</p>';
    return;
  }

  box.innerHTML = list.map((h) => {
    const when = fmtWhen(h.at || h.finishedAt);
    const tag = TRIGGER_LABEL[h.trigger] || '手动';
    const tagCls = h.trigger === 'interval' ? 'auto' : (h.trigger === 'watch' ? 'watch' : '');

    if (!Array.isArray(h.steps)) {
      return `<div class="hist-item">
        <div class="hist-row">
          <span class="hist-time">${escapeHtml(when)}</span>
          <span class="hist-tag ${tagCls}">${tag}</span>
          <span class="hist-branch">旧记录</span>
          <span class="hist-sum">${escapeHtml(legacySummary(h))}</span>
        </div>
      </div>`;
    }

    const bits = [];
    if (h.copied) bits.push(`流转 ${h.copied}`);
    if (h.uploaded) bits.push(`上传 ${h.uploaded}`);
    if (h.skipped) bits.push(`跳过 ${h.skipped}`);
    if (h.duplicated) bits.push(`图库已有 ${h.duplicated}`);
    const sum = bits.join(' · ') + (h.bytes ? ` · ${fmtBytes(h.bytes)}` : '');
    const failBadge = h.failed ? ` <span class="bad">失败 ${h.failed}</span>` : '';

    const steps = h.steps.map((st) => {
      const n = [];
      if (st.copied) n.push(`${st.copied} 个`);
      if (st.uploaded) n.push(`上传 ${st.uploaded}`);
      if (st.skipped) n.push(`跳过 ${st.skipped}`);
      if (st.failed) n.push(`失败 ${st.failed}`);
      return `<div class="hist-step">
        <span class="flow-path">${escapeHtml(st.from)} → ${escapeHtml(st.to)}</span>
        <span class="dir" title="${escapeHtml(st.dir || '')}">${escapeHtml(st.dir || '上传到图库')}</span>
        <span class="n">${n.join(' · ') || '无变化'}</span>
      </div>`;
    }).join('');

    const fails = (h.failures && h.failures.length)
      ? `<div class="hist-fails">${h.failures.map((f) => `${escapeHtml(f.name)} — ${escapeHtml(f.error)}`).join('<br>')}</div>`
      : '';

    return `<div class="hist-item expandable">
      <div class="hist-row">
        <span class="hist-time">${escapeHtml(when)}</span>
        <span class="hist-tag ${tagCls}">${tag}</span>
        <span class="hist-branch">${escapeHtml(h.branch || '全部')}</span>
        <span class="hist-sum">${sum}${failBadge}</span>
      </div>
      <div class="hist-steps">${steps}</div>
      ${fails}
    </div>`;
  }).join('');
}

async function openHistory() {
  let list = [];
  try {
    list = await window.api.getHistory();
  } catch {
    list = [];
  }
  renderHistory(Array.isArray(list) ? list : []);
  $('histDlg').showModal();
}

/* ---------- 弹窗 ---------- */

let previewTimer = 0;

function refreshPreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    const res = await window.api.previewLanding({
      mode: $('selLanding').value,
      template: $('inpTpl').value,
    });
    const to = $('lpTo');
    if (res && res.error) {
      to.textContent = res.error;
      to.className = 'lp-to bad';
    } else {
      to.textContent = (res && res.dest) || '—';
      to.className = 'lp-to';
    }
  }, 60);
}

function syncLandingFields() {
  const mode = $('selLanding').value;
  const preset = state.presets.find((p) => p.id === mode);
  $('landingHint').textContent = preset ? preset.hint : '';
  const custom = mode === 'custom';
  $('tplField').hidden = !custom;

  if (custom) {
    if (!$('inpTpl').value.trim()) $('inpTpl').value = state.lastPresetTpl || (preset ? preset.tpl : '{name}');
  } else if (preset) {
    state.lastPresetTpl = preset.tpl;
  }

  refreshPreview();
}

function syncFilterFields() {
  const f = state.filters.find((x) => x.id === $('selFilter').value);
  $('filterHint').textContent = f ? f.hint : '';
  $('extField').hidden = $('selFilter').value !== 'custom';
}

/** 上游有多个下游时不允许「移动」，否则先跑的一支会把源删掉 */
/**
 * 上游有多个下游时，只有「收的素材不重叠」才允许移动。
 *
 * 判断逻辑不在这里——引擎里那份是运行时真正执行的那份，两处各写一份迟早对不上。
 * 这里只负责问一句、把结果画到界面上。
 */
let moveSeq = 0;

async function syncMoveAvailability() {
  const node = nodeById(state.editingId);
  if (!node) return;

  const seq = (moveSeq += 1);
  let res = null;
  try {
    res = await window.api.canMove({
      flow: state.flow,
      nodeId: node.id,
      parentId: $('selParent').value || null,
      filter: { mode: $('selFilter').value, ext: $('inpExt').value },
    });
  } catch {
    res = null;
  }
  // 连续改条件时会连发几次，只认最后一次的答案
  if (seq !== moveSeq) return;

  const blocker = res && res.blocker;
  $('rdoMove').disabled = !!blocker;
  $('actionHint').hidden = !blocker;
  if (blocker) {
    $('actionHint').textContent = `和「${blocker.name}」收的素材有重叠，这一路只能复制`;
    if ($('rdoMove').checked) {
      document.querySelector('input[name="act"][value="copy"]').checked = true;
    }
  }
}

function syncParentHint() {
  const val = $('selParent').value;
  $('parentHint').textContent = val ? '改上游会移动整条分支' : '作为起点节点（无上游）';
}

function openNodeDialog(id) {
  const node = nodeById(id);
  if (!node) return;
  state.editingId = id;

  const isImmich = node.type === 'immich';
  const isFolder = !isImmich;

  $('dlgTitle').textContent = isImmich ? 'Immich 图库' : '文件夹';
  $('inpName').value = node.name || '';
  $('inpPath').value = node.path || '';
  $('pathHint').textContent = '';
  $('pathHint').hidden = true;

  // 三种节点的表单完全不同：路径 / 服务器 / 都不是
  $('pathField').hidden = !isFolder;
  $('immichField').hidden = !isImmich;
  $('immichNote').hidden = !isImmich;
  $('landingField').hidden = !isFolder;
  $('landingPreview').hidden = !isFolder;
  $('actionField').hidden = !isFolder;
  $('tplField').hidden = true;
  $('extField').hidden = true;
  $('parentField').hidden = false;
  $('filterField').hidden = false;
  $('btnDelete').hidden = false;

  if (isImmich) {
    $('inpServer').value = (node.immich && node.immich.server) || '';
    $('inpKey').value = (node.immich && node.immich.apiKey) || '';
    $('inpKey').type = 'password';
    $('btnKeyToggle').textContent = '显示';
    $('chkInsecure').checked = !!(node.immich && node.immich.insecure);
    $('testHint').textContent = '';
    $('testHint').className = 'field-hint';
  }

  {
    // 上游候选：不能是自己，不能是自己的子孙（会成环），也不能是图库节点（上传是终点）
    const banned = subtreeIds(node.id);
    const candidates = state.flow.nodes.filter((n) => !banned.has(n.id) && n.type !== 'immich');
    const sel = $('selParent');
    sel.innerHTML = '';

    // 始终保留「无（作为起点）」选项：否则多支线场景下编辑起点卡片时，
    // select 会自动落到 candidates[0]，点保存就会把整条起点树静默挂到别的节点下面
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = '（无 · 作为起点）';
    sel.appendChild(noneOpt);

    for (const c of candidates) {
      const o = document.createElement('option');
      o.value = c.id;
      o.textContent = c.name;
      sel.appendChild(o);
    }
    sel.value = node.parentId && candidates.some((c) => c.id === node.parentId)
      ? node.parentId
      : '';
    syncParentHint();

    const f = filterOf(node);
    $('selFilter').value = f.mode;
    $('inpExt').value = f.ext || '';
    syncFilterFields();

    if (isFolder) {
      const l = landingOf(node);
      $('selLanding').value = l.mode;
      $('inpTpl').value = l.template || '';
      syncLandingFields();

      const act = node.action || 'copy';
      document.querySelectorAll('input[name="act"]').forEach((r) => {
        r.checked = r.value === act;
      });
      syncMoveAvailability();
    }
  }

  $('nodeDlg').showModal();
}

async function saveNode() {
  const node = nodeById(state.editingId);
  if (!node) return;

  const name = $('inpName').value.trim();
  if (name) node.name = name;

  if (node.type === 'immich') {
    node.immich = {
      server: $('inpServer').value.trim(),
      apiKey: $('inpKey').value.trim(),
      insecure: !!$('chkInsecure').checked,
    };
    node.parentId = $('selParent').value || null;
    node.filter = {
      mode: $('selFilter').value || 'all',
      ext: $('selFilter').value === 'custom' ? $('inpExt').value.trim() : '',
    };
    // 上传节点没有落点，也不存在「移动」语义
    node.path = '';
    node.action = 'copy';
    delete node.landing;
    if (!node.name) node.name = 'Immich';
  } else if (node.type === 'folder') {
    const newPath = $('inpPath').value.trim();
    // 报错直接显示在弹窗内路径输入框下方，不再写到底层被遮罩挡住的状态栏
    if (newPath && !(await assertPathOK(newPath, node.id, $('pathHint')))) return;
    node.path = newPath;
    node.parentId = $('selParent').value || null;

    node.filter = {
      mode: $('selFilter').value || 'all',
      ext: $('selFilter').value === 'custom' ? $('inpExt').value.trim() : '',
    };

    const mode = $('selLanding').value || 'mirror';
    node.landing = { mode, template: mode === 'custom' ? $('inpTpl').value.trim() : '' };

    const picked = document.querySelector('input[name="act"]:checked');
    node.action = picked ? picked.value : 'copy';

    if (!node.name) node.name = baseName(node.path);
  }

  $('nodeDlg').close();
  await saveFlow();
  await refresh();
}
