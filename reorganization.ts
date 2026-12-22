import { CatalogIndex, categoryFolder, categoryProperties, classifyVideo } from './taxonomy';
import { videoId } from './catalog';

export interface ManagedNote { path: string; metadata: Record<string, unknown>; }
export interface ReorganizationEntry {
  from: string; to: string; id: string; language: string;
  action: 'move' | 'update' | 'unchanged' | 'blocked' | 'unlisted';
  reason?: string; properties: Record<string, unknown>;
}

export function planReorganization(notes: ManagedNote[], index: CatalogIndex, root: string, language: string, occupiedPaths: string[]): ReorganizationEntry[] {
  const occupied = new Set(occupiedPaths.map(path => path.toLowerCase()));
  const entries: ReorganizationEntry[] = [];
  for (const note of notes) {
    if (!note.path.startsWith(root + '/')) continue;
    const id = videoId(note.metadata.jwVideoId);
    const noteLanguage = typeof note.metadata.jwLanguage === 'string' ? note.metadata.jwLanguage.trim().toUpperCase() : language;
    if (!id || noteLanguage !== language) continue;
    const video = index.videos.get(id.toLowerCase());
    const base = { from: note.path, to: note.path, id, language: noteLanguage, properties: {} };
    if (!video) { entries.push({ ...base, action: 'unlisted', reason: 'Video not found in the current catalog; left unchanged.' }); continue; }
    const classification = classifyVideo(index, video);
    if (!classification.primaryKey || classification.path[0] === 'Uncategorized') {
      entries.push({ ...base, action: 'blocked', reason: 'Category ancestry could not be resolved.' }); continue;
    }
    const existingYear = Number(note.metadata.year);
    const publishedYear = video.item.firstPublished ? new Date(video.item.firstPublished).getUTCFullYear() : NaN;
    const year = Number.isInteger(existingYear) && existingYear >= 1900 && existingYear <= 2200 ? existingYear :
      Number.isInteger(publishedYear) && publishedYear >= 1900 && publishedYear <= 2200 ? publishedYear : 'Unknown year';
    const properties = { ...categoryProperties(classification), type: classification.primaryKey, year, jwLanguage: noteLanguage };
    const to = `${root}/${categoryFolder(classification)}/${year}/${note.path.split('/').pop()}`;
    const changed = Object.entries(properties).some(([key, value]) => JSON.stringify(note.metadata[key]) !== JSON.stringify(value));
    entries.push({ ...base, to, properties, action: to !== note.path ? 'move' : changed ? 'update' : 'unchanged' });
  }
  const identities = new Map<string, number>(), destinations = new Map<string, number>();
  for (const entry of entries) {
    const identity = `${entry.language}:${entry.id.toLowerCase()}`;
    identities.set(identity, (identities.get(identity) || 0) + 1);
    if (entry.action === 'move' || entry.action === 'update') destinations.set(entry.to.toLowerCase(), (destinations.get(entry.to.toLowerCase()) || 0) + 1);
  }
  for (const entry of entries) {
    if (entry.action === 'unlisted' || entry.action === 'blocked') continue;
    const duplicate = identities.get(`${entry.language}:${entry.id.toLowerCase()}`)! > 1;
    const collision = entry.from.toLowerCase() !== entry.to.toLowerCase() && occupied.has(entry.to.toLowerCase());
    if (duplicate || collision || (destinations.get(entry.to.toLowerCase()) || 0) > 1) {
      entry.action = 'blocked'; entry.reason = duplicate ? 'More than one note has this video ID and language; preserve both for review.' : 'Destination already exists or is shared by another note.';
    }
  }
  return entries;
}

export function reorganizationPreview(entries: ReorganizationEntry[], language: string): string {
  const counts = (action: ReorganizationEntry['action']) => entries.filter(entry => entry.action === action).length;
  return ['# JW subtitle reorganization preview', '', `Language: ${language}`, '',
    `- Move: ${counts('move')}`, `- Update category properties only: ${counts('update')}`, `- Already correct: ${counts('unchanged')}`, `- Conflicts: ${counts('blocked')}`, `- Not in catalog: ${counts('unlisted')}`, '',
    'No transcripts have been changed. Review the paths below, then run **Apply previewed JW subtitle reorganization** in the same Obsidian session. Restarting Obsidian or changing the destination/language requires a new preview.', '',
    'Filenames, transcript text, and personal properties are preserved. Apply uses Obsidian’s file manager to update links according to your link settings. Original notes are backed up as .bak files before changes. Audio-description notes already saved are organized even when their download toggle is off.', '',
    ...entries.filter(entry => entry.action !== 'unchanged').map(entry => `- **${entry.action.toUpperCase()}** ${JSON.stringify(entry.from)}${entry.to !== entry.from ? ` → ${JSON.stringify(entry.to)}` : ''}${entry.reason ? ` — ${entry.reason}` : ''}`), ''].join('\n');
}
