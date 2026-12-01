/**
 * 启动
 *
 * init()：先绑定全部交互，再做耗时数据加载。
 * 顺序错了就会出现「界面出来了但按钮没反应」——已经踩过一次。
 * （从旧的单文件 app.js 按职责拆出，逻辑未改动）
 */
'use strict';
/* ---------- 启动 ---------- */

async function init() {
  viewport = $('viewport');
  world = $('world');
  edgeG = $('edgeG');
  layer = $('layer');

  const meta = await window.api.landingMeta();
  state.presets = meta.presets;
  state.tokens = meta.tokens;
  state.filters = meta.filters;

  const sel = $('selLanding');
  sel.innerHTML = '';
  for (const p of state.presets) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.label;
    sel.appendChild(o);
  }

  const fsel = $('selFilter');
  fsel.innerHTML = '';
  for (const f of state.filters) {
    const o = document.createElement('option');
    o.value = f.id;
    o.textContent = f.label;
    fsel.appendChild(o);
  }

  const chips = $('tokenChips');
  chips.innerHTML = '';
  for (const t of state.tokens) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = t.key;
    b.title = t.desc;
    b.onclick = () => {
      const inp = $('inpTpl');
      const at = inp.selectionStart == null ? inp.value.length : inp.selectionStart;
      inp.value = inp.value.slice(0, at) + t.key + inp.value.slice(at);
      inp.focus();
      inp.selectionStart = inp.selectionEnd = at + t.key.length;
      refreshPreview();
    };
    chips.appendChild(b);
  }

  sel.onchange = syncLandingFields;
  $('inpTpl').oninput = refreshPreview;
  // 改「收哪些」或改扩展名，都会改变和兄弟分支的重叠关系，得重新判断能不能移动
  $('selFilter').onchange = () => {
    syncFilterFields();
    syncMoveAvailability();
  };
  $('inpExt').oninput = syncMoveAvailability;
  $('selParent').onchange = () => {
    syncParentHint();
    syncMoveAvailability();
  };
  $('inpPath').oninput = () => {
    $('pathHint').textContent = '';
    $('pathHint').hidden = true;
  };

  state.flow = await window.api.getFlow();

  applyView();

  /* --- 画布：平移、缩放、空白处双击新建 --- */
  viewport.addEventListener('pointerdown', onViewportDown);
  viewport.addEventListener('pointermove', onViewportMove);
  viewport.addEventListener('pointerup', onViewportUp);
  viewport.addEventListener('pointercancel', onViewportUp);
  viewport.addEventListener('wheel', onWheel, { passive: false });

  viewport.addEventListener('dblclick', (e) => {
    if (e.target.closest('.node') || e.target.closest('.hud') || e.target.closest('.empty-state')) return;
    openAddDialog(null, screenToWorld(e.clientX, e.clientY));
  });

  $('zoomIn').onclick = () => zoomCenter(1.2);
  $('zoomOut').onclick = () => zoomCenter(1 / 1.2);
  $('zoomFit').onclick = fitView;
  $('zoomPct').onclick = () => {
    const r = viewport.getBoundingClientRect();
    zoomAt(1 / view.k, r.left + r.width / 2, r.top + r.height / 2);
  };
  $('btnTidy').onclick = async () => {
    const auto = autoLayout();
    for (const n of state.flow.nodes) {
      const p = auto.get(n.id);
      if (p) {
        n.x = Math.round(p.x);
        n.y = Math.round(p.y);
      }
    }
    selectedEdge = null;
    render();
    fitView();
    await saveFlow();
    setStatus('已按结构重排', '');
  };

  /* --- 键盘：Delete 断开选中的线 --- */
  window.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && selectedEdge) {
      e.preventDefault();
      cutEdge(selectedEdge);
    } else if (e.key === 'Escape' && selectedEdge) {
      selectedEdge = null;
      drawEdges();
    }
  });

  window.api.onFlowProgress(renderRun);
  $('runStop').onclick = () => {
    window.api.cancelFlow();
    $('runStop').disabled = true;
    // 流转期间 #statusLine 是隐藏的，直接在按钮上反馈「正在停止…」才看得见
    $('runStop').textContent = '正在停止…';
  };
  $('btnUndoDel').onclick = undoDelete;

  window.api.onDrivesChanged(() => refresh());


  $('btnPick').onclick = async () => {
    const p = await window.api.pickFolder();
    if (p) {
      $('inpPath').value = p;
      $('pathHint').textContent = '';
      $('pathHint').hidden = true;
      if (!$('inpName').value.trim()) $('inpName').value = baseName(p);
    }
  };
  $('btnKeyToggle').onclick = () => {
    const inp = $('inpKey');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    $('btnKeyToggle').textContent = show ? '隐藏' : '显示';
  };
  $('btnSave').onclick = saveNode;
  $('btnCancel').onclick = () => $('nodeDlg').close();
  $('btnDelete').onclick = async () => {
    const id = state.editingId;
    $('nodeDlg').close();
    await removeNode(id);
  };

  /* 接新节点：先选类型（支持同时插着多张存储卡） */
  $('addCardWrap').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-card-index]');
    if (!btn || btn.disabled) return;
    const id = state.addingTo;
    const idx = Number(btn.dataset.cardIndex) || 0;
    $('addDlg').close();
    await addCardChild(id, idx);
  });
  $('addFolder').onclick = async () => {
    const id = state.addingTo;
    $('addDlg').close();
    await addFolderChild(id);
  };
  $('addImmich').onclick = () => {
    const id = state.addingTo;
    $('addDlg').close();
    addImmichChild(id);
  };
  $('btnAddCancel').onclick = () => $('addDlg').close();

  $('btnTest').onclick = async () => {
    const server = $('inpServer').value.trim();
    const apiKey = $('inpKey').value.trim();
    const insecure = !!$('chkInsecure').checked;
    const hint = $('testHint');
    if (!server && !apiKey) {
      hint.textContent = '先填服务器地址和 API Key';
      hint.className = 'field-hint bad-text';
      return;
    }
    hint.textContent = '正在连接…';
    hint.className = 'field-hint';
    $('btnTest').disabled = true;
    try {
      const r = await window.api.testImmich({ server, apiKey, insecure });
      if (r && r.ok) {
        const bits = ['连接成功'];
        if (r.version) bits.push(`Immich ${r.version}`);
        if (r.user) bits.push(r.user);
        hint.textContent = bits.join(' · ');
        hint.className = 'field-hint ok-text';
      } else {
        hint.textContent = (r && r.error) || '连接失败';
        hint.className = 'field-hint bad-text';
      }
    } catch (err) {
      hint.textContent = err.message;
      hint.className = 'field-hint bad-text';
    } finally {
      $('btnTest').disabled = false;
    }
  };

  /* 引导：第一次打开自动弹一次，之后从左下角的 ? 重看 */
  const TOUR_KEY = 'relay.tour.v1';
  const tourDlg = $('tourDlg');
  tourDlg.addEventListener('close', () => {
    try { localStorage.setItem(TOUR_KEY, '1'); } catch { /* 无痕模式下存不了，无所谓 */ }
  });
  $('btnTourDone').onclick = () => tourDlg.close();
  $('btnHistory').onclick = () => openHistory();
  $('btnHistDone').onclick = () => $('histDlg').close();
  $('histList').addEventListener('click', (e) => {
    const item = e.target.closest('.hist-item.expandable');
    if (item) item.classList.toggle('open');
  });

  $('btnSettings').onclick = async () => {
    try {
      const cfg = await window.api.getConfig();
      $('chkVerify').checked = cfg.verify !== false;
    } catch {
      $('chkVerify').checked = true;
    }
    $('setDlg').showModal();
  };
  $('chkVerify').onchange = async () => {
    const on = $('chkVerify').checked;
    await window.api.saveConfig({ verify: on });
    flash(on ? '已开启校验：每写完一个文件读回来比对' : '已关闭校验：只拷不验，快一倍', '');
  };
  $('btnSetDone').onclick = () => $('setDlg').close();

  $('btnEmptyAdd').onclick = () => openAddDialog(null, null);
  $('btnTour').onclick = () => {
    tourDlg.showModal();
    tourDlg.focus();
  };
  let seenTour = false;
  try { seenTour = localStorage.getItem(TOUR_KEY) === '1'; } catch { seenTour = false; }
  if (!seenTour) setTimeout(() => { tourDlg.showModal(); tourDlg.focus(); }, 350);

  /* 执行菜单 */
  $('runMenu').addEventListener('click', onRunMenuPick);
  document.addEventListener('pointerdown', (e) => {
    if ($('runMenu').hidden) return;
    if (e.target.closest('#runMenu') || e.target.closest('.node-run')) return;
    closeRunMenu();
  }, true);

  /* 主进程自动跑完一支之后，把数字刷一下 */
  if (window.api.onAutoRun) {
    window.api.onAutoRun((d) => {
      refreshPending();
      if (d && d.error) setStatus(`自动执行失败：${d.error}`, 'bad');
    });
  }

  /* 没有「刷新」按钮了，待办数字靠这个循环自己更新 */
  loopPending();


  const patched = ensurePositions();
  if (patched) await saveFlow();
  await refresh();

  // 首次居中：窗口还没显示时量不准，等窗口真正显示再补一次
  fitOnce();
  if (window.api.onWindowShown) window.api.onWindowShown(() => fitOnce());
  window.addEventListener('resize', () => fitOnce());

  setStatus('', '');
}

init();
