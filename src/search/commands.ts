import { button, PaletteDialog } from './palette';

type Locale = 'zh' | 'en';
export interface CommandText {
  zh: string;
  en: string;
  aliases: string;
  shortcut?: string;
}

const catalog = {
  'note.new': { zh: '新建便签', en: 'New note', aliases: '创建 新笔记 create blank', shortcut: 'Ctrl+N' },
  'note.search': { zh: '搜索便签', en: 'Search notes', aliases: '查找 全文 切换便签 find switch list', shortcut: 'Ctrl+P' },
  'note.searchHistory': { zh: '搜索历史版本', en: 'Search deleted sentences', aliases: '找回删掉的句子 历史搜索 recover lost text history' },
  'note.toggleStar': { zh: '切换星标', en: 'Toggle star', aliases: '收藏 取消收藏 星标便签 favorite unstar' },
  'note.find': { zh: '在便签内查找', en: 'Find in note', aliases: '页内搜索 查找文字 search within', shortcut: 'Ctrl+F' },
  'note.replace': { zh: '在便签内替换', en: 'Replace in note', aliases: '查找替换 文字替换 substitute', shortcut: 'Ctrl+H' },
  'note.toggleMode': { zh: '切换编辑与阅读模式', en: 'Toggle editor mode', aliases: '源码 预览 Markdown source preview read write' },
  'note.history': { zh: '查看版本历史', en: 'Version history', aliases: '快照 历史版本 snapshots revisions' },
  'note.trash': { zh: '打开回收站', en: 'Open trash', aliases: '已删除便签 废纸篓 deleted notes recycle bin' },
  'note.exportMarkdown': { zh: '导出 Markdown', en: 'Export Markdown', aliases: '导出当前便签 保存文件 md save file' },
  'note.exportZip': { zh: '导出 ZIP 压缩包', en: 'Export ZIP archive', aliases: '导出全部便签 打包 export all compressed' },
  'note.backup': { zh: '备份便签数据库', en: 'Back up notes database', aliases: '本地备份 数据库副本 backup copy database' },
  'note.import': { zh: '导入便签', en: 'Import notes', aliases: '载入文件 从文件导入 load file' },
  'app.settings': { zh: '打开设置', en: 'Open settings', aliases: '偏好 配置 preferences options' },
  'app.togglePin': { zh: '切换窗口置顶', en: 'Toggle always on top', aliases: '固定窗口 取消置顶 pin unpin window' },
  'app.captureClipboard': { zh: '从剪贴板创建便签', en: 'Capture clipboard', aliases: '剪切板 粘贴捕获 paste capture' },
  'app.zoomIn': { zh: '放大界面', en: 'Zoom in', aliases: '增大字号 enlarge increase size', shortcut: 'Ctrl++' },
  'app.zoomOut': { zh: '缩小界面', en: 'Zoom out', aliases: '减小字号 reduce decrease size', shortcut: 'Ctrl+-' },
  'app.zoomReset': { zh: '重置缩放', en: 'Reset zoom', aliases: '恢复默认字号 实际大小 actual size 100%', shortcut: 'Ctrl+0' },
  'app.toggleLocale': { zh: '切换语言', en: 'Switch language', aliases: '中文 英文 语言设置 locale english chinese' },
  'app.hide': { zh: '隐藏窗口', en: 'Hide window', aliases: '收到托盘 隐藏便签 minimize tray' },
  'app.quit': { zh: '退出随手记', en: 'Quit Jotmori', aliases: '退出应用 关闭程序 exit close app' },
} satisfies Record<string, CommandText>;

export type CommandId = keyof typeof catalog;
type CommandHandler = () => void | Promise<void>;
export type CommandHandlers = Partial<Record<CommandId, CommandHandler>>;
export interface PaletteCommand<Id extends string = CommandId> { id: Id; label: string; subtitle: string; shortcut?: string }

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s*\+\s*/g, '+').trim();

export class CommandRegistry<Extra extends string = never> {
  private commands = new Map<CommandId | Extra, { text: CommandText; run: CommandHandler }>();

  constructor(handlers: CommandHandlers = {}) {
    for (const id of Object.keys(catalog) as CommandId[]) {
      const run = handlers[id];
      if (run) this.register(id, run);
    }
  }

  register(id: CommandId, run: CommandHandler): () => void;
  register(id: CommandId | Extra, text: CommandText, run: CommandHandler): () => void;
  register(id: CommandId | Extra, textOrRun: CommandText | CommandHandler, run?: CommandHandler) {
    const entry = typeof textOrRun === 'function'
      ? { text: catalog[id as CommandId], run: textOrRun }
      : { text: textOrRun, run: run! };
    this.commands.set(id, entry);
    return () => {
      if (this.commands.get(id) === entry) this.commands.delete(id);
    };
  }

  search(query = '', locale: Locale = 'zh'): PaletteCommand<CommandId | Extra>[] {
    const terms = normalize(query).split(/\s+/);
    const commands: PaletteCommand<CommandId | Extra>[] = [];
    for (const [id, { text: entry }] of this.commands) {
      const label = entry[locale];
      const subtitle = entry[locale === 'zh' ? 'en' : 'zh'];
      const words = normalize([label, subtitle, entry.shortcut ?? '', entry.aliases, id].join(' '));
      if (terms.every(term => words.includes(term))) commands.push({ id, label, subtitle, shortcut: entry.shortcut });
    }
    return commands;
  }

  async execute(id: CommandId | Extra) {
    const run = this.commands.get(id)?.run;
    if (!run) throw new Error('Command unavailable: ' + id);
    await run();
  }
}

export class CommandPalette<Extra extends string = never> {
  private view: PaletteDialog;
  private locale: Locale;
  private listeners = new AbortController();
  private keyboard = (event: KeyboardEvent) => {
    if (event.isComposing || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey ||
        event.key.toLowerCase() !== 'p') return;
    if (!this.canOpen()) return;
    // The host also binds Ctrl+P on document. Claim only this exact chord.
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.repeat) this.open();
  };

  constructor(root: HTMLElement, private registry: CommandRegistry<Extra>, locale: Locale = 'zh',
    private onError?: (error: unknown) => void, private canOpen = () => true, onClose = () => {}) {
    this.locale = locale;
    this.view = new PaletteDialog(root, locale === 'zh' ? '命令面板' : 'Command palette', () => this.render(), onClose);
    document.addEventListener('keydown', this.keyboard, { capture: true, signal: this.listeners.signal });
  }

  setLocale(locale: Locale) {
    this.locale = locale;
  }

  open(locale = this.locale) {
    if (!this.canOpen() || this.isOpen()) return;
    this.locale = locale;
    const title = locale === 'zh' ? '命令面板' : 'Command palette';
    this.view.dialog.querySelector('h1')!.textContent = title;
    this.view.input.placeholder = title;
    this.view.input.setAttribute('aria-label', title);
    this.view.list.setAttribute('aria-label', title);
    this.view.open('');
    this.render();
  }

  isOpen() { return this.view.dialog.open; }

  close() { this.view.close(); }

  destroy() {
    this.listeners.abort();
    this.view.destroy();
  }

  private render() {
    this.view.clear();
    const commands = this.registry.search(this.view.input.value, this.locale);
    if (!commands.length) this.view.status.textContent = this.locale === 'zh' ? '没有匹配的命令' : 'No matching commands';
    for (const command of commands) {
      const run = async () => {
        this.close();
        try { await this.registry.execute(command.id); }
        catch (error) {
          if (this.onError) this.onError(error);
          else {
            this.open();
            this.view.status.textContent = String(error);
          }
        }
      };
      const el = button(command.label, run);
      const subtitle = document.createElement('small');
      subtitle.textContent = command.subtitle;
      el.append(' ', subtitle);
      if (command.shortcut) {
        const shortcut = document.createElement('kbd');
        shortcut.textContent = command.shortcut;
        el.append(' ', shortcut);
      }
      this.view.addRow([el], () => el.click());
    }
  }
}
