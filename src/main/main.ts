import { app, BrowserWindow, clipboard, ipcMain, Menu, Tray, nativeImage, screen, globalShortcut, shell } from 'electron';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { Store } from './store';
import { CodexAdapter } from './adapters/codex';
import { DshAdapter } from './adapters/dsh';
import { WorkBuddyAdapter } from './adapters/workbuddy';
import { DevinAdapter } from './adapters/devin';
import { AgentAdapter, AgentSession, SourceStatus } from './adapters/types';
import { reconcile, sameSnapshot, ViewSnapshot } from './reconcile';
import { AutoCollapse } from './autocollapse';
import { readQuota } from './quota';
import { QuotaState } from './adapters/types';
import { showToolboxMenu, installToolIpc, openTool, TOOLS } from './tools';
import { initUpdater, checkForUpdates, installUpdaterIpc, getAvailableVersion, setUpdaterStateListener, setUpdaterProgressListener, downloadNow } from './updater';
import { installLanIpc } from './lan/ipc';
import { lanManager } from './lan/lan';
import { EdgeButton } from './edge';

const WIDTH = 362;
const HEADER_H = 42;
const FOOTER_H = 30;
const ITEM_H = 53;
const LIST_PAD = 5;
const EMPTY_H = 74;
/**
 * 列表高度上限（约 11 条）。
 *
 * 卡片是按内容自适应的，但条数一多窗口会长到屏幕外：实测 30 条 = 972px、
 * 50 条 = 1988px，而 1280 屏可用高度只有 1232px —— 底部条目永远看不到。
 * 超过上限时改由列表内部滚动（style.css 的 `.p-list` 同步设了 max-height）。
 *
 * 取 600 而不是 538：11 条是「10 条未完成 + 1 行已完成折叠」的常见上限，
 * 这样折叠行不会被挤出视野。整窗 600+42+30 = 672px，768p 笔记本仍放得下。
 */
const LIST_MAX_H = 600;
/**
 * Windows 上 BrowserWindow 存在一个约 38px 的最小高度下限（实测请求 24/30/32/34/36
 * 都只能得到 38）。所以折叠态按 38 设计，内容区 32 + 上下各 3px 透明留白，
 * 视觉上仍是细条，且不会因为抢不到高度而出现内容裁切。
 */
const MINI_H = 40;

const isDev = process.argv.includes('--dev');
const packagedEdgePreview = app.isPackaged && require(path.join(app.getAppPath(), 'package.json')).agentPulseEdgePreview === true;
const isolatedPreview = packagedEdgePreview || process.argv.includes('--edge-preview');
const edgeMode = app.isPackaged || isolatedPreview;
const panelWidth = edgeMode ? 414 : WIDTH;

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let store: Store;
let lastSnapshot: ViewSnapshot | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let watchers: fs.FSWatcher[] = [];
let watchDebounce: NodeJS.Timeout | null = null;
let quitting = false;
let lastRenderedHeight = 0;
let quotaCache: QuotaState | undefined;
let quotaTimer: NodeJS.Timeout | null = null;
let edge: EdgeButton | undefined;
let panelMenuOpen = false;

const adapters: AgentAdapter[] = [new CodexAdapter(), new DshAdapter(), new WorkBuddyAdapter(), new DevinAdapter()];

/* ------------------------------------------------------------------ */
/* 采集                                                                */
/* ------------------------------------------------------------------ */

function collect(): ViewSnapshot {
  const sessions: AgentSession[] = [];
  const sources: SourceStatus[] = [];

  for (const a of adapters) {
    let ok = false;
    let err: string | undefined;
    let rows: AgentSession[] = [];
    try {
      ok = a.detect();
      if (ok) rows = a.snapshot();
    } catch (e: any) {
      err = e?.message ?? String(e);
      rows = [];
    }
    sessions.push(...rows);
    sources.push({ id: a.id, label: a.label, ok, count: rows.length, error: err });
  }

  const snap = reconcile(sessions, sources, store);
  // 额度用独立定时器算（低频），这里只贴上去，不阻塞列表的 2s 刷新
  if (quotaCache) snap.quota = quotaCache;
  // 局域网通信未读总数（无需 LAN 服务启动也能读，直接查 lan.db）
  try {
    snap.lanUnread = lanManager.getTotalUnread();
  } catch {
    snap.lanUnread = 0;
  }
  store.pruneKeys(new Set(sessions.map((s) => s.key)));
  return snap;
}

/* ------------------------------------------------------------------ */
/* 额度（独立低频定时器）                                               */
/* ------------------------------------------------------------------ */

/**
 * 为什么独立跑：读 rollout 尾部有 I/O，不该阻塞列表的 2s 轮询。
 * 额度百分比变化得很慢，60 秒查一次足够。
 */
const QUOTA_INTERVAL = 60_000;

function refreshQuota(): void {
  try {
    quotaCache = readQuota();
  } catch (e) {
    console.error('[pulse] quota read failed', e);
    quotaCache = undefined;
  }

  /*
   * 不要调 refresh() —— 那会重跑全部适配器。额度只是「贴到已有快照上」，
   * 所以直接把新值塞进 lastSnapshot 再重推一次即可。
   */
  if (!lastSnapshot) return;
  const prevPct = lastSnapshot.quota?.primary.usedPct;
  lastSnapshot.quota = quotaCache;

  if (prevPct !== lastSnapshot.quota?.primary.usedPct && win && !win.isDestroyed()) {
    win.webContents.send('pulse:update', lastSnapshot);
  }
}

function scheduleQuota(): void {
  if (quotaTimer) clearInterval(quotaTimer);
  setTimeout(() => {
    refreshQuota();
    quotaTimer = setInterval(refreshQuota, QUOTA_INTERVAL);
  }, 1500);
}

function refresh(force = false): void {
  const snap = collect();
  const changed = force || !sameSnapshot(lastSnapshot, snap);
  lastSnapshot = snap;

  if (changed && win && !win.isDestroyed()) {
    win.webContents.send('pulse:update', snap);
  }
  if (changed) {
    autoCollapse?.tick();
    edge?.update(snap);
  }
  updateTray(snap);
}

function schedulePoll(): void {
  if (pollTimer) clearInterval(pollTimer);
  const tick = () => {
    try {
      refresh();
    } catch (e) {
      console.error('[pulse] refresh failed', e);
    }
  };
  tick();
  pollTimer = setInterval(tick, 2000);
}

/** 监听会话目录，文件变化时立即刷新（防抖 300ms） */
function installWatchers(): void {
  const home = app.getPath('home');
  const targets = [
    path.join(home, '.dsh', 'sessions'),
    path.join(home, '.dsh', 'storages', 'session_projcache', 'sessions'),
    path.join(home, '.codex', 'sessions'),
  ];

  for (const dir of targets) {
    if (!fs.existsSync(dir)) continue;
    try {
      const w = fs.watch(dir, { recursive: true, persistent: false }, () => {
        if (watchDebounce) return;
        watchDebounce = setTimeout(() => {
          watchDebounce = null;
          refresh();
        }, 300);
      });
      watchers.push(w);
    } catch {
      /* 某些目录不支持递归监听，退回纯轮询 */
    }
  }
}

/* ------------------------------------------------------------------ */
/* 窗口                                                                */
/* ------------------------------------------------------------------ */

/**
 * 预估窗口高度。
 *
 * 只是「渲染完成前的初值」—— 渲染层会在布局稳定后把实测高度回传（`pulse:height`），
 * 以实测为准。所以这里只要算得接近，避免明显的跳动即可。
 *
 * 三个容易算错的地方：
 *  1. `.p-list` 上下各有 5px padding，要算进去；
 *  2. `.p-list` 的 max-height 是 border-box（含 padding），封顶时不能再加 padding；
 *  3. 完成未读超过 3 条会折成一行（34px），不能按条数全算。
 */
function computeHeight(snap: ViewSnapshot): number {
  const st = store.get();
  if (!edgeMode && st.collapsed) return MINI_H;
  if (snap.items.length === 0) return HEADER_H + EMPTY_H;

  const done = snap.items.filter((s) => s.state === 'done_unread').length;
  const folded = done > 3;
  const rows = snap.items.length - (folded ? done : 0) + (folded ? 1 : 0);

  const listH = Math.min(rows * ITEM_H + LIST_PAD * 2, LIST_MAX_H);
  return HEADER_H + listH + FOOTER_H + 2; // +2 是容器上下边框
}

function defaultPosition(h: number) {
  const disp = screen.getPrimaryDisplay().workArea;
  return {
    x: Math.round(disp.x + disp.width - WIDTH - 24),
    y: Math.round(disp.y + Math.max(60, disp.height * 0.16)),
  };
}

function createWindow(): void {
  const st = store.get();
  const saved = st.window ?? { width: WIDTH };
  const h = MINI_H;
  const pos = {
    x: saved.x ?? defaultPosition(h).x,
    y: saved.y ?? defaultPosition(h).y,
  };

  // 确保位置仍在可见屏幕内（换显示器/分辨率变化后）
  const displays = screen.getAllDisplays();
  const visible = displays.some((d) => {
    const a = d.workArea;
    return pos.x + WIDTH > a.x && pos.x < a.x + a.width && pos.y + 40 > a.y && pos.y < a.y + a.height;
  });
  if (!visible) {
    Object.assign(pos, defaultPosition(h));
  }

  win = new BrowserWindow({
    width: panelWidth,
    height: h,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: st.alwaysOnTop,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  if (st.alwaysOnTop) {
    win.setAlwaysOnTop(true, 'floating');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
  }

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.once('ready-to-show', () => {
    if (!edgeMode) win?.showInactive();
    // 首次按真实内容调整高度
    setTimeout(() => {
      if (!lastRenderedHeight && lastSnapshot) applyHeight(computeHeight(lastSnapshot), true);
    }, 60);
  });

  win.on('moved', () => {
    if (!win || edgeMode) return;
    const [x, y] = win.getPosition();
    store.patch({ window: { x, y, width: WIDTH } });
  });

  win.on('blur', () => {
    if (edgeMode && !panelMenuOpen) {
      setTimeout(() => {
        if (!panelMenuOpen && !win?.isFocused() && !edge?.isFocused()) hidePanel();
      }, 80);
    }
  });

  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      hidePanel();
    }
  });

  // 阻止窗口内导航/新窗口
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function applyHeight(h: number, force = false): void {
  if (!win || win.isDestroyed()) return;
  const target = Math.max(MINI_H, Math.round(h));
  if (!force && Math.abs(target - lastRenderedHeight) < 1) return;
  lastRenderedHeight = target;
  const b = win.getBounds();
  win.setBounds(edge?.panelBounds(panelWidth, target) ?? { x: b.x, y: b.y, width: panelWidth, height: target }, false);
}

/**
 * 空态自动折叠：列表为空持续 2s 后收起成细条；一旦重新有内容就自动展开。
 * 只作用于「自动」折叠，用户手动折叠/展开的状态不会被覆盖。
 */
let autoCollapse: AutoCollapse | null = null;

function initAutoCollapse(): void {
  autoCollapse = new AutoCollapse(
    {
      isEmpty: () => (lastSnapshot?.items.length ?? 0) === 0,
      isManuallyCollapsed: () => store.get().collapsed,
      collapse: () => {
        win?.webContents.send('pulse:state', { alwaysOnTop: store.get().alwaysOnTop, collapsed: true });
        applyHeight(MINI_H, true);
      },
      expand: () => {
        win?.webContents.send('pulse:state', { alwaysOnTop: store.get().alwaysOnTop, collapsed: false });
        if (lastSnapshot) applyHeight(computeHeight(lastSnapshot), true);
      },
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h),
    },
    2000,
  );
}

/* ------------------------------------------------------------------ */
/* 托盘                                                                */
/* ------------------------------------------------------------------ */

/** 程序化绘制托盘图标：一个圆环，attention 时变成琥珀色实心点 */
function trayIcon(attention: boolean): Electron.NativeImage {
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  const cx = size / 2 - 0.5;
  const cy = size / 2 - 0.5;
  const outer = 12;
  const inner = attention ? 0 : 6.5;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - cx, y - cy);
      const i = (y * size + x) * 4;
      let a = 0;
      if (d <= outer && d >= inner) {
        // 边缘抗锯齿
        const edge = Math.min(outer - d, d - inner);
        a = Math.max(0, Math.min(1, edge)) * 255;
      }
      // BGRA
      buf[i] = attention ? 0x20 : 0xdc; // B
      buf[i + 1] = attention ? 0xb0 : 0xdc; // G
      buf[i + 2] = attention ? 0xff : 0x3d; // R
      buf[i + 3] = a;
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function updateTray(snap: ViewSnapshot): void {
  if (!tray) return;
  const n = snap.counts.total;
  tray.setToolTip(
    n === 0 ? 'Agent Pulse · 暂无进行中的对话' : `Agent Pulse · ${snap.counts.waiting} 待确认 / ${snap.counts.running} 进行中 / ${snap.counts.done} 未读`,
  );
  tray.setImage(trayIcon(snap.attention));
}

function buildTrayMenu(): Menu | undefined {
  if (!tray) return;
  const st = store.get();
  const menu = Menu.buildFromTemplate([
    {
      label: win?.isVisible() ? '收起 Agent Pulse' : '打开 Agent Pulse',
      click: () => toggleVisible(),
    },
    { type: 'separator' },
    {
      label: '置顶显示',
      type: 'checkbox',
      checked: st.alwaysOnTop,
      click: (item) => {
        store.patch({ alwaysOnTop: item.checked });
        applyAlwaysOnTop(item.checked);
      },
    },
    ...(edge ? [{ label: '贴边按钮', submenu: edge.menuItems() }] : [{
      label: '折叠为细条',
      type: 'checkbox' as const,
      checked: st.collapsed,
      click: (item: Electron.MenuItem) => {
        store.patch({ collapsed: item.checked });
        if (lastSnapshot) applyHeight(computeHeight(lastSnapshot), true);
        win?.webContents.send('pulse:state', { alwaysOnTop: store.get().alwaysOnTop, collapsed: item.checked });
      },
    }]),
    { type: 'separator' },
    {
      label: '全部标记已读',
      click: () => {
        const now = Date.now();
        for (const s of lastSnapshot?.items ?? []) store.ack(s.key, now);
        refresh(true);
      },
    },
    ...(!isolatedPreview ? [{
      label: '开机自启',
      type: 'checkbox' as const,
      checked: st.autostart,
      click: (item: Electron.MenuItem) => {
        store.patch({ autostart: item.checked });
        applyAutostart(item.checked);
      },
    }] : []),
    {
      label: '清除已读/忽略记录',
      click: () => {
        store.clearAcks();
        refresh(true);
      },
    },
    { type: 'separator' },
    {
      label: '🛜 内网通',
      click: () => openTool('lanchat'),
    },
    ...(!isolatedPreview ? [{
      // 有已知新版本时，菜单项醒目标注，点击直接下载；
      // 否则显示「检查更新」，点击触发一次检查
      label: getAvailableVersion()
        ? `🆕 发现新版本 ${getAvailableVersion()}（点击更新）`
        : `检查更新（当前 v${app.getVersion()}）`,
      click: () => {
        if (getAvailableVersion()) void downloadNow();
        else checkForUpdates();
      },
    }] : []),
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  return menu;
}

function applyAlwaysOnTop(on: boolean): void {
  if (!win || win.isDestroyed()) return;
  win.setAlwaysOnTop(on, on ? 'floating' : 'normal');
  if (on) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
  else win.setVisibleOnAllWorkspaces(false);
}

/**
 * 开机自启。
 *
 * 关键坑：`process.execPath` 在 portable 包里是指向「临时解压目录」的
 * （electron-builder 的 portable 每次运行解压到 `%TEMP%/<随机>/Agent Pulse.exe`），
 * 注册表/自启项一旦写这个路径，重启后临时目录被清，自启就失效。
 *
 * 所以必须先分辨运行形态，各自指向「能长期存活」的路径：
 *   - portable：electron-builder 会注入 `PORTABLE_EXECUTABLE_FILE`，指向用户双击
 *     的那个 .exe 本体 —— 这才是要自启的东西。
 *   - 常规安装 / unpacked：`process.execPath` 就是真实安装路径，直接用。
 *   - 开发态：electron.exe + app 路径，走启动文件夹快捷方式。
 *
 * portable 无法用 setLoginItemSettings 直接登记（它登记的是 execPath），
 * 因此统一用「启动文件夹快捷方式」方案 —— 它只放一个 .lnk，指向目标 exe，
 * 对三种形态都可靠，且删除 .lnk 即可取消。
 */
function applyAutostart(on: boolean): void {
  try {
    const startup = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const lnk = path.join(startup, 'Agent Pulse.lnk');

    if (!on) {
      // 同时清掉启动文件夹快捷方式与注册表 Run 里的项，避免历史脏数据残留
      fs.rmSync(lnk, { force: true });
      app.setLoginItemSettings({ openAtLogin: false });
      return;
    }

    // 1) 解析「真正要自启的 exe」及其启动参数
    let target = process.execPath;
    let args = '';

    if (app.isPackaged) {
      // electron-builder portable 注入的本体路径；常规安装下无此变量
      const portableExe = process.env.PORTABLE_EXECUTABLE_FILE;
      if (portableExe) {
        target = portableExe;
        // portable 本体不需要额外参数
      }
    } else {
      // 开发态：electron.exe 要带上 app 路径才能启动
      target = process.execPath;
      args = `"${app.getAppPath()}"`;
    }

    // 2) 用 PowerShell COM 建快捷方式（不引入原生依赖）
    const { execFile } = require('node:child_process');
    const dir = path.dirname(target);
    const ps =
      `$s=(New-Object -COM WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}');` +
      `$s.TargetPath='${target.replace(/'/g, "''")}';` +
      `$s.Arguments='${args.replace(/'/g, "''")}';` +
      `$s.WorkingDirectory='${dir.replace(/'/g, "''")}';` +
      `$s.Description='Agent Pulse';` +
      `$s.Save()`;
    execFile('powershell.exe', ['-NoProfile', '-Command', ps], () => {});

    // 3) 同时登记注册表 Run（双保险；win-unpacked 的常规场景也覆盖）
    //    但绝不写 process.execPath —— portable 下那是临时路径。
    app.setLoginItemSettings({ openAtLogin: true, path: target });
  } catch {
    /* 自启失败不影响主功能 */
  }
}

function hidePanel(): void {
  if (!win?.isVisible()) return;
  win.hide();
  edge?.setPanelOpen(false);
  buildTrayMenu();
}

function showPanel(): void {
  if (!win) return;
  if (edgeMode) {
    edge?.setPanelOpen(true);
    applyHeight(lastRenderedHeight || (lastSnapshot ? computeHeight(lastSnapshot) : HEADER_H + EMPTY_H), true);
    win.show();
  } else win.showInactive();
  buildTrayMenu();
}

function toggleVisible(): void {
  if (win?.isVisible()) hidePanel();
  else showPanel();
}

function openPanelMenu(open: (closed: () => void) => void): void {
  panelMenuOpen = true;
  open(() => {
    panelMenuOpen = false;
    if (edgeMode && win && !win.isFocused()) hidePanel();
  });
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

function installIpc(): void {
  ipcMain.handle('pulse:get', () => lastSnapshot ?? collect());

  const toolPreferences = () => ({
    favorites: store.get().favoriteTools ?? [],
    recent: store.get().recentTools ?? [],
  });

  ipcMain.handle('pulse:tools', (event) => {
    if (event.sender !== win?.webContents) return null;
    const tools = TOOLS.map(({ id, label, icon, keywords }) => ({ id, label, icon, keywords }));
    return { tools, ...toolPreferences() };
  });

  ipcMain.handle('pulse:favoriteTool', (event, id: string) => {
    if (event.sender !== win?.webContents || !TOOLS.some((tool) => tool.id === id)) return null;
    const { favorites } = toolPreferences();
    store.patch({ favoriteTools: favorites.includes(id) ? favorites.filter((favorite) => favorite !== id) : [...favorites, id] });
    return toolPreferences();
  });

  ipcMain.on('pulse:openTool', (event, id: string) => {
    if (event.sender !== win?.webContents || !TOOLS.some((tool) => tool.id === id)) return;
    const { recent } = toolPreferences();
    store.patch({ recentTools: [id, ...recent.filter((item) => item !== id)].slice(0, 5) });
    event.sender.send('pulse:toolPreferences', toolPreferences());
    hidePanel();
    openTool(id);
  });

  ipcMain.handle('pulse:copyResult', (event, key: string) => {
    if (event.sender !== win?.webContents) return false;
    const session = lastSnapshot?.items.find((item) => item.key === key);
    if (!session?.resultSummary) return false;
    clipboard.writeText(session.resultSummary);
    return true;
  });

  ipcMain.on('pulse:height', (_e, h: number) => {
    if (typeof h === 'number' && isFinite(h)) applyHeight(h);
  });

  ipcMain.on('pulse:ack', (_e, key: string) => {
    if (typeof key !== 'string') return;
    store.ack(key, Date.now());
    refresh(true);
  });

  ipcMain.on('pulse:ackAll', () => {
    const now = Date.now();
    for (const s of lastSnapshot?.items ?? []) store.ack(s.key, now);
    refresh(true);
  });

  ipcMain.on('pulse:ignore', (_e, key: string, minutes: number) => {
    if (typeof key !== 'string') return;
    const until = minutes >= 999999 ? Number.MAX_SAFE_INTEGER : Date.now() + minutes * 60_000;
    store.ignore(key, until);
    refresh(true);
  });

  ipcMain.on('pulse:itemMenu', (e, key: string, title: string) => {
    if (typeof key !== 'string' || !win) return;

    // 找到该会话，判断是否有可复制的摘要
    const session = lastSnapshot?.items.find((s) => s.key === key);

    const template: Electron.MenuItemConstructorOptions[] = [];

    if (session?.resultSummary) {
      template.push({
        label: '复制结果摘要',
        click: () => {
          clipboard.writeText(`${session.title}\n${session.resultSummary}`);
        },
      });
      template.push({ type: 'separator' });
    }

    template.push(
      {
        label: '标记已读',
        click: () => {
          store.ack(key, Date.now());
          refresh(true);
        },
      },
      { type: 'separator' },
      {
        label: '本次忽略（1 小时）',
        click: () => {
          store.ignore(key, Date.now() + 60 * 60_000);
          refresh(true);
        },
      },
      {
        label: '永久忽略此会话',
        click: () => {
          store.ignore(key, Number.MAX_SAFE_INTEGER);
          refresh(true);
        },
      },
      { type: 'separator' },
      {
        label: '复制会话 ID',
        click: () => {
          clipboard.writeText(key);
        },
      },
    );

    const menu = Menu.buildFromTemplate(template);
    const parent = win;
    openPanelMenu((closed) => menu.popup({ window: parent, callback: closed }));
  });


  ipcMain.on('pulse:mainMenu', () => {
    const parent = win;
    if (!parent) return;
    const menu = buildTrayMenu();
    if (edgeMode) openPanelMenu((closed) => menu?.popup({ window: parent, callback: closed }));
    else tray?.popUpContextMenu();
  });

  ipcMain.on('pulse:collapse', (_e, collapsed: boolean) => {
    if (edgeMode) {
      hidePanel();
      return;
    }
    store.patch({ collapsed: !!collapsed });
    autoCollapse?.onManualToggle();
    if (lastSnapshot) applyHeight(computeHeight(lastSnapshot), true);
    buildTrayMenu();
  });

  ipcMain.on('pulse:toggleTop', () => {
    const next = !store.get().alwaysOnTop;
    store.patch({ alwaysOnTop: next });
    applyAlwaysOnTop(next);
    buildTrayMenu();
    win?.webContents.send('pulse:state', { alwaysOnTop: next, collapsed: !edgeMode && store.get().collapsed });
  });

  ipcMain.on('pulse:hide', () => {
    hidePanel();
  });

  ipcMain.on('pulse:quit', () => {
    quitting = true;
    app.quit();
  });

  ipcMain.handle('pulse:state', () => ({
    alwaysOnTop: store.get().alwaysOnTop,
    collapsed: !edgeMode && store.get().collapsed,
    edgeMode,
  }));

  // 工具箱按钮：弹出工具菜单（挂在浮窗上）
  ipcMain.on('pulse:toolbox', () => {
    if (edgeMode) openPanelMenu((closed) => showToolboxMenu(win, closed, hidePanel));
    else showToolboxMenu(win);
  });

  // 工具窗口的打开/保存/另存
  installToolIpc();

  // 远程更新
  installUpdaterIpc();
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

if (isolatedPreview) {
  const previewData = path.join(app.getPath('appData'), packagedEdgePreview ? 'agent-pulse-quick-preview' : 'agent-pulse-edge-preview');
  fs.mkdirSync(previewData, { recursive: true });
  app.setPath('userData', previewData);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showPanel();
  });

  app.whenReady().then(() => {
    store = new Store();
    if (edgeMode) edge = new EdgeButton(store, toggleVisible, hidePanel);
    else initAutoCollapse();

    // 启动时同步开机自启状态：store 里的 autostart 若为 true，确保系统
    // 自启项确实存在（注册表项可能因卸载/清理/换形态而丢失，导致「以为
    // 开了自启实际没生效」）。
    if (!isolatedPreview && store.get().autostart) applyAutostart(true);

    if (process.platform === 'win32' && (!isolatedPreview || packagedEdgePreview)) {
      app.setAppUserModelId(packagedEdgePreview ? 'com.agentpulse.quickpreview' : 'com.agentpulse.app');
    }

    createWindow();
    installIpc();
    installLanIpc();

    // 远程更新：启动后静默检查（内部延迟 8 秒）
    if (win && !isolatedPreview) initUpdater(win);

    // 更新状态变化（发现新版/无新版）时重建托盘菜单，让「检查更新」项
    // 动态显示「🆕 发现新版本 X」
    setUpdaterStateListener(() => buildTrayMenu());

    tray = new Tray(trayIcon(false));
    tray.setToolTip(isolatedPreview ? 'Agent Pulse · 贴边预览' : 'Agent Pulse');
    tray.on('click', () => toggleVisible());
    buildTrayMenu();

    // 下载进度 → 更新托盘 tooltip（「正在下载更新 xx%」），
    // 让用户悬停托盘图标就能看到进度。下载完成/出错由状态回调恢复菜单。
    setUpdaterProgressListener((percent) => {
      if (tray) {
        tray.setToolTip(`Agent Pulse · 正在下载更新 ${Math.round(percent)}%`);
      }
    });

    const registered = globalShortcut.register('Alt+Shift+A', toggleVisible);
    if (edgeMode && !registered) globalShortcut.register('Alt+Shift+P', toggleVisible);
    globalShortcut.register('Alt+Shift+C', () => {
      if (edgeMode) {
        hidePanel();
        return;
      }
      const next = !store.get().collapsed;
      store.patch({ collapsed: next });
      if (lastSnapshot) applyHeight(computeHeight(lastSnapshot), true);
      win?.webContents.send('pulse:state', { alwaysOnTop: store.get().alwaysOnTop, collapsed: next });
      buildTrayMenu();
    });

    installWatchers();
    schedulePoll();
    scheduleQuota();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    quitting = true;
    store?.flush();
    if (pollTimer) clearInterval(pollTimer);
    if (quotaTimer) clearInterval(quotaTimer);
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        /* ignore */
      }
    }
    globalShortcut.unregisterAll();
    lanManager.stop();
  });

  // 有监听器就足以阻止 Electron 在关窗时自动退出（浮窗是隐藏不是关闭）。
  // 这个事件不带 event 参数，所以不能 preventDefault，注册空监听即可。
  app.on('window-all-closed', () => {
    /* 保持后台驻留 */
  });
}
