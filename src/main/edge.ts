import { BrowserWindow, ipcMain, Menu, screen } from 'electron';
import type { Display, Point, Rectangle } from 'electron';
import * as path from 'node:path';
import type { ViewSnapshot } from './reconcile';
import type { PersistedState, Store } from './store';

type Dock = NonNullable<PersistedState['edge']>;
const BUTTON = 36;
const HANDLE = { width: 12, height: 32 };
const WINDOW = { width: BUTTON, height: 40 };
const GAP = 8;
const DRAG_THRESHOLD = 3;

interface DragGesture {
  startCursor: Point;
  startBounds: Rectangle;
  moved: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(min, max), Math.max(min, value));
}

export class EdgeButton {
  private readonly window: BrowserWindow;
  private dock: Dock;
  private counts = { waiting: 0, running: 0, done: 0, lan: 0 };
  private hover = false;
  private panelOpen = false;
  private hoverTimer: NodeJS.Timeout | undefined;
  private ready = false;
  private drag?: DragGesture;
  private shapeKey = '';

  constructor(private readonly store: Store, private readonly togglePanel: () => void, private readonly hidePanel: () => void) {
    this.dock = store.get().edge ?? {
      displayId: screen.getPrimaryDisplay().id, side: 'right', position: 0.45, mode: 'auto',
    };
    this.window = new BrowserWindow({
      ...this.boundsForDock(),
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        sandbox: true,
      },
    });
    this.window.setAlwaysOnTop(true, 'floating');
    this.window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
    this.window.once('ready-to-show', () => {
      this.ready = true;
      this.draw();
    });
    this.window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    ipcMain.handle('pulse-edge:get', (event) => event.sender === this.window.webContents ? this.view() : null);
    ipcMain.on('pulse-edge:action', (event, action: string, point?: Point) => {
      if (event.sender === this.window.webContents) this.act(action, point);
    });
    const updateDisplay = () => this.draw();
    screen.on('display-added', updateDisplay);
    screen.on('display-removed', updateDisplay);
    screen.on('display-metrics-changed', updateDisplay);
    void this.window.loadFile(path.join(__dirname, '..', 'renderer', 'edge.html'));
  }

  update(snapshot: ViewSnapshot): void {
    this.counts = {
      waiting: snapshot.items.filter((item) => item.state === 'waiting_user' && item.confidence === 'exact').length,
      running: snapshot.counts.running,
      done: snapshot.counts.done,
      lan: snapshot.lanUnread ?? 0,
    };
    this.draw();
  }

  isFocused(): boolean {
    return this.window.isFocused();
  }

  setPanelOpen(open: boolean): void {
    this.panelOpen = open;
    this.draw();
  }

  menuItems(): Electron.MenuItemConstructorOptions[] {
    return ([['auto', '自动收起'], ['button', '始终显示按钮'], ['hidden', '隐藏到托盘']] as const)
      .map(([mode, label]) => ({
        type: 'radio', checked: this.dock.mode === mode, label,
        click: () => this.saveDock({ ...this.dock, mode }),
      }));
  }

  panelBounds(width: number, height: number): Rectangle {
    const hidden = this.dock.mode === 'hidden';
    const display = hidden ? screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) : this.display();
    const area = display.workArea;
    const dock = this.boundsForDock(display);
    const x = hidden ? area.x + area.width - width - GAP
      : this.dock.side === 'left' ? dock.x + dock.width + GAP : dock.x - width - GAP;
    const y = dock.y + (dock.height - height) / 2;
    const visibleHeight = Math.min(height, area.height);
    return {
      x: clamp(x, area.x, area.x + area.width - width),
      y: clamp(Math.round(y), area.y, area.y + area.height - visibleHeight),
      width,
      height: visibleHeight,
    };
  }

  private display(): Display {
    return screen.getAllDisplays().find(({ id }) => id === this.dock.displayId) ?? screen.getPrimaryDisplay();
  }

  private get expanded(): boolean {
    return this.hover || this.panelOpen || this.counts.waiting > 0 || this.dock.mode === 'button';
  }

  private boundsForDock(display = this.display()): Rectangle {
    const { x, y, width, height } = display.workArea;
    return {
      x: this.dock.side === 'left' ? x : x + width - WINDOW.width,
      y: clamp(Math.round(y + height * this.dock.position - WINDOW.height / 2), y + GAP, y + height - WINDOW.height - GAP),
      ...WINDOW,
    };
  }

  private updateShape(): void {
    const size = this.expanded ? { width: BUTTON, height: BUTTON } : HANDLE;
    const key = `${this.dock.side}:${size.width}`;
    if (this.shapeKey === key || (process.platform !== 'win32' && process.platform !== 'linux')) return;
    this.shapeKey = key;
    this.window.setShape([{
      x: this.dock.side === 'left' ? 0 : WINDOW.width - size.width,
      y: (WINDOW.height - size.height) / 2,
      ...size,
    }]);
  }

  private view() {
    const { waiting, running, done, lan } = this.counts;
    const status = waiting ? 'waiting' : running ? 'running' : done || lan ? 'unread' : 'idle';
    return { side: this.dock.side, expanded: this.expanded, counts: this.counts, status };
  }

  private draw(): void {
    if (!this.ready || this.window.isDestroyed() || this.drag) return;
    if (this.dock.mode === 'hidden') {
      this.window.hide();
      return;
    }
    this.moveWindow(this.boundsForDock());
    this.updateShape();
    this.window.webContents.send('pulse-edge:state', this.view());
    if (!this.window.isVisible()) this.window.showInactive();
  }

  private saveDock(dock: Dock): void {
    this.dock = dock;
    this.hover = false;
    this.store.patch({ edge: dock });
    this.draw();
  }

  private moveWindow(target: Rectangle): void {
    const current = this.window.getBounds();
    if (current.x !== target.x || current.y !== target.y || current.width !== target.width || current.height !== target.height) {
      this.window.setBounds(target);
    }
  }

  private moveDrag(cursor?: Point): void {
    const gesture = this.drag;
    if (!gesture || !cursor) return;
    const dx = cursor.x - gesture.startCursor.x;
    const dy = cursor.y - gesture.startCursor.y;
    if (!gesture.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    if (!gesture.moved) {
      gesture.moved = true;
      this.hidePanel();
    }
    this.moveWindow({ x: gesture.startBounds.x + dx, y: gesture.startBounds.y + dy, ...WINDOW });
  }

  private endDrag(cursor?: Point): void {
    if (!this.drag) return;
    this.moveDrag(cursor);
    const { moved } = this.drag;
    this.drag = undefined;
    if (!moved) {
      this.togglePanel();
      this.draw();
      return;
    }
    const { x, y, width, height } = this.window.getBounds();
    const center = { x: x + width / 2, y: y + height / 2 };
    const { id, workArea } = screen.getDisplayNearestPoint(center);
    this.saveDock({
      displayId: id,
      side: center.x < workArea.x + workArea.width / 2 ? 'left' : 'right',
      position: clamp((center.y - workArea.y) / workArea.height, 0, 1),
      mode: this.dock.mode,
    });
  }

  private scheduleCollapse(): void {
    clearTimeout(this.hoverTimer);
    this.hoverTimer = setTimeout(() => {
      if (!this.ready || this.window.isDestroyed()) return;
      const { x, y, width, height } = this.window.getBounds();
      const cursor = screen.getCursorScreenPoint();
      if (cursor.x >= x && cursor.x < x + width && cursor.y >= y && cursor.y < y + height) {
        this.scheduleCollapse();
        return;
      }
      this.hover = false;
      this.draw();
    }, 180);
  }

  private act(action: string, point?: Point): void {
    const cursor = point && Number.isFinite(point.x) && Number.isFinite(point.y) ? point : undefined;
    switch (action) {
      case 'enter':
        clearTimeout(this.hoverTimer);
        this.hover = true;
        this.draw();
        break;
      case 'leave':
        this.scheduleCollapse();
        break;
      case 'drag-start':
        if (!this.drag && cursor) this.drag = { startCursor: cursor, startBounds: this.window.getBounds(), moved: false };
        break;
      case 'drag-move':
        this.moveDrag(cursor);
        break;
      case 'drag-end':
        this.endDrag(cursor);
        break;
      case 'drag-cancel':
        this.drag = undefined;
        this.draw();
        break;
      case 'open':
        this.togglePanel();
        break;
      case 'menu':
        Menu.buildFromTemplate(this.menuItems()).popup({ window: this.window });
        break;
    }
  }
}
