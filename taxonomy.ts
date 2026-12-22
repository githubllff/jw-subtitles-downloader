import type { CatalogMedia } from './catalog';

export interface CategoryNode { key: string; name: string; parent?: string; parents: Set<string>; }
export interface IndexedVideo { id: string; item: CatalogMedia; categoryKeys: Set<string>; }
export interface Classification { primaryKey: string; path: string[]; categoryKeys: string[]; categoryPaths: string[]; audioDescription: boolean; }
export interface CatalogIndex {
  nodes: Map<string, CategoryNode>;
  videos: Map<string, IndexedVideo>;
  failures: Array<{ target: string; message: string }>;
  categories: number;
  cancelled: boolean;
}
interface CategoryResponse {
  category: { key: string; name?: string; parentCategory?: { key: string; name?: string } | null; subcategories?: Array<{ key: string; name?: string }>; media?: CatalogMedia[] };
  pagination?: { totalCount: number; offset: number; limit: number };
}
export const CATALOG_API = 'https://b.jw-cdn.org/apis/mediator/v1';

/** Read the entire catalog before writing notes, so later cross-listings are included. */
export async function discoverCatalog(options: {
  language: string; json(url: string): Promise<unknown>; cancelled(): boolean;
  progress?(categories: number, videos: number): void;
}): Promise<CatalogIndex> {
  const index: CatalogIndex = { nodes: new Map(), videos: new Map(), failures: [], categories: 0, cancelled: false };
  const queue = ['VideoOnDemand'], queued = new Set(queue);
  const addNode = (key: string, name?: string, parent?: string) => {
    if (!key) return;
    let node = index.nodes.get(key);
    if (!node) { node = { key, name: name || key, parents: new Set() }; index.nodes.set(key, node); }
    if (name) node.name = name;
    if (parent) node.parents.add(parent);
    if (!queued.has(key)) { queued.add(key); queue.push(key); }
  };
  const fail = (target: string, error: unknown) => index.failures.push({ target, message: error instanceof Error ? error.message : String(error) });
  for (let cursor = 0; cursor < queue.length && !options.cancelled(); cursor++) {
    const key = queue[cursor];
    index.categories++;
    let offset = 0;
    do {
      if (options.cancelled()) break;
      try {
        const page = await options.json(`${CATALOG_API}/categories/${encodeURIComponent(options.language)}/${encodeURIComponent(key)}?detailed=1&limit=500&offset=${offset}`) as CategoryResponse;
        const category = page?.category;
        if (!category || category.key !== key || (category.media != null && !Array.isArray(category.media)) || (category.subcategories != null && !Array.isArray(category.subcategories))) throw new Error('Unexpected catalog response');
        addNode(key, category.name);
        const node = index.nodes.get(key)!;
        if (category.parentCategory?.key) {
          node.parent = category.parentCategory.key;
          addNode(category.parentCategory.key, category.parentCategory.name);
        }
        for (const child of category.subcategories || []) {
          if (typeof child?.key !== 'string') throw new Error('Invalid child category');
          addNode(child.key, child.name, key);
        }
        for (const item of category.media || []) {
          if (!item || (item.type && item.type !== 'video')) continue;
          const id = item.languageAgnosticNaturalKey;
          if (typeof id !== 'string' || !/^[a-z0-9_-]+_VIDEO$/i.test(id)) { fail(key, 'Video entry has no valid language-independent ID'); continue; }
          // Keep only the metadata needed for subtitle downloads, not images or video URLs.
          const compact: CatalogMedia = { type: item.type, languageAgnosticNaturalKey: id, title: item.title, primaryCategory: item.primaryCategory, firstPublished: item.firstPublished,
            files: item.files?.map(file => ({ subtitles: file.subtitles, textTracks: file.textTracks, tracks: file.tracks })) };
          let video = index.videos.get(id.toLowerCase());
          if (!video) { video = { id, item: compact, categoryKeys: new Set() }; index.videos.set(id.toLowerCase(), video); }
          else { video.item = { ...video.item, ...compact, files: compact.files || video.item.files, primaryCategory: compact.primaryCategory || video.item.primaryCategory }; }
          video.categoryKeys.add(key);
          if (item.primaryCategory) addNode(item.primaryCategory);
        }
        options.progress?.(index.categories, index.videos.size);
        if (!page.pagination) break;
        const { totalCount, limit, offset: actualOffset } = page.pagination;
        if (![totalCount, limit, actualOffset].every(Number.isSafeInteger) || limit <= 0 || totalCount < 0 || actualOffset !== offset) throw new Error('Invalid catalog pagination; category is incomplete');
        if (offset + limit >= totalCount) break;
        if (!category.media?.length) throw new Error('Empty catalog page before end of category');
        offset += limit;
      } catch (error) { if (!options.cancelled()) fail(`${key} (offset ${offset})`, error); break; }
    } while (true);
  }
  index.cancelled = options.cancelled();
  return index;
}

function categoryChain(index: CatalogIndex, key: string, visited = new Set<string>()): CategoryNode[] | null {
  if (key === 'VideoOnDemand') return [];
  if (visited.has(key)) return null;
  const node = index.nodes.get(key);
  if (!node) return null;
  const nextVisited = new Set(visited).add(key);
  const parents = [...new Set([node.parent, ...[...node.parents].sort()].filter((key): key is string => !!key))];
  for (const parent of parents) {
    const chain = categoryChain(index, parent, nextVisited);
    if (chain) return [...chain, node];
  }
  return null;
}

export function classifyVideo(index: CatalogIndex, video: IndexedVideo): Classification {
  const keys = [...new Set([video.item.primaryCategory, ...video.categoryKeys].filter((key): key is string => !!key && key !== 'VideoOnDemand'))].sort();
  const paths = keys.map(key => ({ key, chain: categoryChain(index, key) })).filter((entry): entry is { key: string; chain: CategoryNode[] } => !!entry.chain?.length);
  const audioPaths = paths.filter(entry => entry.chain.some(node => node.key === 'VODAudioDescriptions'));
  const candidates = audioPaths.length ? audioPaths : paths;
  const primary = candidates.find(entry => entry.key === video.item.primaryCategory) || candidates.find(entry => entry.key !== 'StudioFeatured') || candidates[0];
  return {
    primaryKey: primary?.key || video.item.primaryCategory || '',
    path: primary?.chain.map(node => node.name) || ['Uncategorized'],
    categoryKeys: keys,
    categoryPaths: [...new Set(paths.map(entry => entry.chain.map(node => node.name).join('/')))].sort(),
    audioDescription: audioPaths.length > 0,
  };
}

/** Keep category names as single, portable path components. */
export function categorySegment(name: string): string {
  let value = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '').slice(0, 100);
  if (!value || /^\.{1,2}$/.test(value)) value = 'Unnamed category';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) value = '_' + value;
  return value;
}

export function categoryFolder(classification: Classification): string {
  return classification.path.map(categorySegment).join('/');
}

export function categoryProperties(classification: Classification): Record<string, unknown> {
  return { jwCategory: classification.primaryKey, jwCategoryPath: classification.path.join('/'), jwCategories: classification.categoryPaths, jwCategoryKeys: classification.categoryKeys, jwAudioDescription: classification.audioDescription };
}
