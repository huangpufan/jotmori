import { el } from '../ui/dom';
import { marked } from 'marked';
import { safeMarkedLexer } from '../editor/safe-marked';
import { sanitizeReadingFragment } from '../editor/html';
import { createI18n } from '../i18n';
import { catalog, type CommandText } from '../i18n/command-catalog';
import { button, PaletteDialog } from './palette';

export type { CommandText } from '../i18n/command-catalog';
type Locale = 'zh' | 'en';
export type CommandId = keyof typeof catalog;
type CommandHandler = () => void | Promise<void>;
export type CommandHandlers = Partial<Record<CommandId, CommandHandler>>;
export interface PaletteCommand<Id extends string = CommandId> { id: Id; label: string; subtitle: string; shortcut?: string }

export function plainText(source: string) {
  const tokens = safeMarkedLexer(source);
  if (!tokens) return source;
  const fragment = sanitizeReadingFragment(marked.parser(tokens));
  for (const el of fragment.querySelectorAll('br,img,input')) {
    switch (el.localName) {
      case 'br': el.replaceWith('\n'); break;
      case 'img': el.replaceWith(el.getAttribute('alt') ?? ''); break;
      case 'input': el.replaceWith(el.hasAttribute('checked') ? '☑' : '☐'); break;
    }
  }
  for (const table of fragment.querySelectorAll('table')) {
    table.replaceWith(Array.from(table.rows, row =>
      Array.from(row.cells, cell => cell.textContent).join('\t')).join('\n'));
  }
  return (fragment.textContent ?? '').replace(/\n$/, '');
}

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
      const primary = normalize(label + ' ' + (entry.shortcut ?? ''));
      const other = normalize(subtitle + ' ' + entry.aliases);
      const words = primary + ' ' + other + ' ' + normalize(id);
      if (terms.every(term => words.includes(term))) {
        const explain = terms.some(term => !primary.includes(term) && other.includes(term));
        commands.push({ id, label, subtitle: explain ? subtitle : '', shortcut: entry.shortcut });
      }
    }
    return commands;
  }

  async execute(id: CommandId | Extra) {
    const run = this.commands.get(id)?.run;
    if (!run) throw new Error('Command unavailable: ' + id);
    await run();
  }
}

// Panels can contribute handlers after the window's palette has been mounted.
const windowRegistries = new WeakMap<HTMLElement, Pick<CommandRegistry, 'register'>>();

export function registerWindowCommand(root: HTMLElement, id: CommandId, handler: CommandHandler) {
  return windowRegistries.get(root)?.register(id, handler);
}

export class CommandPalette<Extra extends string = never> {
  private view: PaletteDialog;
  private locale: Locale = 'zh';
  private i18n = createI18n('zh-CN');
  private listeners = new AbortController();
  executing = false;
  private keyboard = (event: KeyboardEvent) => {
    if (event.isComposing || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey ||
        event.keyCode === 229) return;
    const key = event.key.toLowerCase();
    if (key === 'd' && event.target instanceof Element && !(event.target instanceof HTMLInputElement) &&
        event.target.closest('.markdown-document') && this.canOpen()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) void this.registry.execute('note.insertDate').catch(e => this.onError?.(e));
      return;
    }
    if (key !== 'p') return;
    if (!this.canOpen()) return;
    // The host also binds Ctrl+P on document. Claim only this exact chord.
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.repeat) this.open();
  };

  constructor(private root: HTMLElement, private registry: CommandRegistry<Extra>, locale: Locale = 'zh',
    private onError?: (error: unknown) => void, private canOpen = () => true, onClose = () => {},
    private onBeforeOpen?: () => void) {
    windowRegistries.set(root, registry);
    this.setLocale(locale);
    this.view = new PaletteDialog(root, this.i18n.t('commandPalette'), () => this.render(), onClose, this.i18n.t('closeFind'));
    document.addEventListener('keydown', this.keyboard, { capture: true, signal: this.listeners.signal });
  }

  setLocale(locale: Locale) {
    this.locale = locale;
    this.i18n.setSetting(locale === 'en' ? 'en-US' : 'zh-CN');
  }

  open(locale = this.locale) {
    const { view } = this;
    if (!this.canOpen() || this.isOpen()) return;
    this.onBeforeOpen?.();
    this.setLocale(locale);
    const t = this.i18n.t;
    const title = t('commandPalette');
    view.dialog.querySelector('button')!.setAttribute('aria-label', t('closeFind'));
    view.dialog.querySelector('h1')!.textContent = title;
    view.input.placeholder = t('commandPlaceholder');
    view.input.setAttribute('aria-label', title);
    view.list.setAttribute('aria-label', title);
    view.open('');
    this.render();
  }

  isOpen() { return this.view.dialog.open; }

  close() { this.view.close(); }

  destroy() {
    if (windowRegistries.get(this.root) === this.registry) windowRegistries.delete(this.root);
    this.listeners.abort();
    this.view.destroy();
  }

  private render() {
    const { view } = this;
    view.clear();
    const commands = this.registry.search(view.input.value, this.locale);
    if (!commands.length) view.status.textContent = this.i18n.t('noMatchingCommands');
    for (const command of commands) {
      const run = async () => {
        this.executing = true;
        this.close();
        this.executing = false;
        try { await this.registry.execute(command.id); }
        catch (error) {
          if (this.onError) this.onError(error);
          else {
            this.open();
            view.status.textContent = String(error);
          }
        }
      };
      const control = button(command.label, run);
      if (command.subtitle) control.append(' ', el('small', { textContent: command.subtitle }));
      if (command.shortcut) {
        const shortcut = el('kbd', { textContent: command.shortcut });
        control.append(' ', shortcut);
      }
      view.addRow([control], () => control.click());
    }
  }
}
