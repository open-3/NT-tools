type EdgeView = {
  side: 'left' | 'right';
  expanded: boolean;
  status: 'idle' | 'waiting' | 'running' | 'unread';
  counts: { waiting: number; running: number; done: number; lan: number };
};

declare global {
  interface Window {
    pulseEdge: {
      get(): Promise<EdgeView>;
      onState(callback: (state: EdgeView) => void): void;
      act(action: string, point?: { x: number; y: number }): void;
    };
  }
}

const button = document.querySelector<HTMLButtonElement>('#edge')!;
const tile = document.querySelector<HTMLElement>('#tile')!;
const badge = button.querySelector<HTMLElement>('.count')!;
const bridge = window.pulseEdge;

function paint(view: EdgeView): void {
  const { side, expanded, status, counts } = view;
  const showCount = expanded && counts.waiting > 0;
  const root = document.documentElement;
  root.dataset.side = side;
  root.dataset.expanded = String(expanded);
  root.dataset.status = status;
  root.dataset.count = String(showCount);
  badge.hidden = !showCount;
  badge.textContent = counts.waiting > 99 ? '99+' : String(counts.waiting);
  button.title = `Agent Pulse · ${counts.waiting} 待确认 · ${counts.running} 进行中 · ${counts.done} 完成未读 · ${counts.lan} 内网通未读`;
  button.setAttribute('aria-label', button.title);
}

tile.addEventListener('pointerenter', () => bridge.act('enter'));
tile.addEventListener('pointerleave', () => bridge.act('leave'));
button.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  bridge.act('menu');
});
let pointer: number | undefined;
let pendingMove = 0;
let latestPoint: { x: number; y: number } | undefined;

function screenPoint(event: PointerEvent) {
  return { x: Math.round(event.screenX), y: Math.round(event.screenY) };
}

button.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || pointer !== undefined) return;
  pointer = event.pointerId;
  button.setPointerCapture(pointer);
  bridge.act('drag-start', screenPoint(event));
});
button.addEventListener('pointermove', (event) => {
  if (event.pointerId !== pointer) return;
  latestPoint = screenPoint(event);
  if (pendingMove) return;
  pendingMove = requestAnimationFrame(() => {
    pendingMove = 0;
    bridge.act('drag-move', latestPoint);
  });
});
for (const [eventName, action] of [['pointerup', 'drag-end'], ['pointercancel', 'drag-cancel'], ['lostpointercapture', 'drag-cancel']] as const) {
  button.addEventListener(eventName, (event) => {
    if (event.pointerId !== pointer) return;
    pointer = undefined;
    cancelAnimationFrame(pendingMove);
    pendingMove = 0;
    bridge.act(action, screenPoint(event));
  });
}
button.addEventListener('click', (event) => {
  if (event.detail === 0) bridge.act('open');
});

bridge.onState(paint);
void bridge.get().then(paint);

export {};
