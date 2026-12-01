'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell, Notification, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

const { createStore } = require('./core/store');
const { createLedger } = require('./core/ledger');
const { findCards, volumeSerial } = require('./core/drives');
const {
  runFlow, pathConflict, summarizeRun, worthRecording, pendingByNode, chainIds, moveBlockers, setLedger,
} = require('./core/flow');
const { decideInterval, decideWatch } = require('./core/scheduler');
const immich = require('./core/immich');
const { PRESETS, TOKENS, preview } = require('./core/landing');
const { FILTERS } = require('./core/filter');
const { normalizeFlow } = require('./core/model');
const { makePng } = require('./core/icon');

const isDev = !app.isPackaged;

let win = null;
let tray = null;
let store = null;
let ledger = null;
let quitting = false;
let busy = false;
let cancelFlag = false;  // 流转中置 true：当前文件拷完就停，不回滚已完成的部分
let lastCards = [];

const dataDir = isDev
  ? path.join(__dirname, '..', 'data')
  : path.join(app.getPath('userData'), 'photo-flow');

function iconFor(size) {
  return nativeImage.createFromBuffer(makePng(size));
}

/**
 * 启动日志。双击没反应这类问题，光看进程在不在判断不出来，
 * 落一行到 data/boot.log 才能知道是窗口没 show、页面没加载还是托盘崩了。
 * 写不了也不能影响启动，所以整段吞异常。
 */
function bootLog(msg) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'boot.log');
    try {
      // 免得启动日志无声无息长到几 MB
      if (fs.statSync(file).size > 200 * 1024) fs.writeFileSync(file, '');
    } catch { /* 文件还不存在 */ }
    // 本地时间：ISO 串是 UTC，日志里差 8 小时会把人看懵
    const t = new Date().toTimeString().slice(0, 8);
    fs.appendFileSync(file, `${t}  ${msg}\n`);
  } catch { /* ignore */ }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 820,
    minHeight: 560,
    show: false,
    backgroundColor: '#f5f6f7',
    title: 'Relay',
    icon: iconFor(64),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  let shown = false;
  const reveal = (why) => {
    if (shown || !win || win.isDestroyed()) return;
    shown = true;
    win.show();
    win.focus();
    bootLog(`window shown (${why})`);
    // 窗口隐藏时渲染层量到的视口尺寸不可靠，算出来的居中偏移会把节点推到视口外。
    // 真正显示之后再让页面自己重新居一次。
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      win.webContents.send('window:shown');
    }, 150);
  };

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // ready-to-show 在某些情况下不触发（页面加载失败、渲染进程崩掉），
  // 那样用户只看到托盘图标、没有任何界面。所以再挂两道兜底。
  win.once('ready-to-show', () => reveal('ready-to-show'));
  win.webContents.once('did-finish-load', () => setTimeout(() => reveal('did-finish-load'), 250));
  setTimeout(() => reveal('timeout'), 600);

  win.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
    bootLog(`did-fail-load ${code} ${desc} ${url} main=${isMain}`);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    bootLog(`render-process-gone ${JSON.stringify(details)}`);
  });
  win.webContents.on('console-message', (...args) => {
    // Electron 45 起是 (event, details)，老版本是 (event, level, message)
    const d = args[1];
    const level = d && typeof d === 'object' ? d.level : d;
    const msg = d && typeof d === 'object' ? d.message : args[2];
    if (level === 'error' || level === 3) bootLog(`renderer error: ${msg}`);
  });

  // 开发辅助：PHOTOCOPY_SHOT=<png 路径> 启动时截一张图然后退出，用于验证界面
  // 可选 PHOTOCOPY_SHOT_JS：截图前先执行一段页面脚本（例如打开设置弹窗）
  if (process.env.PHOTOCOPY_SHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          if (process.env.PHOTOCOPY_SHOT_JS) {
            await win.webContents.executeJavaScript(process.env.PHOTOCOPY_SHOT_JS);
            await new Promise((r) => setTimeout(r, 500));
          }
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.PHOTOCOPY_SHOT, img.toPNG());
        } catch (err) {
          console.error('截图失败：', err.message);
        } finally {
          quitting = true;
          app.quit();
        }
      }, 1800);
    });
  }

  // 关窗口 = 收到托盘，程序继续活着（托盘常驻的前提）
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
}

function showWindow() {
  if (!win || win.isDestroyed()) {
    win = null;
    return createWindow();
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.moveTop();
  win.focus();
}

function createTray() {
  try {
    // 32px 给高 DPI 用，Windows 会自己缩到托盘槽位；16px 在 150% 缩放下会糊
    tray = new Tray(iconFor(32));
    tray.setToolTip('Relay');
    tray.on('double-click', showWindow);
    tray.on('click', showWindow);
    refreshTrayMenu();
    bootLog('tray ready');
  } catch (err) {
    bootLog(`tray failed: ${err.message}`);
  }
}

function refreshTrayMenu() {
  if (!tray) return;
  const cards = lastCards;

  // 可点的项放最上面。原来第一项是 disabled 的插卡状态，
  // 右键点开只看到一行灰字，会以为菜单是坏的。
  const items = [
    { label: '打开面板', click: showWindow },
    {
      label: '打开数据目录',
      click: () => { if (dataDir) shell.openPath(dataDir); },
    },
    { type: 'separator' },
    { label: cards.length ? `已插卡：${cards.join(' ')}` : '未检测到卡', enabled: false },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ];
  try {
    tray.setContextMenu(Menu.buildFromTemplate(items));
  } catch (err) {
    bootLog(`tray menu failed: ${err.message}`);
  }
}

function notify(title, body) {
  if (!Notification.isSupported()) return;
  new Notification({ title, body, icon: iconFor(64) }).show();
}

/** 轮询盘符：只 stat DCIM 目录，开销可忽略 */
let polling = false;

async function pollCards() {
  // 上一次还没扫完就别叠加：网络盘偶尔会慢到超过 3 秒的轮询间隔
  if (polling) return;
  polling = true;
  try {
    const cards = await findCards();
    if (cards.join(',') === lastCards.join(',')) return;
    const added = cards.filter((c) => !lastCards.includes(c));
    lastCards = cards;
    refreshTrayMenu();
    if (win && !win.isDestroyed()) win.webContents.send('drives:changed', cards);
    if (added.length) notify('检测到存储卡', `${added.join(' ')} 已插入，双击图标开始`);
  } catch (err) {
    bootLog(`pollCards failed: ${err.message}`);
  } finally {
    polling = false;
  }
}

/* ---------- 自动执行 ---------- */

// 到点时间只放内存：重启后重新算一个周期，不会一开机就全量跑一遍
const nextRunAt = new Map();
// 两个间隔都留了环境变量，验证调度器时不用真的等 15 分钟
const TICK_MS = Number(process.env.RELAY_TICK_MS) || 30000;
const WATCH_INTERVAL = Number(process.env.RELAY_WATCH_MS) || 60 * 1000;

/** flow 里那些「设了自动、而且确实是末端」的节点 */
function autoTargets(flow) {
  const hasChild = new Set(flow.nodes.map((n) => n.parentId).filter(Boolean));
  return flow.nodes.filter((n) => (
    n.run
    && (n.run.mode === 'interval' || n.run.mode === 'watch')
    && n.type !== 'card'
    && !hasChild.has(n.id)
  ));
}

async function autoRun(flow, node, opts = {}) {
  if (busy) return;
  busy = true;
  cancelFlag = false;
  try {
    if (opts.onlyIfPending) {
      const chain = chainIds(flow.nodes, node.id);
      const pend = await pendingByNode(flow);
      let waiting = 0;
      for (const id of chain) waiting += (pend[id] && pend[id].pending) || 0;
      if (!waiting) return;
    }

    const cfg = store.getConfig();
    const startedAt = Date.now();
    const reports = await runFlow(flow, {
      verify: cfg.verify,
      onlyTo: node.id,
      isCancelled: () => cancelFlag,
      onProgress: (p) => {
        if (win && !win.isDestroyed()) win.webContents.send('flow:progress', p);
      },
    });
    if (ledger) ledger.flush();

    // 没人盯着的时候跑的，更得记一笔：不然「昨天它自己跑了吗」永远查不到
    const summary = summarizeRun(reports, {
      trigger: node.run.mode,
      branch: node.name,
      ms: Date.now() - startedAt,
    });
    if (worthRecording(summary)) store.addHistory(summary);

    const ok = summary.copied + summary.uploaded;
    bootLog(`auto run ${node.name}: ${ok} file(s)`);
    if (ok) notify('Relay', `「${node.name}」自动流转 ${ok} 个文件`);
    if (win && !win.isDestroyed()) win.webContents.send('flow:auto', { nodeId: node.id, ok });
  } catch (err) {
    bootLog(`auto run failed (${node.name}): ${err.message}`);
    if (win && !win.isDestroyed()) {
      win.webContents.send('flow:auto', { nodeId: node.id, error: err.message });
    }
  } finally {
    busy = false;
  }
}

async function tickScheduler() {
  if (busy) return;
  let flow;
  try {
    flow = normalizeFlow(store.getFlow());
  } catch (err) {
    bootLog(`scheduler read flow failed: ${err.message}`);
    return;
  }

  const targets = autoTargets(flow);
  for (const key of [...nextRunAt.keys()]) {
    if (!targets.some((t) => t.id === key)) nextRunAt.delete(key);
  }
  if (!targets.length) return;

  const now = Date.now();
  for (const node of targets) {
    // 该不该跑由 core 里那两行纯函数说了算，这里只管照着做
    const last = nextRunAt.get(node.id) || 0;
    if (node.run.mode === 'interval') {
      const d = decideInterval(node, last, now);
      nextRunAt.set(node.id, d.nextAt);
      if (d.run) await autoRun(flow, node);
    } else if (node.run.mode === 'watch') {
      const d = decideWatch(last, now, WATCH_INTERVAL);
      nextRunAt.set(node.id, d.nextAt);
      if (d.run) await autoRun(flow, node, { onlyIfPending: true });
    }
  }
}

function registerIpc() {
  ipcMain.handle('config:get', () => store.getConfig());

  ipcMain.handle('config:save', (_e, patch) => store.saveConfig(patch));

  ipcMain.handle('drive:list', async () => {
    // 开发调试：用 PHOTOCOPY_MOCK 指向一个含 DCIM 的假卡目录
    if (process.env.PHOTOCOPY_MOCK) {
      return [{ drive: 'MOCK:', serial: 'A1B2-C3D4', path: process.env.PHOTOCOPY_MOCK }];
    }
    // path 是真要写进节点里的目录，盘符只是给人看的
    const list = [];
    for (const drive of await findCards()) {
      list.push({ drive, serial: await volumeSerial(drive), path: `${drive}\\` });
    }
    return list;
  });

  ipcMain.handle('history:list', () => store.getHistory());

  /* ---------- 工作流 ---------- */

  ipcMain.handle('flow:get', () => normalizeFlow(store.getFlow()));
  ipcMain.handle('flow:save', (_e, flow) => store.saveFlow(normalizeFlow(flow)));

  /* ---------- 规则元数据 ---------- */

  ipcMain.handle('rules:meta', () => ({ presets: PRESETS, tokens: TOKENS, filters: FILTERS }));

  // 「这一路能不能移动」只有一套判断逻辑，就在 core 里；界面不再自己算一遍
  ipcMain.handle('flow:canMove', (_e, payload) => {
    try {
      // 优先用界面带上来的那份：可能刚拖过卡片还没存盘
      const flow = (payload && payload.flow) || store.getFlow();
      const blocker = moveBlockers(flow, payload && payload.nodeId, {
        parentId: payload && payload.parentId,
        filter: payload && payload.filter,
      });
      return { blocker: blocker ? { name: blocker.name } : null };
    } catch (err) {
      return { error: err.message };
    }
  });

  // 界面里改规则时实时预览，规则引擎只有一份（core/landing.js）
  ipcMain.handle('landing:preview', (_e, landing) => preview(landing));

  ipcMain.handle('dialog:pickFolder', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择这个节点的文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths.length) return '';
    return r.filePaths[0];
  });

  /* ---------- Immich ---------- */

  // 弹窗里点「测试」时直接验，不落盘——免得用户填错就存进去了
  ipcMain.handle('immich:test', async (_e, { server, apiKey, insecure }) => {
    try {
      return await immich.ping({ server, apiKey, insecure: !!insecure });
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // 每个节点（除根）还有多少待流转。卡只扫一次，分叉的几条边共用那份结果
  ipcMain.handle('flow:pending', async () => {
    const flow = normalizeFlow(store.getFlow());
    try {
      return await pendingByNode(flow);
    } catch (err) {
      return { __error: err.message };
    }
  });

  // 设置目录前先查一圈：和别的节点（尤其上下游）嵌套会滚雪球
  ipcMain.handle('path:check', (_e, payload) => {
    try {
      // 优先用界面传入的实时流程，避免和刚拖动/新建还没落盘的节点口径不一致
      const f = normalizeFlow((payload && payload.flow) || store.getFlow());
      const exclude = payload && payload.excludeId;
      for (const n of f.nodes) {
        if (n.id === exclude || n.type === 'immich') continue;
        const rel = pathConflict(payload && payload.path, n.path);
        if (rel) return { conflict: rel, withNode: n.name };
      }
      return { conflict: null };
    } catch (err) {
      return { conflict: null, error: err.message };
    }
  });

  ipcMain.handle('flow:cancel', () => {
    cancelFlag = true;
    return true;
  });

  ipcMain.handle('flow:run', async (e, payload) => {
    if (busy) return { error: '正在流转中，请等这一轮结束' };
    busy = true;
    cancelFlag = false;
    const startedAt = Date.now();
    try {
      // payload 可以是 flow 本身（老调用），也可以是 { flow, onlyTo }
      const flowArg = payload && payload.nodes ? payload : (payload && payload.flow);
      const onlyTo = payload && payload.onlyTo;
      const flow = normalizeFlow(flowArg || store.getFlow());
      const cfg = store.getConfig();
      const reports = await runFlow(flow, {
        verify: cfg.verify,
        onlyTo,
        isCancelled: () => cancelFlag,
        onProgress: (p) => {
          if (!e.sender.isDestroyed()) e.sender.send('flow:progress', p);
        },
      });

      const branchName = onlyTo
        ? (flow.nodes.find((n) => n.id === onlyTo) || {}).name || ''
        : '全部';
      const summary = summarizeRun(reports, {
        trigger: 'manual',
        branch: branchName,
        ms: Date.now() - startedAt,
      });
      const {
        copied: copiedCount, uploaded: uploadedCount, duplicated: duplicatedCount,
        failed: failCount, bytes,
      } = summary;

      if (ledger) ledger.flush();
      if (worthRecording(summary)) store.addHistory(summary);

      if (copiedCount || uploadedCount || failCount) {
        const parts = [];
        if (copiedCount) parts.push(`流转 ${copiedCount} 个`);
        if (uploadedCount) parts.push(`上传 ${uploadedCount} 个`);
        if (duplicatedCount) parts.push(`图库已有 ${duplicatedCount} 个`);
        if (failCount) parts.push(`失败 ${failCount} 个`);
        notify(
          failCount ? '完成，但有失败' : '完成',
          parts.length ? parts.join('，') : '没有新素材'
        );
      }
      return {
        reports, summary, cancelled: cancelFlag, okCount: copiedCount + uploadedCount,
        failCount, bytes, uploadedCount, duplicatedCount, copiedCount,
      };
    } catch (err) {
      return { error: err.message, code: err.code };
    } finally {
      busy = false;
    }
  });

  ipcMain.handle('shell:open', (_e, p) => {
    if (p) return shell.openPath(p);
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  bootLog('another instance is running, this one quits');
  app.quit();
} else {
  app.on('second-instance', () => {
    bootLog('second-instance: showing existing window');
    showWindow();
  });

  app.whenReady().then(() => {
    bootLog(`--- start (cwd=${process.cwd()}) ---`);
    store = createStore(dataDir, { log: bootLog });
    // 预读一次三个持久化文件：createStore 是惰性的，不先读的话 store.corrupted 在这里是空的
    store.getConfig();
    store.getFlow();
    store.getHistory();
    ledger = createLedger(path.join(dataDir, 'immich-ledger.json'));
    setLedger(ledger);
    registerIpc();
    createWindow();
    bootLog('window object created');
    createTray();
    // 有文件读坏过就别装作没事：告诉用户备份在哪，程序用的是默认值
    if (store.corrupted.length) {
      const names = store.corrupted.map((c) => `${c.file} → ${c.backup}`).join('；');
      notify('有文件读不出来，已另存备份', `${names}。程序已用默认值继续，原文件没被覆盖。`);
    }

    setTimeout(pollCards, 600);
    setInterval(pollCards, 3000);
    // 30 秒看一次有没有到点的自动任务；定点执行本身在 tickScheduler 里判断
    setInterval(tickScheduler, TICK_MS);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    quitting = true;
    if (ledger) ledger.flush();
  });
  app.on('window-all-closed', () => { /* 托盘常驻，不退出 */ });
}
