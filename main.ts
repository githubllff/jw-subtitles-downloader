import { App, Notice, Plugin, PluginSettingTab, Setting, TFile, normalizePath, requestUrl, Platform } from 'obsidian';

import { parseYaml } from 'obsidian';
import { existingVideoId, scanCatalog, ScanSummary } from './catalog';
import { Classification, discoverCatalog, categoryFolder, categoryProperties } from './taxonomy';
import { ReorganizationManager } from './migration';
import { DuplicateManager } from './duplicate-manager';

type OutputMode = 'vtt' | 'plain' | 'both';
type Category = 'broadcasting' | 'talks' | 'news-reports' | 'morning-worship' | 'other';

interface Settings { rootFolder: string; language: string; requestDelayMs: number; outputMode: OutputMode; mobileOptimized: boolean; includeAudioDescriptions: boolean; duplicateThreshold: number; }
const DEFAULT_SETTINGS: Settings = { rootFolder: 'JW Subtitles', language: 'E', requestDelayMs: Platform.isMobile ? 1500 : 750, outputMode: 'both', mobileOptimized: true, includeAudioDescriptions: true, duplicateThreshold: 98 };
interface MediaDetails { id: string; title: string; speaker?: string; year: number; category: Category; pageUrl: string; vtt: string; classification?: Classification; }
interface SourceLink { url: string; title?: string; }
interface DownloadEntry { id: string; title: string; path: string; language: string; timestamp: string; }

export default class JwSubtitlesPlugin extends Plugin {
  settings!: Settings;
  cancelling = false;
  private busy = false;
  private migration?: ReorganizationManager;
  private duplicates?: DuplicateManager;
  private downloadLogWarnings: string[] = [];
  statusBarEl: HTMLElement | null = null;

  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.statusBarEl = this.addStatusBarItem();
    this.addCommand({ id: 'sync', name: 'Sync JW subtitles', callback: () => this.runOperation(() => this.sync()) });
    this.addCommand({ id: 'scan-missing', name: 'Scan JW.ORG and download missing subtitles', callback: () => this.startMissingScan() });
    this.addCommand({ id: 'cancel', name: 'Cancel JW subtitle sync', callback: () => { this.cancelling = true; this.updateStatus('Cancelled'); } });
    this.addCommand({ id: 'recategorize', name: 'Preview JW subtitle reorganization', callback: () => this.runOperation(() => this.reorganizeExistingNotes()) });
    this.addCommand({ id: 'apply-reorganization', name: 'Apply previewed JW subtitle reorganization', callback: () => this.runOperation(() => this.applyReorganization()) });
    this.addSettingTab(new SettingsTab(this.app, this));
    this.addCommand({ id: 'find-duplicates', name: 'Find JW subtitle duplicates', callback: () => this.startDuplicateSearch() });
    this.addCommand({ id: 'review-duplicates', name: 'Review JW subtitle duplicates', callback: () => this.runOperation(async () => this.reviewDuplicates()) });
  }

  onunload() { this.cancelling = true; }
  private updateStatus(message: string) { if (this.statusBarEl) this.statusBarEl.setText(message ? `JW Sync: ${message}` : ''); }
  private async log(source: TFile, message: string) { let text = await this.app.vault.read(source); if (!text.includes('## Sync log')) text += '\n\n## Sync log\n'; text += `- ${new Date().toISOString()} ${message}\n`; await this.app.vault.modify(source, text); }

  startMissingScan() { return this.runOperation(() => this.scanMissing()); }

  startDuplicateSearch() {
    return this.runOperation(async () => {
      this.duplicates ||= new DuplicateManager(this.app);
      const result = await this.duplicates.find({ ...this.settings }, () => this.cancelling, message => this.updateStatus(message));
      if (result && !this.cancelling) this.reviewDuplicates();
    });
  }

  private reviewDuplicates() {
    if (!this.duplicates) throw new Error('Run Find JW subtitle duplicates first.');
    this.duplicates.review(async selections => {
      let completed = false;
      await this.runOperation(async () => {
        await this.duplicates!.removeSelected({ ...this.settings }, selections, () => this.cancelling, message => this.updateStatus(message));
        completed = true;
      });
      return completed;
    });
  }

  private async runOperation(action: () => Promise<void>) {
    if (this.busy) { new Notice('A JW subtitle operation is already running. Cancel it or wait for it to finish.'); return; }
    this.busy = true;
    this.cancelling = false;
    this.downloadLogWarnings = [];
    try { await action(); }
    catch (error) {
      console.error('JW subtitle operation failed:', error);
      new Notice(`JW subtitles: ${error instanceof Error ? error.message : String(error)}`, 10000);
      this.updateStatus('Failed');
    } finally {
      this.busy = false;
      if (this.downloadLogWarnings.length) new Notice(`${this.downloadLogWarnings.length} transcripts were saved but could not be added to the download log. See the scan report or developer console for details.`, 15000);
    }
  }

  private createRequest(settings: Settings) {
    let nextRequest = 0;
    const delay = Number.isFinite(settings.requestDelayMs) ? Math.max(750, settings.requestDelayMs) : 750;
    const waitUntil = async (time: number) => {
      while (Date.now() < time && !this.cancelling) await sleep(Math.min(100, time - Date.now()));
      if (this.cancelling) throw new Error('Cancelled');
    };
    const request = async (url: string) => {
      for (let attempt = 0; ; attempt++) {
        await waitUntil(nextRequest);
        let response;
        try { response = await requestUrl({ url, throw: false }); }
        catch (error) {
          nextRequest = Date.now() + delay * (attempt + 1);
          if (attempt < 2 && !this.cancelling) continue;
          throw error;
        }
        nextRequest = Date.now() + delay;
        if (response.status >= 200 && response.status < 300) return response;
        if (attempt < 2 && (response.status === 429 || response.status >= 500)) {
          const retryAfter = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'retry-after')?.[1];
          const retryMs = retryAfter ? (/^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now()) : 0;
          nextRequest = Date.now() + Math.max(delay * (attempt + 2), Number.isFinite(retryMs) ? retryMs : 0);
          continue;
        }
        throw new Error(`HTTP ${response.status} fetching ${url}`);
      }
    };
    return request;
  }

  private async existingIds(settings: Settings) {
    const existingIds = new Set<string>();
    // Inspect only the configured subtitle folder, never unrelated vault notes.
    const subtitleRoot = normalizePath(settings.rootFolder);
    for (const file of this.app.vault.getMarkdownFiles().filter(file => file.path.startsWith(subtitleRoot + '/'))) {
      if (this.cancelling) break;
      const content = await this.app.vault.read(file);
      const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      if (!match || !/^jwVideoId:/m.test(match[1])) continue;
      let metadata: Record<string, unknown>;
      try { metadata = parseYaml(match[1]); }
      catch { throw new Error(`Cannot read subtitle metadata in ${file.path}. Fix its YAML before scanning.`); }
      const id = existingVideoId(metadata || {}, content.slice(match[0].length), settings.language);
      if (id) existingIds.add(id);
    }
    return existingIds;
  }

  private async scanMissing() {
    const settings = { ...this.settings };
    settings.language = settings.language.trim().toUpperCase();
    if (!settings.language) throw new Error('Set a subtitle language in the plugin settings first.');
    const notice = new Notice('JW subtitles: checking existing notes…', 0);
    try {
      const existingIds = await this.existingIds(settings);
      if (this.cancelling) return;
      const request = this.createRequest(settings);
      let lastProgress = 0;
      const downloads: DownloadEntry[] = [];
      const summary = await scanCatalog({
        language: settings.language, existingIds, includeAudioDescriptions: settings.includeAudioDescriptions,
        cancelled: () => this.cancelling,
        json: async url => (await request(url)).json,
        text: async url => (await request(url)).text,
        save: async (id, item, vtt, categoryKey, classification) => {
          const rawTitle = decodeHtml(item.title || id).trim();
          const category = categoryFor('', categoryKey);
          const { title, speaker } = parseTitleAndSpeaker(rawTitle, category, id);
          downloads.push(await this.write({ id, title, speaker, year: parseYear(id, item.firstPublished, rawTitle), category, pageUrl: directVideoUrl(id, settings.language), vtt, classification }, { settings, createOnly: true }));
        },
        progress: summary => {
          if (Date.now() - lastProgress < 500) return;
          lastProgress = Date.now();
          const message = `${summary.categories} categories; ${summary.downloaded} downloaded, ${summary.existing} already saved, ${summary.failures.length} errors`;
          notice.setMessage(`JW scan: ${message}`); this.updateStatus(message);
        },
      });
      await this.saveScanReport(summary, settings, downloads);
      const state = summary.cancelled ? 'Cancelled' : summary.failures.length ? 'Finished with errors' : 'Complete';
      new Notice(`JW scan ${state.toLowerCase()}: ${summary.downloaded} downloaded, ${summary.existing} already saved, ${summary.noSubtitles} without subtitles, ${summary.failures.length} errors. Report saved in ${settings.rootFolder}.`, 15000);
      this.updateStatus(state);
    } finally { notice.hide(); if (this.cancelling) this.updateStatus('Cancelled'); }
  }

  private async saveScanReport(summary: ScanSummary, settings: Settings, downloads: DownloadEntry[]) {
    const root = normalizePath(settings.rootFolder);
    if (!this.app.vault.getAbstractFileByPath(root)) await this.app.vault.createFolder(root);
    const timestamp = new Date().toISOString();
    const state = summary.cancelled ? 'Cancelled (partial scan)' : summary.failures.length ? 'Finished with errors (coverage may be incomplete)' : 'Complete';
    const lines = ['# JW subtitle scan', '', `Date: ${timestamp}`, `Language: ${settings.language}`, `Status: ${state}`, '', `- Categories visited: ${summary.categories}`, `- Unique videos found: ${summary.discovered}`, `- Already saved: ${summary.existing}`, `- Downloaded: ${summary.downloaded}`, `- Without subtitles: ${summary.noSubtitles}`, `- Errors: ${summary.failures.length}`, '', 'Run the scan again to retry missing content. Existing transcripts are preserved.', '', '## Errors', ...summary.failures.map(failure => `- ${failure.target}: ${failure.message.replace(/[\r\n]+/g, ' ')}`)];
    lines.push('', `- Audio descriptions excluded by setting: ${summary.excludedAudioDescriptions}`);
    lines.push('', '## Downloaded subtitles', '', ...(downloads.length ? downloads.map(entry => downloadLogLine(entry, root).trimEnd()) : ['No new subtitles downloaded.']));
    if (this.downloadLogWarnings.length) lines.push('', '## Download log warnings', '', ...this.downloadLogWarnings.map(message => `- ${message.replace(/[\r\n]+/g, ' ')}`));
    await this.app.vault.create(normalizePath(`${root}/JW Subtitle Scan ${timestamp.replace(/[:.]/g, '-')}.md`), lines.join('\n') + '\n');
  }

  private async logDownload(entry: DownloadEntry, root: string) {
    const logPath = normalizePath(`${root}/JW Subtitle Download Log.md`);
    const existing = this.app.vault.getAbstractFileByPath(logPath);
    const line = downloadLogLine(entry, root);
    if (existing instanceof TFile) await this.app.vault.append(existing, line);
    else if (existing) throw new Error(`The download log path is occupied by a folder: ${logPath}`);
    else await this.app.vault.create(logPath, '# JW Subtitle Download Log\n\nSuccessfully saved subtitle notes, in download order. Times are UTC.\nEntries are added immediately after each successful save; skipped videos are not logged.\n\n' + line);
  }

  async reorganizeExistingNotes() {
    this.migration ||= new ReorganizationManager(this.app);
    const request = this.createRequest(this.settings);
    await this.migration.preview(this.settings, async url => (await request(url)).json, () => this.cancelling, message => this.updateStatus(message));
  }

  async applyReorganization() {
    if (!this.migration) throw new Error('Generate and review a reorganization preview first.');
    await this.migration.apply(this.settings, () => this.cancelling, message => this.updateStatus(message));
  }

  private async ensureFolder(path: string) {
    let current = '';
    for (const part of normalizePath(path).split('/').filter(Boolean)) {
      current = current ? current + '/' + part : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (existing instanceof TFile) throw new Error('A file occupies the folder path: ' + current);
      if (!existing) await this.app.vault.createFolder(current);
    }
  }

  async sync() {
    const settings = { ...this.settings, language: this.settings.language.trim().toUpperCase() };
    const source = this.app.vault.getAbstractFileByPath('JW Subtitle Sources.md');
    if (!(source instanceof TFile)) { new Notice('Create JW Subtitle Sources.md with JW.ORG video URLs'); return; }
    const links = sourceLinks((await this.app.vault.read(source)).split(/^## Sync log$/m, 1)[0]);
    const wanted = new Set(links.map(link => extractId(link.url)?.toLowerCase()).filter((id): id is string => !!id));
    if (!wanted.size) { new Notice('No JW video IDs found in the source note.'); return; }
    const request = this.createRequest(settings);
    const notice = new Notice('Reading JW.ORG categories for the selected videos…', 0);
    try {
      const index = await discoverCatalog({ language: settings.language, json: async url => (await request(url)).json, cancelled: () => this.cancelling,
        progress: categories => { notice.setMessage('Reading categories: ' + categories); this.updateStatus('Reading categories: ' + categories); } });
      if (this.cancelling) return;
      index.videos = new Map([...index.videos].filter(([id]) => wanted.has(id)));
      for (const id of wanted) if (!index.videos.has(id)) index.failures.push({ target: id, message: 'Video is not listed in the current public catalog for this language; left unchanged.' });
      const downloads: DownloadEntry[] = [];
      const summary = await scanCatalog({
        language: settings.language, index, includeAudioDescriptions: settings.includeAudioDescriptions,
        existingIds: await this.existingIds(settings), cancelled: () => this.cancelling,
        json: async url => (await request(url)).json, text: async url => (await request(url)).text,
        save: async (id, item, vtt, categoryKey, classification) => {
          const rawTitle = decodeHtml(item.title || id).trim();
          const category = categoryFor('', categoryKey);
          const { title, speaker } = parseTitleAndSpeaker(rawTitle, category, id);
          downloads.push(await this.write({ id, title, speaker, year: parseYear(id, item.firstPublished, rawTitle), category, pageUrl: directVideoUrl(id, settings.language), vtt, classification }, { settings, createOnly: true }));
        },
        progress: result => { notice.setMessage('Downloaded: ' + result.downloaded + '; already saved: ' + result.existing); },
      });
      await this.saveScanReport(summary, settings, downloads);
      await this.log(source, 'Sync finished: ' + summary.downloaded + ' downloaded, ' + summary.existing + ' already saved, ' + summary.excludedAudioDescriptions + ' audio descriptions excluded, ' + summary.failures.length + ' errors');
      new Notice('JW sync: ' + summary.downloaded + ' downloaded, ' + summary.existing + ' already saved. See the scan report for details.', 12000);
      this.updateStatus(this.cancelling ? 'Cancelled' : summary.failures.length ? 'Finished with errors' : 'Done');
    } finally { notice.hide(); }
  }

  async write(item: MediaDetails, options: { settings?: Settings; createOnly?: boolean } = {}) {
    const settings = options.settings || this.settings;
    const root = normalizePath(settings.rootFolder);
    const categoryDir = normalizePath(`${root}/${item.classification ? categoryFolder(item.classification) : folderFor(item.category)}`);
    const yearDir = normalizePath(`${categoryDir}/${item.year}`);
    await this.app.vault.createFolder(root).catch(() => undefined);
    await this.app.vault.createFolder(categoryDir).catch(() => undefined);
    await this.app.vault.createFolder(yearDir).catch(() => undefined);
    let filename: string;
    if (item.category === 'broadcasting') {
      const m = item.title.match(/^(\w+\s+\d{4})\s*[:：]?\s*(.*)$/);
      const monthYear = m ? m[1].trim() : item.title;
      const rest = m ? m[2].trim() : '';
      filename = `${safe(monthYear)} - JW Broadcasting${rest ? ` - ${safe(rest)}` : ''} - ${shortId(item.id)}.md`;
    } else {
      filename = `${item.speaker ? `${safe(item.speaker)} - ` : ''}${safe(item.title)} - ${shortId(item.id)}.md`;
    }
    if (options.createOnly) filename = `${filename.slice(0, -3)} - ${safe(settings.language)}.md`;
    const path = normalizePath(`${yearDir}/${filename}`);
    const transcript = vttToParagraphs(item.vtt);
    const sections = settings.outputMode === 'vtt' ? `## Subtitles\n\n${item.vtt.trim()}` : settings.outputMode === 'plain' ? `## Transcript\n\n${transcript}` : `## Subtitles\n\n${item.vtt.trim()}\n\n## Transcript\n\n${transcript}`;
    const content = ['---', `jwVideoId: ${item.id}`, `jwLanguage: ${JSON.stringify(settings.language.trim().toUpperCase())}`, `title: ${JSON.stringify(item.title)}`, item.speaker ? `speaker: ${JSON.stringify(item.speaker)}` : undefined, ...(item.classification ? Object.entries(categoryProperties(item.classification)).map(([key, value]) => `${key}: ${JSON.stringify(value)}`) : []), `type: ${item.classification?.primaryKey || item.category}`, `year: ${item.year}`, `source: ${item.pageUrl}`, `outputMode: ${settings.outputMode}`, '---', '', `# ${item.title}`, item.speaker ? `\n**Speaker:** ${item.speaker}` : '', '', `Source: [JW.ORG](${item.pageUrl})`, '', sections, ''].filter((line): line is string => line !== undefined).join('\n');
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (options.createOnly && existing) throw new Error(`Destination already exists; preserved ${path}`);
    if (existing instanceof TFile) await this.app.vault.modify(existing, content); else await this.app.vault.create(path, content);
    const entry: DownloadEntry = { id: item.id, title: item.title, path, language: settings.language.trim().toUpperCase(), timestamp: new Date().toISOString() };
    try { await this.logDownload(entry, root); }
    catch (error) {
      const message = `${item.id}: transcript saved at ${path}, but logging failed: ${error instanceof Error ? error.message : String(error)}`;
      this.downloadLogWarnings.push(message);
      console.error(message);
    }
    return entry;
  }
}

class SettingsTab extends PluginSettingTab {
  constructor(app: App, public plugin: JwSubtitlesPlugin) { super(app, plugin); }
  private async save() { await this.plugin.saveData(this.plugin.settings); }
  display() {
    this.containerEl.empty();
    new Setting(this.containerEl).setName('Find duplicate subtitles').setDesc('Compare transcripts only inside the subtitle root folder, ignoring paragraph spacing. Review and select copies before removal.').addButton(button => button.setButtonText('Find duplicates').onClick(() => { void this.plugin.startDuplicateSearch(); }));
    new Setting(this.containerEl).setName('Duplicate similarity threshold').setDesc('Minimum text similarity for near matches with similar titles (default 98%). Lower values suggest more candidates.').addSlider(slider => slider.setLimits(90, 100, 1).setValue(this.plugin.settings.duplicateThreshold).setDynamicTooltip().onChange(async value => { this.plugin.settings.duplicateThreshold = value; await this.save(); }));
    new Setting(this.containerEl).setName('Find missing subtitles').setDesc('Scan all JW.ORG video categories in the selected language and download transcripts not already in your vault. The first scan may take a long time.').addButton(button => button.setButtonText('Scan JW.ORG').onClick(() => { void this.plugin.startMissingScan(); }));
    new Setting(this.containerEl).setName('Download audio descriptions').setDesc('Download audio-described versions into their own Audio Descriptions hierarchy. Turning this off leaves existing notes untouched.').addToggle(toggle => toggle.setValue(this.plugin.settings.includeAudioDescriptions).onChange(async value => { this.plugin.settings.includeAudioDescriptions = value; await this.save(); }));
    new Setting(this.containerEl).setName('Root folder').setDesc('Where to store downloaded transcripts').addText(text => text.setValue(this.plugin.settings.rootFolder).onChange(async value => { this.plugin.settings.rootFolder = value || DEFAULT_SETTINGS.rootFolder; await this.save(); }));
    new Setting(this.containerEl).setName('Language code').setDesc('Subtitle language (E for English)').addText(text => text.setValue(this.plugin.settings.language).onChange(async value => { this.plugin.settings.language = value.toUpperCase(); await this.save(); }));
    if (Platform.isMobile) new Setting(this.containerEl).setName('Mobile optimized').setDesc('Slower sync to save battery and data').addToggle(toggle => toggle.setValue(this.plugin.settings.mobileOptimized).onChange(async value => { this.plugin.settings.mobileOptimized = value; this.plugin.settings.requestDelayMs = value ? 1500 : 750; await this.save(); }));
    new Setting(this.containerEl).setName('Output format').addDropdown(dropdown => dropdown.addOption('vtt', 'Raw VTT').addOption('plain', 'Formatted transcript').addOption('both', 'Raw VTT and formatted transcript').setValue(this.plugin.settings.outputMode).onChange(async value => { this.plugin.settings.outputMode = value as OutputMode; await this.save(); }));
  }
}

function downloadLogLine(entry: DownloadEntry, root: string): string {
  const relativePath = entry.path.slice(root.length + 1).split('/').map(encodeURIComponent).join('/');
  const title = entry.title.replace(/[\r\n]+/g, ' ').replace(/([\\\[\]])/g, '\\$1');
  return `- ${entry.timestamp} — [${title}](<${relativePath}>) — ${entry.language} — \`${entry.id}\`\n`;
}

function sourceLinks(text: string): SourceLink[] {
  const links: SourceLink[] = [];
  for (const line of text.split(/\r?\n/)) {
    const markdown = line.match(/\[([^\]]+)\]\((https?:\/\/www\.jw\.org\/[^)]+)\)/i);
    if (markdown) links.push({ title: decodeHtml(markdown[1]).replace(/\s+/g, ' ').trim(), url: markdown[2] });
    else { const raw = line.match(/https?:\/\/www\.jw\.org\/[^\s)]+/i); if (raw) links.push({ url: raw[0] }); }
  }
  return links;
}
function extractIds(value: string): string[] { const ids = new Set<string>(); for (const match of value.matchAll(/(?:pub-[a-z0-9_-]+|docid-\d+)_\d+_VIDEO/gi)) ids.add(match[0]); return [...ids]; }
function extractId(value: string): string | null { return extractIds(value)[0] || null; }
function directVideoUrl(id: string, language = 'E'): string { return `https://www.jw.org/finder?wtlocale=${encodeURIComponent(language)}&lank=${encodeURIComponent(id)}`; }
function categoryFor(url: string, categoryKey?: string, id?: string): Category {
  if (/StudioMonthlyPrograms/i.test(url) || /StudioMonthlyPrograms/i.test(categoryKey || '')) return 'broadcasting';
  if (/StudioTalks/i.test(url) || /StudioTalks/i.test(categoryKey || '')) return 'talks';
  if (/StudioNewsReports/i.test(url) || /StudioNewsReports/i.test(categoryKey || '')) return 'news-reports';
  if (/VODPgmEvtMorningWorship/i.test(url) || /VODPgmEvtMorningWorship/i.test(categoryKey || '')) return 'morning-worship';
  // Only complete monthly JW Broadcasting programmes are Broadcasting; individual segments go to Other.
  if (/^pub-jwb-\d+_1_VIDEO$/i.test(id || '')) return 'broadcasting';
  if (/^pub-ivwc_/i.test(id || '')) return 'talks';
  if (/^pub-jwbvod/i.test(id || '') || /^docid-\d+_/i.test(id || '')) return 'news-reports';
  return 'other';
}
function folderFor(category: Category): string { return category === 'broadcasting' ? 'Broadcasting' : category === 'talks' ? 'Talks' : category === 'news-reports' ? 'News Reports' : category === 'morning-worship' ? 'Morning Worship' : 'Other'; }
function parseYear(id: string, firstPublished?: string, title?: string): number {
  if (firstPublished) { const year = new Date(firstPublished).getFullYear(); if (!Number.isNaN(year) && year > 1990) return year; }
  const match = title?.match(/\b(20\d{2}|19\d{2})\b/); if (match) return Number(match[1]);
  const legacy = id.match(/^pub-jwb_(\d{4})/i); if (legacy) return Number(legacy[1]);
  return new Date().getFullYear();
}
function parseTitleAndSpeaker(rawTitle: string, category: Category, id: string): { title: string; speaker?: string } {
  const clean = rawTitle.replace(/\s+-\s+Library(?:\s+-\s+JW\.ORG)?$/i, '').replace(/\s+-\s+JW\.ORG(?:\s+Videos)?(?:\s+English)?$/i, '').replace(/\s+/g, ' ').trim();
  if (category === 'broadcasting') {
    const match = clean.match(/JW Broadcasting\s*[^\w\s]*\s*(\w+\s+\d{4})\s*[:：]?\s*(.*)/i);
    if (match) {
      const monthYear = match[1].trim();
      const rest = match[2].trim();
      return { title: rest ? `${monthYear}: ${rest}` : monthYear };
    }
    const fallback = clean.match(/(\w+\s+\d{4})/);
    if (fallback) return { title: fallback[1].trim() };
    return { title: clean || id };
  }
  const match = clean.match(/^([A-Z][A-Za-z\s'.\-]+?):\s*(.+)$/);
  return match ? { speaker: match[1].trim(), title: match[2].trim() } : { title: clean || id };
}function shortId(id: string): string { return id.replace(/^(?:pub|docid)-/, '').replace(/_VIDEO$/i, ''); }

interface Cue { start: number; end: number; text: string; speaker: boolean; }
function vttToParagraphs(vtt: string): string {
  const cues = parseVtt(vtt); const paragraphs: string[] = []; let current = ''; let sentenceCount = 0; let previous: Cue | null = null;
  const flush = () => { const value = current.replace(/\s+/g, ' ').trim(); if (value) paragraphs.push(value); current = ''; sentenceCount = 0; };
  for (const cue of cues) { const pause = previous ? cue.start - previous.end : 0; const transition = cue.speaker || pause >= 2.5; current = current ? `${current} ${cue.text}` : cue.text; if (/[.!?][â€"']?$/.test(cue.text)) sentenceCount++; if (/[.!?][â€"']?$/.test(cue.text) && (transition || sentenceCount >= 4 || current.length >= 700)) flush(); previous = cue; }
  flush(); return paragraphs.join('\n\n');
}
function parseVtt(vtt: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of vtt.replace(/^WEBVTT[^\n]*\n?/i, '').split(/\r?\n\r?\n/)) { const lines = block.split(/\r?\n/).map(line => line.trim()).filter(Boolean); const index = lines.findIndex(line => line.includes('-->')); if (index < 0) continue; const [from, to] = lines[index].split('-->'); const text = decodeHtml(lines.slice(index + 1).join(' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()); if (text) cues.push({ start: toSeconds(from), end: toSeconds(to.split(/\s+/)[0]), text, speaker: /^(?:[-â€“â€”]\s+|>>\s*)/.test(text) }); }
  return cues;
}
function toSeconds(value: string): number { const parts = value.trim().replace(',', '.').split(':'); const seconds = Number(parts.pop() || 0); const minutes = Number(parts.pop() || 0); const hours = Number(parts.pop() || 0); return hours * 3600 + minutes * 60 + seconds; }
function decodeHtml(value: string): string { const element = document.createElement('textarea'); element.innerHTML = value; return element.value; }
function safe(value: string): string { return value.replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 180); }
function sleep(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }
