import { checkpointOrSaveSelection, type NoteActions } from '../shell/note-actions';
import type { NoteSession } from '../session';
import type { Note, ImportConflictPolicy, ImportInput, ImportReport, IntegrityReport, VacuumReport } from '../types';
import type { ModalHost } from '../ui/modal-host';
import { $, on } from '../ui/dom';

export class MaintenanceService {
  private pendingScratchpad = new Map<string, Note>();
  private capturedScratchpad?: string;

  constructor(private actions: NoteActions, private host: ModalHost, private syncEditor: (session: NoteSession) => void) {}

  bindImport(signal: AbortSignal) {
    on($('#export-markdown'), 'click', () => {
      this.host.menu.close();
      void this.runExportMarkdown();
    }, { signal });
    const fileInput = $('#import-file-input') as HTMLInputElement;
    on(fileInput, 'change', () => {
      const files = Array.from(fileInput.files ?? []);
      fileInput.value = '';
      const policy = this.host.mode === 'settings' && this.host.panel.open
        ? $<HTMLSelectElement>('#import-policy', this.host.panel)?.value : undefined;
      if (files.length) void this.importFileObjects(files,
        policy === 'skip_duplicate' || policy === 'overwrite_by_title' ? policy : 'create_new');
    }, { signal });
    const writing = $('.writing');
    on(writing, 'dragover', e => {
      if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
    }, { signal });
    on(writing, 'drop', e => {
      const files = Array.from(e.dataTransfer?.files ?? []).filter(f => /\.(md|txt)$/i.test(f.name) || f.type.startsWith('text/'));
      if (!files.length) return;
      e.preventDefault();
      void this.importFileObjects(files, 'create_new');
    }, { signal });
  }

  private async flushCurrentEdits() {
    try {
      await this.actions.current?.flush();
    } catch (error) {
      throw new Error(this.actions.i18n.t('maintenanceSaveFailed', { error: String(error) }));
    }
  }

  private pathNotice(message: string, path: string) {
    this.actions.notice(message, {
      label: this.actions.i18n.t('copyPath'),
      run: () => navigator.clipboard.writeText(path),
    });
  }

  private runIo(fail: (error: string) => string, flush: boolean, task: () => Promise<void>) {
    return this.actions.perform(async () => {
      if (flush) await this.flushCurrentEdits();
      try { await task(); }
      catch (error) { throw new Error(fail(String(error))); }
    });
  }

  async runHotBackup() {
    const { actions } = this, t = actions.i18n.t;
    await this.actions.perform(async () => {
      if (!actions.bridge.hotBackup) throw new Error(t('backupFailed', { error: 'unavailable' }));
      await this.flushCurrentEdits();
      try {
        const rep = await actions.bridge.hotBackup();
        this.pathNotice(`${t('backupSuccess', { path: rep.path })} (${(rep.bytes / 1024).toFixed(1)} KB, SHA-256 ${rep.sha256.slice(0, 12)}…)`, rep.path);
      } catch (error) { throw new Error(t('backupFailed', { error: String(error) })); }
    });
  }

  async restoreBackup(path: string) {
    const { actions } = this, t = actions.i18n.t;
    if (actions.bridge.restoreBackup) await this.runIo(error => t('backupRestoreFailed', { error }), false, async () => {
      const report = await actions.bridge.restoreBackup!(path);
      actions.notice(t('backupRestored', { path: report.db_path, count: report.notes_count, sha: report.sha256 }));
    });
  }

  async runExportMarkdown() {
    const { actions } = this, t = actions.i18n.t;
    if (actions.current && actions.bridge.exportNoteMarkdown) await this.runIo(error => t('exportFailed', { error }), true, async () => {
      if (!actions.current) return;
      const rep = await actions.bridge.exportNoteMarkdown!(actions.current.note.id);
      this.pathNotice(t('exportSuccess', { path: rep.path }), rep.path);
    });
  }

  async runExportZip(includeDeleted = false) {
    const { actions } = this, t = actions.i18n.t;
    if (actions.bridge.exportAllZip) await this.runIo(error => t('exportFailed', { error }), true, async () => {
      await actions.sessions.checkpointDirty('history');
      const rep = await actions.bridge.exportAllZip!(includeDeleted);
      this.pathNotice(`${t('exportSuccess', { path: rep.path })} (${rep.notes_count})`, rep.path);
    });
  }

  async openScratchpad(savedId?: string) {
    const id = this.capturedScratchpad || savedId;
    if (id) await this.actions.switchNote(id);
    else this.actions.notice(this.actions.i18n.t('noScratchpad'));
  }

  receiveScratchpad(updated: Note) {
    this.capturedScratchpad = updated.id;
    const session = this.actions.current?.note.id === updated.id ? this.actions.current : this.actions.sessions.get(updated.id);
    if (session && updated.revision <= session.acknowledged) return;
    const previous = this.pendingScratchpad.get(updated.id);
    if (!previous || updated.revision > previous.revision) this.pendingScratchpad.set(updated.id, updated);
    if (session) this.reconcileScratchpad(session);
  }

  reconcileScratchpad(session: NoteSession) {
    const update = this.pendingScratchpad.get(session.note.id);
    if (!update) return;
    const active = session === this.actions.current;
    if (update.revision > session.acknowledged && (!session.saved || (active && this.actions.composing))) {
      if (active) this.actions.notice(this.actions.i18n.t('scratchpadUpdatedWhileEditing'));
      return;
    }
    this.pendingScratchpad.delete(update.id);
    if (update.revision <= session.note.revision) return;
    session.acceptRestored(update, true);
    if (active) this.syncEditor(session);
  }

  async runCaptureClipboard() {
    const { actions } = this;
    await actions.perform(async () => {
      if (!actions.bridge.captureClipboard) return;
      await this.flushCurrentEdits();
      const res = await actions.bridge.captureClipboard();
      this.receiveScratchpad(res.note);
      if (actions.current?.note.id !== res.note.id || (actions.current.saved && !actions.composing)) {
        actions.notice(actions.i18n.t('checkpointSaved'));
      }
    });
  }

  async importFileObjects(files: File[], policy: ImportConflictPolicy) {
    const { actions } = this;
    const t = actions.i18n.t;
    await actions.perform(async () => {
      let report: ImportReport;
      try {
        const inputs: ImportInput[] = await Promise.all(
          files.map(async file => ({ filename: file.name, content: await file.text() })),
        );
        if (actions.current) await checkpointOrSaveSelection(actions.current, 'switch');
        if (policy === 'overwrite_by_title') await actions.sessions.checkpointDirty('switch');
        report = await actions.bridge.data<ImportReport>({ type: 'import_files', files: inputs, policy });
      } catch (error) {
        throw new Error(t('importFailed', { error: String(error) }));
      }
      const id = report.imported_ids[0];
      if (id) {
        // Keep activation inside the same mutation, including when quit is queued.
        if (policy === 'overwrite_by_title') {
          for (const other of new Set(report.imported_ids.slice(1))) {
            if (other === id) continue;
            const active = actions.current;
            if (other === active?.note.id) {
              active.acceptRestored(await actions.bridge.data<Note>({ type: 'get_note', id: other }));
              this.syncEditor(active);
            } else actions.sessions.delete(other);
          }
        }
        const note = await actions.bridge.data<Note>({ type: 'get_note', id });
        await actions.bridge.data({ type: 'set_active', id });
        this.host.closeAll();
        actions.activate(note);
      }
      const conflicts = report.skipped || report.overwritten ? ' · ' + t('importConflicts', {
        skipped: report.skipped, overwritten: report.overwritten,
      }) : '';
      actions.notice(t('importSuccess', { count: report.imported_ids.length }) + conflicts);
    });
  }

  async runIntegrityCheck() {
    const currentPanel = this.host.panelScope();
    await this.actions.perform(async () => {
      const report = await this.actions.bridge.data<IntegrityReport & { ok?: boolean; quick_check_ok?: boolean }>({ type: 'integrity_check' });
      const result = currentPanel() && $('#maintenance-result', this.host.panel);
      if (!result) return;
      // Older hosts return the raw PRAGMA text and FK flag only.
      const quick = report.quick_check === 'ok';
      const ok = Boolean((report.ok ?? quick) && (report.quick_check_ok ?? quick) && quick && report.foreign_key_ok);
      result.textContent = `${this.actions.i18n.t(ok ? 'integritySuccess' : 'integrityFailed')} (SQLite ${report.sqlite_version}, quick_check=${report.quick_check}, FK=${report.foreign_key_ok ? 'ok' : 'err'}, notes=${report.notes_count}, versions=${report.versions_count}, DB=${(report.db_bytes / 1024).toFixed(1)} KB, WAL=${(report.wal_bytes / 1024).toFixed(1)} KB)`;
    });
  }

  async runVacuum() {
    const currentPanel = this.host.panelScope();
    await this.actions.perform(async () => {
      await this.flushCurrentEdits();
      const rep = await this.actions.bridge.data<VacuumReport>({ type: 'vacuum' });
      const result = currentPanel() && $('#maintenance-result', this.host.panel);
      if (!result) return;
      result.textContent = `${this.actions.i18n.t('vacuumSuccess')} (${(rep.before_bytes / 1024).toFixed(1)} KB -> ${(rep.after_bytes / 1024).toFixed(1)} KB)`;
    });
  }
}
