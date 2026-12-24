import { App, ButtonComponent, Modal, Notice, Setting, TFile, normalizePath, parseYaml } from 'obsidian';
import { DuplicateGroup, DuplicateNote, DuplicateSelection, customDifferences, defaultKeeper, directMatch, duplicatePreview, findDuplicateGroups, hasUniqueAnnotations, prepareDuplicateNote, riskyRemovals, safeRemovals } from './duplicates';

interface DuplicateSettings { rootFolder: string; language: string; duplicateThreshold?: number; }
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

class RiskyReviewModal extends Modal {
  constructor(app: App, private note: DuplicateNote, private keeper: DuplicateNote, private onConfirm: () => void) {
    super(app);
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h2', { text: 'Review duplicate copy' });
    contentEl.createEl('p', { text: 'This copy has notes or custom properties that differ from the keeper. Nothing is removed until you confirm here.' });
    contentEl.createEl('p', { text: `Copy: ${this.note.path}` });
    contentEl.createEl('p', { text: `Keeper: ${this.keeper.path}` });
    const extras = this.note.extras.trim();
    if (extras) {
      contentEl.createEl('h3', { text: 'Extra notes / content' });
      contentEl.createEl('pre', { text: extras.length > 6000 ? extras.slice(0, 6000) + '\n…' : extras });
    }
    const diffs = customDifferences(this.note, this.keeper);
    const keys = Object.keys(diffs);
    if (keys.length) {
      contentEl.createEl('h3', { text: 'Custom properties that differ' });
      for (const key of keys) {
        const row = contentEl.createDiv();
        row.createEl('strong', { text: key });
        row.createEl('div', { text: `This copy: ${JSON.stringify(diffs[key].remove)}` });
        row.createEl('div', { text: `Keeper: ${JSON.stringify(diffs[key].keep)}` });
      }
    }
    if (!extras && keys.length === 0) contentEl.createEl('p', { text: 'No differences were detected.' });
    new Setting(contentEl).addButton(button => button.setButtonText('Include in removal').setWarning().onClick(() => { this.close(); this.onConfirm(); }))
      .addButton(button => button.setButtonText('Cancel').onClick(() => this.close()));
  }
}

class DuplicateReviewModal extends Modal {
  private keepers = new Map<number, string>();
  private acknowledged = new Set<string>();
  private page = 0;
  private readonly perPage = 10;

  constructor(app: App, private groups: DuplicateGroup[], private apply: (selections: DuplicateSelection[]) => Promise<boolean>) {
    super(app);
    groups.forEach((group, index) => this.keepers.set(index, defaultKeeper(group)));
  }

  onOpen() { this.render(); }
  onClose() { this.contentEl.empty(); }

  private groupState(index: number) {
    const group = this.groups[index], keeper = this.keepers.get(index)!;
    const keeperNote = group.notes.find(note => note.path === keeper)!;
    const safe = safeRemovals(group, keeper);
    const risky = riskyRemovals(group, keeper);
    const reviewed = risky.filter(path => this.acknowledged.has(path));
    return { group, keeper, keeperNote, safe, risky, reviewed, selected: [...safe, ...reviewed] };
  }

  private selections(): DuplicateSelection[] {
    return this.groups.flatMap((group, index) => this.groupState(index).selected.map(remove => ({
      keep: this.keepers.get(index)!,
      remove,
      annotationsReviewed: this.acknowledged.has(remove),
    })));
  }

  private render() {
    this.contentEl.empty();
    let safeTotal = 0, riskyTotal = 0;
    for (let index = 0; index < this.groups.length; index++) {
      const state = this.groupState(index);
      safeTotal += state.safe.length;
      riskyTotal += state.risky.length;
    }
    const totalSelected = this.selections().length;

    this.contentEl.createEl('h2', { text: 'Review subtitle duplicates' });
    this.contentEl.createEl('p', { text: `Copies without unique notes are pre-selected: ${safeTotal} safe duplicate${safeTotal === 1 ? '' : 's'} in ${this.groups.length} group${this.groups.length === 1 ? '' : 's'}. ${riskyTotal} more need a look because they contain extra notes or custom properties. Nothing is removed until you press the button at the bottom.` });
    this.contentEl.createEl('p', { text: 'The keeper is chosen for you (most complete copy first); change it with the dropdown if you prefer another. Safe copies are removed together in one backup-and-trash step. Reviewed risky copies are included only after you confirm their extras.' });

    const start = this.page * this.perPage, end = Math.min(start + this.perPage, this.groups.length);
    this.contentEl.createEl('p', { text: `Groups ${start + 1}–${end} of ${this.groups.length}. Selected for removal: ${totalSelected}.` });

    for (let index = start; index < end; index++) {
      const state = this.groupState(index);
      this.contentEl.createEl('h3', { text: `Group ${index + 1}: ${state.keeperNote.title}` });
      this.contentEl.createEl('p', { text: `${state.group.notes.length} copies · ${state.safe.length} safe · ${state.risky.length} need review.` });

      new Setting(this.contentEl).setName('Keep this note').addDropdown(dropdown => {
        for (const note of state.group.notes) dropdown.addOption(note.path, note.path);
        dropdown.setValue(state.keeper).onChange(path => {
          this.keepers.set(index, path);
          // Reviews were against the previous keeper; forget them so nothing risky is removed unexamined.
          for (const note of state.group.notes) this.acknowledged.delete(note.path);
          this.render();
        });
      });

      for (const note of state.group.notes) {
        const isKeeper = note.path === state.keeper;
        const match = isKeeper ? undefined : directMatch(state.group, state.keeper, note.path);
        const safe = !isKeeper && !!match && !hasUniqueAnnotations(note, state.keeperNote);
        const risky = !isKeeper && !!match && hasUniqueAnnotations(note, state.keeperNote);
        const reviewed = risky && this.acknowledged.has(note.path);
        const setting = new Setting(this.contentEl).setName(note.path);
        const open = (button: ButtonComponent) => button.setButtonText('Open').onClick(() => { void this.app.workspace.openLinkText(note.path, '', true); });

        if (isKeeper) {
          setting.setDesc(`Keeper — this file stays unchanged. ${note.wordCount} words.`).addButton(open);
        } else if (safe) {
          const text = match!.exact ? 'Identical normalized transcript' : (match!.score * 100).toFixed(1) + '% text similarity';
          setting.setDesc(`${text}; ${note.wordCount} words; no unique notes or properties. Pre-selected for removal.`).addButton(open);
        } else if (risky) {
          setting.setDesc(reviewed
            ? `Reviewed extras; ${note.wordCount} words. Tick to include in removal, untick to keep.`
            : `Has extra notes or custom properties that differ from the keeper; ${note.wordCount} words. Review before including.`);
          setting.addButton(open);
          setting.addButton(button => button.setButtonText(reviewed ? 'Review again' : 'Review extras').onClick(() => {
            new RiskyReviewModal(this.app, note, state.keeperNote, () => { this.acknowledged.add(note.path); this.render(); }).open();
          }));
          if (reviewed) {
            setting.addToggle(toggle => toggle.setValue(true).onChange(value => {
              if (value) this.acknowledged.add(note.path); else this.acknowledged.delete(note.path);
              this.render();
            }));
          }
        } else {
          setting.setDesc('Does not directly match this keeper, so it is not removed with this group.').addButton(open);
        }
      }
    }

    new Setting(this.contentEl).addButton(button => button.setButtonText('Previous groups').setDisabled(this.page === 0).onClick(() => { this.page--; this.render(); }))
      .addButton(button => button.setButtonText('Next groups').setDisabled(end >= this.groups.length).onClick(() => { this.page++; this.render(); }));

    new Setting(this.contentEl).setName(`Move ${totalSelected} selected copies to vault trash`)
      .setDesc(`Backups go to JW Duplicate Backups and a report is written. ${safeTotal} safe copy${safeTotal === 1 ? '' : 's'} plus ${totalSelected - safeTotal} reviewed risky copy${totalSelected - safeTotal === 1 ? '' : 's'} will be trashed. Kept notes are not edited; links are not redirected.`)
      .addButton(button => button.setButtonText(`Back up and trash ${totalSelected} selected copy${totalSelected === 1 ? '' : 's'}`).setWarning().setDisabled(totalSelected === 0).onClick(async () => {
        button.setDisabled(true);
        const success = await this.apply(this.selections());
        if (success) this.close(); else button.setDisabled(false);
      }));
  }
}
