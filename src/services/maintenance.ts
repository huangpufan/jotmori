import type { NoteActions } from '../shell/note-actions';
import type { NoteSession } from '../session';
import type { Note, ImportConflictPolicy, ImportInput, ImportReport, IntegrityReport, VacuumReport } from '../types';
import { $ } from '../ui/dom';

export class MaintenanceService {
  constructor(private actions: NoteActions, private syncEditor: (session: NoteSession) => void) {}

  bindImport(signal: AbortSignal) {
    const fileInput = $('#import-file-input') as HTMLInputElement;
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files ?? []);
      fileInput.value = '';
      if (files.length) void this.importFileObjects(files, 'create_new');
    }, { signal });
    const writing = $('.writing');
    writing.addEventListener('dragover', e => {
      if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
    }, { signal });
    writing.addEventListener('drop', e => {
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

  async runHotBackup() {
    const t = this.actions.i18n.t;
    await this.actions.perform(async () => {
      if (!this.actions.bridge.hotBackup) throw new Error(t('backupFailed', { error: 'unavailable' }));
      await this.flushCurrentEdits();
      try {
        const rep = await this.actions.bridge.hotBackup();
        this.actions.notice(`${t('backupSuccess', { path: rep.path })} (${(rep.bytes / 1024).toFixed(1)} KB, SHA-256 ${rep.sha256.slice(0, 12)}…)`);
      } catch (error) { throw new Error(t('backupFailed', { error: String(error) })); }
    });
  }

  async runExportMarkdown() {
    const t = this.actions.i18n.t;
    await this.actions.perform(async () => {
      if (!this.actions.current || !this.actions.bridge.exportNoteMarkdown) return;
      await this.flushCurrentEdits();
      try {
        const rep = await this.actions.bridge.exportNoteMarkdown(this.actions.current.note.id);
        this.actions.notice(t('exportSuccess', { path: rep.path }));
      } catch (error) { throw new Error(t('exportFailed', { error: String(error) })); }
    });
  }

  async runExportZip() {
    const t = this.actions.i18n.t;
    await this.actions.perform(async () => {
      if (!this.actions.bridge.exportAllZip) return;
      await this.flushCurrentEdits();
      try {
        await this.actions.sessions.checkpointDirty('history');
        const rep = await this.actions.bridge.exportAllZip(true);
        this.actions.notice(`${t('exportSuccess', { path: rep.path })} (${rep.notes_count})`);
      } catch (error) { throw new Error(t('exportFailed', { error: String(error) })); }
    });
  }

  receiveScratchpad(updated: Note) {
    if (this.actions.current?.note.id !== updated.id) {
      if (!this.actions.sessions.get(updated.id)?.needsCheckpoint) this.actions.sessions.delete(updated.id);
      return;
    }
    if (!this.actions.current.saved || this.actions.composing) {
      this.actions.notice(this.actions.i18n.t('scratchpadUpdatedWhileEditing'));
      return;
    }
    if (updated.revision <= this.actions.current.note.revision) return;
    this.actions.current.acceptRestored(updated);
    this.syncEditor(this.actions.current);
  }

  async runCaptureClipboard() {
    if (!this.actions.bridge.captureClipboard) return;
    try {
      const res = await this.actions.bridge.captureClipboard();
      this.receiveScratchpad(res.note);
      if (this.actions.current?.note.id !== res.note.id || (this.actions.current.saved && !this.actions.composing)) {
        this.actions.notice(this.actions.i18n.t('checkpointSaved'));
      }
    } catch (e) {
      this.actions.notice(String(e));
    }
  }

  async importFileObjects(files: File[], policy: ImportConflictPolicy) {
    const t = this.actions.i18n.t;
    try {
      const inputs: ImportInput[] = await Promise.all(
        files.map(async file => ({ filename: file.name, content: await file.text() })),
      );
      const report = await this.actions.bridge.data<ImportReport>({ type: 'import_files', files: inputs, policy });
      this.actions.notice(t('importSuccess', { count: report.imported_ids.length + report.overwritten }));
      if (report.imported_ids[0]) await this.actions.switchNote(report.imported_ids[0]);
    } catch (e) {
      this.actions.notice(t('importFailed', { error: String(e) }));
    }
  }

  async runIntegrityCheck() {
    await this.actions.perform(async () => {
      const result = $('#maintenance-result');
      const report = await this.actions.bridge.data<IntegrityReport & { ok?: boolean; quick_check_ok?: boolean }>({ type: 'integrity_check' });
      // Older hosts return the raw PRAGMA text and FK flag only.
      const quick = report.quick_check === 'ok';
      const ok = Boolean((report.ok ?? quick) && (report.quick_check_ok ?? quick) && quick && report.foreign_key_ok);
      result.textContent = `${this.actions.i18n.t(ok ? 'integritySuccess' : 'integrityFailed')} (SQLite ${report.sqlite_version}, quick_check=${report.quick_check}, FK=${report.foreign_key_ok ? 'ok' : 'err'}, notes=${report.notes_count}, versions=${report.versions_count}, DB=${(report.db_bytes / 1024).toFixed(1)} KB, WAL=${(report.wal_bytes / 1024).toFixed(1)} KB)`;
    });
  }

  async runVacuum() {
    await this.actions.perform(async () => {
      const result = $('#maintenance-result');
      await this.flushCurrentEdits();
      const rep = await this.actions.bridge.data<VacuumReport>({ type: 'vacuum' });
      result.textContent = `${this.actions.i18n.t('vacuumSuccess')} (${(rep.before_bytes / 1024).toFixed(1)} KB -> ${(rep.after_bytes / 1024).toFixed(1)} KB)`;
    });
  }
}
