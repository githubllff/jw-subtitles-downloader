/** Local text comparison only: no network calls and no deletion decisions here. */
export interface DuplicateNote {
  path: string; title: string; id: string; language: string; audioDescription: boolean;
  original: string; text: string; wordCount: number; extras: string; custom: Record<string, unknown>;
}
export interface DuplicateMatch { left: string; right: string; score: number; exact: boolean; }
export interface DuplicateGroup { notes: DuplicateNote[]; matches: DuplicateMatch[]; }
export interface DuplicateSearch { groups: DuplicateGroup[]; comparisons: number; cancelled: boolean; }

function decodeEntities(text: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (whole, key: string) => {
    if (key[0] !== '#') return named[key.toLowerCase()] || whole;
    const number = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return Number.isInteger(number) && number >= 0 && number <= 0x10ffff ? String.fromCodePoint(number) : whole;
  });
}

export function normalizeDuplicateText(text: string): string {
  return (decodeEntities(text).normalize('NFKC').toLowerCase()
    .replace(/[\u200b-\u200d\ufeff]/g, '').replace(/[’‘']/g, '')
    .match(/[\p{L}\p{M}\p{N}]+/gu) || []).join(' ');
}

function vttText(vtt: string): string {
  return vtt.split(/\r?\n[ \t]*\r?\n/).flatMap(block => {
    const lines = block.split(/\r?\n/);
    if (/^(NOTE|STYLE|REGION)\b/.test(lines[0]?.trim())) return [];
    const time = lines.findIndex(line => /^\s*(?:\d+:)?\d{2}:\d{2}[.,]\d{3}\s+-->/.test(line));
    return time < 0 ? [] : [lines.slice(time + 1).join(' ').replace(/<[^>]+>/g, '')];
  }).join(' ');
}

const GENERATED_PROPERTIES = new Set(['jwVideoId', 'jwLanguage', 'title', 'speaker', 'type', 'year', 'source', 'outputMode', 'jwCategory', 'jwCategoryPath', 'jwCategories', 'jwCategoryKeys', 'jwAudioDescription']);

export function prepareDuplicateNote(path: string, original: string, metadata: Record<string, unknown>, defaultLanguage: string): DuplicateNote | null {
  const body = original.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  const sections = [...body.matchAll(/^## (Transcript|Subtitles)[ \t]*\r?\n([\s\S]*?)(?=^#{1,2}[ \t]|$(?![\s\S]))/gm)];
  const transcript = sections.find(section => section[1] === 'Transcript' && section[2].trim())?.[2];
  const raw = sections.find(section => section[1] === 'Subtitles')?.[2];
  const text = normalizeDuplicateText(transcript || (raw ? vttText(raw) : ''));
  if (!text) return null;
  let extras = body;
  for (const section of [...sections].reverse()) extras = extras.slice(0, section.index!) + extras.slice(section.index! + section[0].length);
  extras = extras.replace(/^# [^\r\n]*$/gm, '').replace(/^Source: \[JW\.ORG\]\([^\r\n]*\)[ \t]*$/gm, '').replace(/^\*\*Speaker:\*\*[^\r\n]*$/gm, '').trim();
  const title = typeof metadata.title === 'string' ? metadata.title : path.split('/').pop()!.replace(/\.md$/i, '');
  return {
    path, title, original, text, wordCount: text.split(' ').length, extras,
    id: typeof metadata.jwVideoId === 'string' ? metadata.jwVideoId : '',
    language: typeof metadata.jwLanguage === 'string' ? metadata.jwLanguage.trim().toUpperCase() : defaultLanguage.trim().toUpperCase(),
    audioDescription: metadata.jwAudioDescription === true || /(?:^|\/)Audio Descriptions(?:\/|$)/i.test(path) || /with audio descriptions/i.test(title),
    custom: Object.fromEntries(Object.entries(metadata).filter(([key]) => !GENERATED_PROPERTIES.has(key))),
  };
}

function stable(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => JSON.stringify(key) + ':' + stable(item)).join(',') + '}';
  return JSON.stringify(value) ?? String(value);
}

export function hasUniqueAnnotations(remove: DuplicateNote, keep: DuplicateNote): boolean {
  const removeExtras = normalizeDuplicateText(remove.extras);
  const keepExtras = normalizeDuplicateText(keep.extras);
  // Directional: only flag when removing this copy would discard content the keeper lacks.
  if (removeExtras && removeExtras !== keepExtras && !keepExtras.includes(removeExtras)) return true;
  return Object.entries(remove.custom).some(([key, value]) => stable(value) !== stable(keep.custom[key]));
}

function titleTokens(note: DuplicateNote): Set<string> { return new Set(normalizeDuplicateText(note.title).split(' ').filter(Boolean)); }
function titleSimilarity(left: Set<string>, right: Set<string>): number {
  let overlap = 0; for (const word of left) if (right.has(word)) overlap++;
  return left.size + right.size ? 2 * overlap / (left.size + right.size) : 0;
}
function shingles(text: string): Map<string, number> {
  const words = text.split(' '), result = new Map<string, number>();
  for (let i = 0; i + 2 < words.length; i++) {
    const key = words.slice(i, i + 3).join(' ');
    result.set(key, (result.get(key) || 0) + 1);
  }
  return result;
}
function contentSimilarity(left: Map<string, number>, right: Map<string, number>, countLeft: number, countRight: number): number {
  let overlap = 0;
  for (const [key, count] of left) overlap += Math.min(count, right.get(key) || 0);
  return 2 * overlap / (countLeft + countRight - 4);
}

export async function findDuplicateGroups(notes: DuplicateNote[], threshold = 98, cancelled = () => false, progress = (_comparisons: number) => {}): Promise<DuplicateSearch> {
  const cutoff = Math.max(90, Math.min(100, Number.isFinite(threshold) ? threshold : 98)) / 100;
  const matches: DuplicateMatch[] = [];
  const titles = notes.map(titleTokens);
  const byText = new Map<string, number[]>(), byId = new Map<string, number[]>(), byWord = new Map<string, number[]>();
  const grams = new Map<number, Map<string, number>>();
  const stopWords = new Set(['the', 'a', 'an', 'and', 'of', 'to', 'in', 'for', 'with', 'jw', 'broadcasting']);
  const parent = notes.map((_, index) => index);
  const root = (index: number): number => { while (parent[index] !== index) { parent[index] = parent[parent[index]]; index = parent[index]; } return index; };
  let comparisons = 0;
  for (let i = 0; i < notes.length && !cancelled(); i++) {
    const note = notes[i], domain = note.language + ':' + note.audioDescription + ':';
    const candidates = new Set(byText.get(domain + note.text) || []);
    if (note.id) for (const other of byId.get(domain + note.id.toLowerCase()) || []) candidates.add(other);
    for (const word of titles[i]) if (!stopWords.has(word)) for (const other of byWord.get(domain + word) || []) candidates.add(other);
    for (const j of candidates) {
      if (cancelled()) break;
      comparisons++;
      const other = notes[j], titleScore = titleSimilarity(titles[i], titles[j]);
      let score = 0;
      const exact = note.text === other.text;
      if (exact && (note.wordCount >= 40 || titleScore >= 0.8)) score = 1;
      else if (note.wordCount >= 40 && other.wordCount >= 40 && Math.min(note.wordCount, other.wordCount) / Math.max(note.wordCount, other.wordCount) >= cutoff &&
        (titleScore >= 0.55 || (!!note.id && note.id.toLowerCase() === other.id.toLowerCase()))) {
        if (!grams.has(i)) grams.set(i, shingles(note.text));
        if (!grams.has(j)) grams.set(j, shingles(other.text));
        score = contentSimilarity(grams.get(i)!, grams.get(j)!, note.wordCount, other.wordCount);
      }
      if (score >= cutoff) {
        matches.push({ left: other.path, right: note.path, score, exact });
        parent[root(i)] = root(j);
      }
      if (comparisons % 200 === 0) { progress(comparisons); await new Promise(resolve => setTimeout(resolve, 0)); }
    }
    const add = (map: Map<string, number[]>, key: string) => { const values = map.get(key) || []; values.push(i); map.set(key, values); };
    add(byText, domain + note.text);
    if (note.id) add(byId, domain + note.id.toLowerCase());
    for (const word of titles[i]) if (!stopWords.has(word)) add(byWord, domain + word);
    if (i % 50 === 0) { progress(comparisons); await new Promise(resolve => setTimeout(resolve, 0)); }
  }
  if (cancelled()) return { groups: [], comparisons, cancelled: true };
  const groups = new Map<number, DuplicateNote[]>();
  for (let i = 0; i < notes.length; i++) { const key = root(i); const group = groups.get(key) || []; group.push(notes[i]); groups.set(key, group); }
  return { groups: [...groups.values()].filter(group => group.length > 1).map(group => {
    // Prefer the copy with annotations, then richer text, then a stable filename.
    group.sort((a, b) => (b.extras.length + Object.keys(b.custom).length * 100) - (a.extras.length + Object.keys(a.custom).length * 100) || b.wordCount - a.wordCount || a.path.localeCompare(b.path));
    const paths = new Set(group.map(note => note.path));
    return { notes: group, matches: matches.filter(match => paths.has(match.left) && paths.has(match.right)) };
  }), comparisons, cancelled: false };
}

export function directMatch(group: DuplicateGroup, left: string, right: string): DuplicateMatch | undefined {
  return group.matches.find(match => (match.left === left && match.right === right) || (match.left === right && match.right === left));
}

export interface DuplicateSelection { keep: string; remove: string; annotationsReviewed: boolean; }

export function defaultKeeper(group: DuplicateGroup): string {
  return group.notes[0].path;
}

export function safeRemovals(group: DuplicateGroup, keeperPath: string): string[] {
  const keeper = group.notes.find(note => note.path === keeperPath);
  if (!keeper) return [];
  return group.notes
    .filter(note => note.path !== keeperPath && directMatch(group, keeperPath, note.path) && !hasUniqueAnnotations(note, keeper))
    .map(note => note.path);
}

export function riskyRemovals(group: DuplicateGroup, keeperPath: string): string[] {
  const keeper = group.notes.find(note => note.path === keeperPath);
  if (!keeper) return [];
  return group.notes
    .filter(note => note.path !== keeperPath && directMatch(group, keeperPath, note.path) && hasUniqueAnnotations(note, keeper))
    .map(note => note.path);
}

export function customDifferences(remove: DuplicateNote, keep: DuplicateNote): Record<string, { remove: unknown; keep: unknown }> {
  const result: Record<string, { remove: unknown; keep: unknown }> = {};
  for (const [key, value] of Object.entries(remove.custom)) {
    if (stable(value) !== stable(keep.custom[key])) result[key] = { remove: value, keep: keep.custom[key] };
  }
  return result;
}

export function autoSelections(groups: DuplicateGroup[]): DuplicateSelection[] {
  return groups.flatMap(group => {
    const keeper = defaultKeeper(group);
    return safeRemovals(group, keeper).map(remove => ({ keep: keeper, remove, annotationsReviewed: false }));
  });
}

export function duplicatePreview(groups: DuplicateGroup[], scanned: number): string {
  return ['# JW subtitle duplicate preview', '', `Subtitle notes compared: ${scanned}`, `Possible duplicate groups: ${groups.length}`, '',
    'Nothing has been removed. Open “Review JW subtitle duplicates” in the same session to choose a keeper and select individual copies to trash. No copies are preselected for removal.', '',
    'Comparison ignores paragraph spacing, case, punctuation, and VTT timestamps. Near matches require very similar text plus a similar title or the same video ID. Language and audio-description versions are kept separate. Similarity is a review aid, not proof that notes are interchangeable.', '',
    'Extra notes and custom properties are not merged. Review them before removing a copy. Original notes are backed up before being moved to the vault trash. Links to removed copies are not redirected.', '',
    ...groups.flatMap((group, index) => [`## Group ${index + 1}`, '', ...group.notes.map(note => `- ${JSON.stringify(note.path)} — ${note.wordCount} words${note.extras || Object.keys(note.custom).length ? ' — contains extra notes/properties' : ''}`), '', ...group.matches.map(match => `  - ${match.exact ? 'Identical normalized transcript' : (match.score * 100).toFixed(1) + '% text similarity'}: ${JSON.stringify(match.left)} ↔ ${JSON.stringify(match.right)}`), '']),
  ].join('\n');
}
