import { App, Notice, TFile, normalizePath, parseYaml } from 'obsidian';
import { CatalogIndex, discoverCatalog } from './taxonomy';
import { videoId } from './catalog';
import { ManagedNote, ReorganizationEntry, planReorganization, reorganizationPreview } from './reorganization';

interface DestinationSettings { rootFolder: string; language: string; }
export class ReorganizationManager {
  private pending: { root: string; language: string; index: CatalogIndex; entries: ReorganizationEntry[] } | null = null;
  constructor(private app: App) {}

  private async ensureFolder(path: string) {
    let current = '';
    for (const part of normalizePath(path).split('/').filter(Boolean)) {
      current = current ? current + '/' + part : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (existing instanceof TFile) throw new Error('A file occupies the folder path: ' + current);
      if (!existing) await this.app.vault.createFolder(current);
    }
  }

  private async managedNotes(root: string, cancelled: () => boolean): Promise<ManagedNote[]> {
    const notes: ManagedNote[] = [];
    for (const file of this.app.vault.getMarkdownFiles().filter(file => file.path.startsWith(root + '/'))) {
      if (cancelled()) break;
      const content = await this.app.vault.read(file);
      const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      if (!match || !/^jwVideoId:/m.test(match[1])) continue;
      try {
        const metadata = parseYaml(match[1]);
        if (metadata && videoId(metadata.jwVideoId)) notes.push({ path: file.path, metadata });
      } catch { throw new Error(`Cannot read subtitle metadata in ${file.path}. Fix its YAML first.`); }
    }
    return notes.sort((a, b) => a.path.localeCompare(b.path));
  }

  async preview(settings: DestinationSettings, json: (url: string) => Promise<unknown>, cancelled: () => boolean, progress: (message: string) => void) {
    this.pending = null;
    const language = settings.language.trim().toUpperCase(), root = normalizePath(settings.rootFolder);
    if (!language) throw new Error('Choose a subtitle language first.');
    const notice = new Notice('Reading JW.ORG categories for the reorganization preview…', 0);
    try {
      const index = await discoverCatalog({ language, json, cancelled, progress: (categories, videos) => {
        const message = `Reading categories: ${categories}; videos: ${videos}`;
        notice.setMessage(message); progress(message);
      } });
      if (index.cancelled) { new Notice('Preview cancelled. No transcripts changed.'); return; }
      if (index.failures.length) throw new Error(`Category discovery had ${index.failures.length} errors. No reorganization will be applied. First error: ${index.failures[0].message}`);
      const notes = await this.managedNotes(root, cancelled);
      if (cancelled()) return;
      const entries = planReorganization(notes, index, root, language, this.app.vault.getAllLoadedFiles().map(file => file.path).filter(path => path.startsWith(root + '/')));
      await this.ensureFolder(root);
      const path = `${root}/JW Subtitle Reorganization Preview ${new Date().toISOString().replace(/[:.]/g, '-')}.md`;
      await this.app.vault.create(path, reorganizationPreview(entries, language));
      this.pending = { root, language, index, entries };
      new Notice(`Preview saved to ${path}. Review it, then run “Apply previewed JW subtitle reorganization”.`, 15000);
      progress('Preview ready — no transcripts changed');
    } finally { notice.hide(); }
  }

  async apply(settings: DestinationSettings, cancelled: () => boolean, progress: (message: string) => void) {
    const pending = this.pending;
    if (!pending) throw new Error('Generate and review a reorganization preview first.');
    if (normalizePath(settings.rootFolder) !== pending.root || settings.language.trim().toUpperCase() !== pending.language) throw new Error('Settings changed. Generate a new preview.');
    const fresh = planReorganization(await this.managedNotes(pending.root, cancelled), pending.index, pending.root, pending.language, this.app.vault.getAllLoadedFiles().map(file => file.path).filter(path => path.startsWith(pending.root + '/')));
    if (cancelled()) return;
    if (JSON.stringify(fresh) !== JSON.stringify(pending.entries)) throw new Error('Notes or destinations changed after the preview. Generate a new preview.');
    this.pending = null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupRoot = `${pending.root}/JW Reorganization Backups/${stamp}`;
    const results: string[] = [];
    let completed = 0;
    const actionable = fresh.filter(entry => entry.action === 'move' || entry.action === 'update');
    const notice = new Notice('Applying reviewed subtitle reorganization…', 0);
    try {
      for (const entry of actionable) {
        if (cancelled()) break;
        const message = `Reorganizing ${completed}/${actionable.length}`;
        notice.setMessage(message); progress(message);
        try {
          const file = this.app.vault.getAbstractFileByPath(entry.from);
          if (!(file instanceof TFile)) throw new Error('Source note is no longer available');
          const destination = this.app.vault.getAbstractFileByPath(entry.to);
          if (destination && destination !== file) throw new Error('Destination already exists; left unchanged');
          const backupPath = `${backupRoot}/${entry.from}.bak`;
          await this.ensureFolder(backupPath.slice(0, backupPath.lastIndexOf('/')));
          await this.app.vault.create(backupPath, await this.app.vault.read(file));
          await this.ensureFolder(entry.to.slice(0, entry.to.lastIndexOf('/')));
          if (cancelled()) break;
          if (entry.from !== entry.to) await this.app.fileManager.renameFile(file, entry.to);
          await this.app.fileManager.processFrontMatter(file, metadata => { Object.assign(metadata, entry.properties); });
          completed++;
          results.push(`- OK ${JSON.stringify(entry.from)} → ${JSON.stringify(entry.to)}`);
        } catch (error) { results.push(`- ERROR ${JSON.stringify(entry.from)}: ${error instanceof Error ? error.message : String(error)}`); }
      }
      await this.ensureFolder(pending.root);
      await this.app.vault.create(`${pending.root}/JW Subtitle Reorganization Result ${stamp}.md`, ['# JW subtitle reorganization result', '', `Completed: ${completed}/${actionable.length}`, `Cancelled: ${cancelled()}`, `Original note backups: ${backupRoot}`, '', ...results, ''].join('\n'));
      new Notice(`Reorganization ${cancelled() ? 'cancelled' : 'finished'}: ${completed}/${actionable.length} notes updated. Result report and original-note backups saved.`, 15000);
      progress(cancelled() ? 'Cancelled' : 'Reorganization finished');
    } finally { notice.hide(); }
  }
}
