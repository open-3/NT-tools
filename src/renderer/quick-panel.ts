import type { AgentSession } from '../main/adapters/types';
import type { ViewSnapshot } from '../main/reconcile';
import type { ToolDef } from '../main/tools';

type Tool = Pick<ToolDef, 'id' | 'label' | 'icon' | 'keywords'>;
export type ToolPreferences = { favorites: string[]; recent: string[] };
export type ToolCatalog = ToolPreferences & { tools: Tool[] };

interface PanelFormatters {
  escape: (value: string) => string;
  badge: (agent: string) => string;
  time: (time: number) => string;
  stall: (session: AgentSession) => string;
  quota: (snapshot: ViewSnapshot) => string;
}

const SEARCH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/></svg>';
const CHEVRON = '<svg class="qp-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
const STAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9L12 3Z"/></svg>';
const SUGGESTED_TOOLS = ['jsonfmt', 'ocr', 'screentranslate', 'netstat'];

export class QuickPanel {
  private readonly tasks: HTMLElement;
  private readonly taskTab: HTMLButtonElement;
  private readonly toolTab: HTMLButtonElement;
  private readonly toolPane: HTMLElement;
  private readonly toolList: HTMLElement;
  private readonly network: HTMLElement;
  private readonly search: HTMLInputElement;
  private readonly quota: HTMLElement;
  private readonly updateNotice: HTMLElement;
  private catalog: ToolCatalog = { tools: [], favorites: [], recent: [] };
  private sessions = new Map<string, AgentSession>();
  private allTools = false;
  private matches: Tool[] = [];
  private selection = 0;

  constructor(private readonly root: HTMLElement, private readonly format: PanelFormatters, resize: () => void) {
    root.innerHTML = `
      <section class="quick-panel" aria-label="Agent Pulse 快捷面板">
        <header class="qp-header">
          <span class="logo" title="Agent Pulse" aria-hidden="true"></span>
          <nav class="qp-nav" aria-label="面板视图">
            <button data-page="tasks" aria-pressed="true" aria-controls="qp-tasks">任务<span class="qp-tab-count" hidden></span></button>
            <button data-page="tools" aria-pressed="false" aria-controls="qp-tools">工具</button>
          </nav>
          <button class="qp-network" data-launch="lanchat">内网通<span class="qp-net-count" hidden></span></button>
          <button class="qp-icon-btn qp-menu" aria-label="更多菜单" title="更多菜单">⋯</button>
        </header>
        <div id="qp-tasks" class="qp-scroll" aria-label="任务列表"></div>
        <div id="qp-tools" hidden>
          <label class="qp-search">${SEARCH_ICON}<input aria-label="搜索工具" type="search" placeholder="搜索工具，如 JSON、截图、端口" autocomplete="off" spellcheck="false"></label>
          <div class="qp-tool-list qp-scroll" aria-label="工具列表"></div>
        </div>
        <footer class="qp-footer"><span><kbd>Esc</kbd> 收起</span><span class="qp-update"></span><span class="qp-quota"></span></footer>
      </section>`;

    this.tasks = root.querySelector('#qp-tasks')!;
    this.taskTab = root.querySelector('[data-page="tasks"]')!;
    this.toolTab = root.querySelector('[data-page="tools"]')!;
    this.toolPane = root.querySelector('#qp-tools')!;
    this.toolList = root.querySelector('.qp-tool-list')!;
    this.network = root.querySelector('.qp-net-count')!;
    this.search = root.querySelector('input')!;
    this.quota = root.querySelector('.qp-quota')!;
    this.updateNotice = root.querySelector('.qp-update')!;

    root.addEventListener('click', (event) => void this.handleClick(event));
    this.search.addEventListener('input', () => {
      this.selection = 0;
      this.renderTools();
      this.toolList.scrollTop = 0;
    });
    this.search.addEventListener('keydown', (event) => this.handleSearchKey(event));
    new ResizeObserver(resize).observe(root.firstElementChild!);

    window.pulse.onToolPreferences((preferences) => this.applyPreferences(preferences));
    void window.pulse.tools().then((catalog) => {
      if (catalog) {
        this.catalog = catalog;
        this.renderTools();
      }
    });
  }

  update(snapshot: ViewSnapshot): void {
    this.sessions = new Map(snapshot.items.map((session) => [session.key, session]));
    const count = this.taskTab.querySelector<HTMLElement>('.qp-tab-count')!;
    this.setBadge(count, snapshot.counts.total);
    this.setBadge(this.network, snapshot.lanUnread ?? 0);
    this.quota.innerHTML = this.format.quota(snapshot);
    this.renderTasks(snapshot.items);
  }

  updateTimes(): void {
    for (const card of this.tasks.querySelectorAll<HTMLElement>('.qp-task')) {
      const session = this.sessions.get(card.dataset.key ?? '');
      if (!session) continue;
      card.querySelector('.qp-time')!.textContent = this.format.time(session.stateSince);
      const stall = card.querySelector('.qp-stall');
      if (stall) stall.textContent = this.format.stall(session);
    }
  }

  setUpdate(markup: string): void {
    this.updateNotice.innerHTML = markup;
  }

  private setBadge(element: HTMLElement, count: number): void {
    element.hidden = count === 0;
    element.textContent = count > 99 ? '99+' : String(count);
  }

  private renderTasks(items: AgentSession[]): void {
    const openKeys = new Set([...this.tasks.querySelectorAll<HTMLElement>('.qp-task[open]')].map((card) => card.dataset.key));
    const focused = document.activeElement as HTMLElement | null;
    const focusKey = focused?.closest<HTMLElement>('.qp-task')?.dataset.key;
    const focusRole = focused?.dataset.taskAction;
    const completedOpen = this.tasks.querySelector<HTMLDetailsElement>('.qp-completed')?.open;
    const waiting = items.filter((item) => item.state === 'waiting_user');
    const running = items.filter((item) => item.state === 'running');
    const done = items.filter((item) => item.state === 'done_unread');
    const cards = (sessions: AgentSession[]) => sessions.map((session) => this.renderTask(session, openKeys.has(session.key))).join('');
    const group = (sessions: AgentSession[], label: string, state: string) => sessions.length
      ? `<section class="qp-group"><h2><i class="qp-dot ${state}"></i>${label}<span>${sessions.length}</span></h2>${cards(sessions)}</section>` : '';
    const showDone = completedOpen ?? (!waiting.length && !running.length);
    const doneGroup = done.length ? `
      <details class="qp-completed qp-group" ${showDone ? 'open' : ''}>
        <summary><i class="qp-dot done"></i>完成未读<span>${done.length}</span>${CHEVRON}</summary>
        ${cards(done)}
      </details>` : '';
    const previousScroll = this.tasks.scrollTop;
    this.tasks.innerHTML = items.length ? `${group(waiting, '待确认', 'wait')}${group(running, '进行中', 'run')}${doneGroup}` : `
      <div class="qp-empty"><strong>暂无待处理任务</strong><button data-page="tools">打开工具</button></div>`;
    if (focusKey) {
      const card = [...this.tasks.querySelectorAll<HTMLElement>('.qp-task')].find((item) => item.dataset.key === focusKey);
      const control = [...(card?.querySelectorAll<HTMLElement>('[data-task-action]') ?? [])]
        .find((item) => item.dataset.taskAction === focusRole);
      (control ?? card?.querySelector('summary') ?? this.taskTab).focus({ preventScroll: true });
    }
    this.tasks.scrollTop = previousScroll;
  }

  private renderTask(session: AgentSession, open: boolean): string {
    const { escape, badge, stall, time } = this.format;
    const waiting = session.state === 'waiting_user';
    const inferred = waiting && session.confidence === 'inferred';
    const status = inferred ? '可能需要确认'
      : waiting ? (session.pending?.reason || (session.pending?.kind === 'question' ? '等待回答' : '等待授权'))
      : session.state === 'running' ? (session.activity?.label || '处理中')
      : (session.resultSummary || '已完成');
    const project = session.context?.project || session.project;
    const description = [session.agentLabel, project].filter(Boolean).map(escape).join(' · ');
    const detail = inferred ? session.pending?.reason : session.activity?.detail;
    const turn = session.progress?.turn;
    const context = [session.context?.branch, session.changedFiles ? `${session.changedFiles} 个改动文件` : '', turn ? `第 ${turn} 轮` : '']
      .filter(Boolean).map((part) => escape(part!)).join(' · ');

    return `<details class="qp-task ${waiting ? 'qp-waiting' : ''} ${inferred ? 'qp-inferred' : ''}" data-key="${escape(session.key)}" ${open ? 'open' : ''}>
      <summary>
        <span class="badge badge-${escape(session.agent)}" aria-hidden="true">${badge(session.agent)}</span>
        <span class="qp-task-text">
          <span class="qp-task-title" title="${escape(session.title)}">${escape(session.title)}</span>
          <span class="qp-task-context">${description}</span>
          <span class="qp-task-status" title="${escape(status)}">${escape(status)}</span>
          ${session.stallLevel && session.stallLevel !== 'ok' ? `<span class="qp-stall">${escape(stall(session))}</span>` : ''}
        </span>
        <span class="qp-time">${time(session.stateSince)}</span>${CHEVRON}
      </summary>
      <div class="qp-task-detail">
        ${detail && detail !== status ? `<p>${escape(detail)}</p>` : ''}
        ${context ? `<p class="qp-task-context">${context}</p>` : ''}
        <div class="qp-task-actions">
          ${session.resultSummary ? '<button data-task-action="copy">复制摘要</button>' : ''}
          <button data-task-action="read">标记已读</button>
          <button data-task-action="menu" aria-label="更多任务操作" title="更多任务操作">⋯</button>
        </div>
      </div>
    </details>`;
  }

  private showPage(page: string): void {
    const tools = page === 'tools';
    this.tasks.hidden = tools;
    this.toolPane.hidden = !tools;
    this.taskTab.setAttribute('aria-pressed', String(!tools));
    this.toolTab.setAttribute('aria-pressed', String(tools));
    if (tools) {
      this.search.focus();
      this.search.select();
    }
  }

  private applyPreferences(preferences: ToolPreferences): void {
    this.catalog = { ...this.catalog, ...preferences };
    this.renderTools();
  }

  private renderTools(): void {
    const { tools, favorites, recent } = this.catalog;
    const { escape } = this.format;
    const query = this.search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    this.matches = query.length ? tools.filter(({ id, label, keywords }) => {
      const searchText = `${id} ${label} ${keywords ?? ''}`.toLowerCase();
      return query.every((term) => searchText.includes(term));
    }) : [];
    const focusedId = (document.activeElement as HTMLElement | null)?.dataset.favorite;
    const previousScroll = this.toolList.scrollTop;
    const row = (tool: Tool, index = -1) => {
      const favorite = favorites.includes(tool.id);
      return `<div class="qp-tool-row" ${index === this.selection ? 'data-selected' : ''}>
        <button class="qp-tool-launch" data-launch="${escape(tool.id)}"><span class="qp-tool-icon" aria-hidden="true">${escape(tool.icon)}</span>${escape(tool.label)}</button>
        <button class="qp-icon-btn qp-favorite" data-favorite="${escape(tool.id)}" aria-pressed="${favorite}" aria-label="收藏 ${escape(tool.label)}" title="${favorite ? '取消收藏' : '收藏'}">${STAR}</button>
      </div>`;
    };
    const inOrder = (ids: string[]) => ids.flatMap((id) => tools.find((tool) => tool.id === id) ?? []);
    const group = (label: string, items: Tool[]) => items.length
      ? `<section class="qp-tool-group"><h2>${label}</h2>${items.map((tool) => row(tool)).join('')}</section>` : '';
    if (query.length) {
      this.selection = Math.max(0, Math.min(this.selection, this.matches.length - 1));
      this.toolList.innerHTML = this.matches.length
        ? this.matches.map((tool, index) => row(tool, index)).join('')
        : '<p class="qp-no-tools" role="status">找不到匹配的工具</p>';
    } else {
      const recentOnly = recent.filter((id) => !favorites.includes(id));
      const shown = new Set([...favorites, ...recentOnly]);
      const visible = this.allTools ? tools.filter((tool) => !shown.has(tool.id)) : [];
      this.toolList.innerHTML = `
        ${group('收藏', inOrder(favorites))}
        ${group('最近使用', inOrder(recentOnly))}
        ${!this.allTools && shown.size === 0 ? group('常用工具', inOrder(SUGGESTED_TOOLS)) : ''}
        <button class="qp-all-tools" aria-expanded="${this.allTools}" data-all-tools>全部工具<span>${tools.length}</span>${CHEVRON}</button>
        ${visible.map((tool) => row(tool)).join('')}`;
    }
    if (focusedId) {
      [...this.toolList.querySelectorAll<HTMLButtonElement>('[data-favorite]')]
        .find((button) => button.dataset.favorite === focusedId)?.focus({ preventScroll: true });
    }
    this.toolList.scrollTop = previousScroll;
  }

  private handleSearchKey(event: KeyboardEvent): void {
    if (event.isComposing || !this.matches.length) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      window.pulse.openTool(this.matches[this.selection].id);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.selection = (this.selection + this.matches.length + (event.key === 'ArrowDown' ? 1 : -1)) % this.matches.length;
      const rows = this.toolList.querySelectorAll('.qp-tool-row');
      for (const [index, row] of rows.entries()) row.toggleAttribute('data-selected', index === this.selection);
      rows[this.selection]?.scrollIntoView({ block: 'nearest' });
    }
  }

  private async handleClick(event: MouseEvent): Promise<void> {
    const button = (event.target as Element).closest<HTMLButtonElement>('button');
    if (!button || !this.root.contains(button)) return;
    const { page, launch, favorite, taskAction } = button.dataset;
    if (page) this.showPage(page);
    else if (launch) window.pulse.openTool(launch);
    else if (favorite) {
      button.disabled = true;
      try {
        const preferences = await window.pulse.favoriteTool(favorite);
        if (preferences) this.applyPreferences(preferences);
      } finally {
        button.disabled = false;
      }
    } else if (button.matches('[data-all-tools]')) {
      this.allTools = !this.allTools;
      this.renderTools();
      this.toolList.querySelector<HTMLButtonElement>('[data-all-tools]')?.focus({ preventScroll: true });
    } else if (button.matches('.qp-menu')) window.pulse.mainMenu();
    else if (taskAction) {
      const key = button.closest<HTMLElement>('.qp-task')?.dataset.key;
      const session = key ? this.sessions.get(key) : undefined;
      if (!session) return;
      if (taskAction === 'read') window.pulse.ack(session.key);
      else if (taskAction === 'menu') window.pulse.itemMenu(session.key, session.title);
      else if (await window.pulse.copyResult(session.key)) button.textContent = '已复制';
    }
  }
}
