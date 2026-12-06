import type { CommandPalette } from '../search/commands';
import { $, isBackdropClick, on } from './dom';

export class ModalHost {
  readonly panel = $<HTMLDialogElement>('#panel');
  readonly menu = $<HTMLDialogElement>('#menu');
  mode = '';
  private generation = 0;
  private panelCleanups: (() => void)[] = [];

  constructor(private commands: CommandPalette, focus: () => void, signal: AbortSignal) {
    $('#panel-close').onclick = () => this.closePanel();
    const opts = { signal };
    for (const dialog of [this.menu, this.panel]) {
      on(dialog, 'click', event => {
        if (!isBackdropClick(event, dialog)) return;
        if (dialog === this.panel) this.closePanel();
        else dialog.close();
      }, opts);
      on(dialog, 'cancel', event => {
        if (dialog === this.panel) { event.preventDefault(); this.closePanel(); }
      }, opts);
      on(dialog, 'close', () => {
        if (dialog === this.panel && !dialog.open && this.mode) this.closePanel();
        if (!this.isOpen()) focus();
      }, opts);
    }
  }

  isOpen() { return this.menu.open || this.panel.open || this.commands.isOpen(); }

  panelScope() {
    const generation = this.generation;
    const wasOpen = this.panel.open;
    return () => generation === this.generation && (!wasOpen || this.panel.open);
  }

  openMenu() {
    if (!this.isOpen()) this.menu.showModal();
  }

  onPanelClose(cleanup: () => void) { this.panelCleanups.push(cleanup); }

  private cleanupPanel() {
    $('#panel-notice').replaceChildren();
    this.generation++;
    for (const fn of this.panelCleanups) {
      try { fn(); } catch { /* ignore */ }
    }
    this.panelCleanups = [];
  }

  openPanel(mode: string, heading: string, html: string) {
    this.commands.close();
    this.cleanupPanel();
    this.menu.close();
    $('#panel-notice').hidden = true;
    this.mode = mode;
    $('#panel-title').textContent = heading;
    $('#panel-body').innerHTML = html;
    if (!this.panel.open) this.panel.showModal();
  }

  closePanel() {
    this.cleanupPanel();
    if (this.panel.open) this.panel.close();
    this.mode = '';
  }

  closeAll() {
    this.commands.close();
    this.menu.close();
    this.closePanel();
  }
}
