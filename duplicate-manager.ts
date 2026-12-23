import { App, Modal, Notice, Setting, TFile, normalizePath, parseYaml } from 'obsidian';
import { DuplicateGroup, DuplicateNote, directMatch, duplicatePreview, findDuplicateGroups, hasUniqueAnnotations, prepareDuplicateNote } from './duplicates';

interface DuplicateSettings { rootFolder: string; language: string; duplicateThreshold?: number; }
export interface DuplicateSelection { keep: string; remove: string; annotationsReviewed: boolean; }
interface DuplicatePlan { root: string; groups: DuplicateGroup[]; }

export class DuplicateManager {
  private pending: DuplicatePlan | null = null;
  constructor(private app: App) {}

  private root(settings: DuplicateSettings): string {
    const root = normalizePath(settings.rootFolder).replace(/\/$/, '');
    if (!root || root === '.' || root.startsWith('/') || /^[a-z]:/i.test(root) || root.split('/').some(part => part === '..')) throw new Error('Choose a subtitle subfolder before finding duplicates.');
    return root;
  }

  private async folder(path: string) {
    let current = '';
    for (const part of path.split('/').filter(Boolean)) {
      current = current ? current + '/' + part : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (existing instanceof TFile) throw new Error('A file occupies the folder path: ' + current);
      if (!existing) await this.app.vault.createFolder(current);
    }
  }

  async find(settings: DuplicateSettings, cancelled: () => boolean, progress: (message: string) => void) {
    this.pending = null;
    const root = this.root(settings), notes: DuplicateNote[] = [];
    const notice = new Notice('Reading subtitle notes for duplicate comparison…', 0);
    try {
      const files = this.app.vault.getMarkdownFiles().filter(file => file.path.startsWith(root + '/')).sort((a, b) => a.path.localeCompare(b.path));
      for (let i = 0; i < files.length; i++) {
        if (cancelled()) return;
        const original = await this.app.vault.read(files[i]);
        const frontmatter = original.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
        let metadata: Record<string, unknown> = {};
        if (frontmatter) {
          try { metadata = parseYaml(frontmatter[1]) || {}; }
          catch { throw new Error('Invalid YAML in ' + files[i].path + '. Fix it before comparing duplicates.'); }
        }
        const note = prepareDuplicateNote(files[i].path, original, metadata, settings.language);
        if (note) notes.push(note);
        if (i % 50 === 0) { notice.setMessage(`Reading subtitles: ${i + 1}/${files.length}`); await new Promise(resolve => setTimeout(resolve, 0)); }
      }
      const result = await findDuplicateGroups(notes, settings.duplicateThreshold ?? 98, cancelled, comparisons => {
        const message = `Comparing ${notes.length} subtitle notes: ${comparisons} candidate pairs`;
        notice.setMessage(message); progress(message);
      });
      if (result.cancelled) { new Notice('Duplicate search cancelled. No notes removed.'); return; }
      await this.folder(root);
      const report = `${root}/JW Subtitle Duplicate Preview ${new Date().toISOString().replace(/[:.]/g, '-')}.md`;
      await this.app.vault.create(report, duplicatePreview(result.groups, notes.length));
      this.pending = { root, groups: result.groups };
      progress(`Found ${result.groups.length} possible duplicate groups`);
      new Notice(`Compared ${notes.length} subtitles; found ${result.groups.length} possible duplicate groups. Preview saved in ${root}.`, 12000);
      return result;
    } finally { notice.hide(); }
  }

  review(apply: (selections: DuplicateSelection[]) => Promise<boolean>) {
    if (!this.pending) throw new Error('Run “Find JW subtitle duplicates” first.');
    if (!this.pending.groups.length) { new Notice('No duplicate groups found.'); return; }
    new DuplicateReviewModal(this.app, this.pending.groups, apply).open();
  }

  async removeSelected(settings: DuplicateSettings, selections: DuplicateSelection[], cancelled: () => boolean, progress: (message: string) => void) {
    const plan = this.pending;
    if (!plan || this.root(settings) !== plan.root) throw new Error('Run a fresh duplicate search before removing notes.');
    if (!selections.length) throw new Error('No copies selected for removal.');
    const notes = new Map(plan.groups.flatMap(group => group.notes.map(note => [note.path, note] as const)));
    const removedPaths = new Set<string>(), keptPaths = new Set(selections.map(selection => selection.keep));
    for (const selection of selections) {
      const keep = notes.get(selection.keep), remove = notes.get(selection.remove);
      const group = plan.groups.find(group => group.notes.some(note => note.path === selection.keep));
      if (!keep || !remove || !group || !directMatch(group, keep.path, remove.path)) throw new Error('A selected copy does not directly match its keeper. Review the group again.');
      if (!keep.path.startsWith(plan.root + '/') || !remove.path.startsWith(plan.root + '/')) throw new Error('Removal is limited to the subtitle folder.');
      if (removedPaths.has(remove.path) || keptPaths.has(remove.path)) throw new Error('A note cannot be both a keeper and a removal target.');
      removedPaths.add(remove.path);
      if (hasUniqueAnnotations(remove, keep) && !selection.annotationsReviewed) throw new Error('Review the extra notes and custom properties in ' + remove.path + ' before removing it.');
    }
    const unchanged = async (note: DuplicateNote): Promise<TFile> => {
      const file = this.app.vault.getAbstractFileByPath(note.path);
      if (!(file instanceof TFile) || await this.app.vault.read(file) !== note.original) throw new Error('Note changed since the duplicate preview: ' + note.path + '. Run a fresh search.');
      return file;
    };
    // Validate every selected original and keeper before making any change.
    for (const path of new Set([...keptPaths, ...removedPaths])) { if (cancelled()) return { removed: 0, failed: 0, cancelled: true }; await unchanged(notes.get(path)!); }
    this.pending = null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupRoot = `${plan.root}/JW Duplicate Backups/${stamp}`;
    await this.folder(backupRoot);
    await this.app.vault.create(`${backupRoot}/manifest.json`, JSON.stringify({ created: new Date().toISOString(), status: 'planned removals; consult the result report for completed items', selections }, null, 2));
    const reportPath = `${plan.root}/JW Subtitle Duplicate Removal ${stamp}.md`;
    const report = await this.app.vault.create(reportPath, `# JW subtitle duplicate removal\n\nBackup folder: ${backupRoot}\n\nSelected copies: ${selections.length}\nKept notes are not edited. Removed copies go to the vault trash; links are not redirected.\n\n`);
    let removed = 0, failed = 0;
    const notice = new Notice('Backing up and trashing selected duplicate copies…', 0);
    try {
      for (const selection of selections) {
        if (cancelled()) break;
        const keep = notes.get(selection.keep)!, duplicate = notes.get(selection.remove)!;
        try {
          await unchanged(keep);
          const file = await unchanged(duplicate);
          const relative = duplicate.path.slice(plan.root.length + 1);
          const backupPath = `${backupRoot}/${relative}.bak`;
          await this.folder(backupPath.slice(0, backupPath.lastIndexOf('/')));
          await this.app.vault.create(backupPath, duplicate.original);
          if (cancelled()) break;
          await unchanged(keep); await unchanged(duplicate);
          // False explicitly selects the vault .trash; never permanent deletion.
          await this.app.vault.trash(file, false);
          removed++;
          await this.app.vault.append(report, `- TRASHED ${JSON.stringify(duplicate.path)}; kept ${JSON.stringify(keep.path)}; backup ${JSON.stringify(backupPath)}\n`);
        } catch (error) {
          failed++;
          await this.app.vault.append(report, `- ERROR ${JSON.stringify(duplicate.path)}: ${String(error).replace(/[\r\n]+/g, ' ')}\n`);
        }
        const message = `${removed} copies trashed; ${failed} errors`;
        notice.setMessage(message); progress(message);
      }
      await this.app.vault.append(report, `\nRemoved: ${removed}. Errors: ${failed}. Cancelled: ${cancelled()}.\n`);
      new Notice(`Duplicate cleanup: ${removed} copies moved to the vault trash, ${failed} errors. Backups and a result report are in ${plan.root}.`, 15000);
      return { removed, failed, cancelled: cancelled() };
    } finally { notice.hide(); }
  }
}

class DuplicateReviewModal extends Modal {
  private keepers = new Map<number, string>();
  private selected = new Set<string>();
  private acknowledged = new Set<string>();
  private page = 0;
  constructor(app: App, private groups: DuplicateGroup[], private apply: (selections: DuplicateSelection[]) => Promise<boolean>) {
    super(app);
    groups.forEach((group, index) => this.keepers.set(index, group.notes[0].path));
  }
  onOpen() { this.render(); }
  onClose() { this.contentEl.empty(); }
  private selections(): DuplicateSelection[] {
    return this.groups.flatMap((group, index) => group.notes.filter(note => this.selected.has(note.path)).map(note => ({ keep: this.keepers.get(index)!, remove: note.path, annotationsReviewed: this.acknowledged.has(note.path) })));
  }
  private render() {
    this.contentEl.empty();
    this.contentEl.createEl('h2', { text: 'Review subtitle duplicates' });
    this.contentEl.createEl('p', { text: 'Choose a keeper, then select copies to remove. Nothing is preselected. Extra notes and custom properties are not merged. Backups are saved before copies move to the vault trash. Links to removed copies are not redirected.' });
    const start = this.page * 10, end = Math.min(start + 10, this.groups.length);
    this.contentEl.createEl('p', { text: `Groups ${start + 1}–${end} of ${this.groups.length}. Selected for removal: ${this.selected.size}.` });
    for (let index = start; index < end; index++) {
      const group = this.groups[index], keeper = group.notes.find(note => note.path === this.keepers.get(index))!;
      this.contentEl.createEl('h3', { text: `Group ${index + 1}: ${keeper.title}` });
      new Setting(this.contentEl).setName('Keep this note').addDropdown(dropdown => {
        for (const note of group.notes) dropdown.addOption(note.path, note.path);
        dropdown.setValue(keeper.path).onChange(path => {
          this.keepers.set(index, path);
          group.notes.forEach(note => { this.selected.delete(note.path); this.acknowledged.delete(note.path); });
          this.render();
        });
      });
      for (const note of group.notes) {
        const isKeeper = note.path === keeper.path, match = directMatch(group, keeper.path, note.path);
        const unique = !isKeeper && hasUniqueAnnotations(note, keeper);
        new Setting(this.contentEl).setName(note.path).setDesc(isKeeper ? 'Keeper — this file stays unchanged.' : match ? `${match.exact ? 'Identical normalized transcript' : (match.score * 100).toFixed(1) + '% text similarity'}; ${note.wordCount} words.${unique ? ' Has extra notes or custom properties that differ from the keeper.' : ''}` : 'Does not directly match this keeper; cannot remove with this choice.')
          .addButton(button => button.setButtonText('Open').onClick(() => { void this.app.workspace.openLinkText(note.path, '', true); }))
          .addToggle(toggle => toggle.setValue(this.selected.has(note.path)).setDisabled(isKeeper || !match || (unique && !this.acknowledged.has(note.path))).onChange(value => { if (value) this.selected.add(note.path); else this.selected.delete(note.path); this.render(); }));
        if (unique && match) new Setting(this.contentEl).setName('I reviewed the extra notes and properties in this copy').setDesc('Copy anything you want to keep before deleting. Editing a note requires a new duplicate search.').addToggle(toggle => toggle.setValue(this.acknowledged.has(note.path)).onChange(value => { if (value) this.acknowledged.add(note.path); else { this.acknowledged.delete(note.path); this.selected.delete(note.path); } this.render(); }));
      }
    }
    new Setting(this.contentEl).addButton(button => button.setButtonText('Previous groups').setDisabled(this.page === 0).onClick(() => { this.page--; this.render(); }))
      .addButton(button => button.setButtonText('Next groups').setDisabled(end >= this.groups.length).onClick(() => { this.page++; this.render(); }));
    new Setting(this.contentEl).setName(`Move ${this.selected.size} selected copies to vault trash`).setDesc('Only the selected copies will be removed. Backups are kept in JW Duplicate Backups.')
      .addButton(button => button.setButtonText('Back up and trash selected copies').setWarning().setDisabled(!this.selected.size).onClick(async () => {
        button.setDisabled(true);
        const success = await this.apply(this.selections());
        if (success) this.close(); else button.setDisabled(false);
      }));
  }
}
