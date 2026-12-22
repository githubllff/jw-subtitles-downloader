/** Public JW.ORG video catalog traversal; no Obsidian dependencies. */
export interface CatalogMedia {
  type?: string;
  languageAgnosticNaturalKey?: string;
  title?: string;
  primaryCategory?: string;
  firstPublished?: string;
  files?: Array<{
    subtitles?: { url?: string };
    textTracks?: Array<{ src?: string }>;
    tracks?: Array<{ src?: string }>;
  }>;
}

interface CatalogResponse {
  category: { key: string; subcategories?: Array<{ key: string }>; media?: CatalogMedia[] };
  pagination?: { totalCount: number; offset: number; limit: number };
}

export interface ScanSummary {
  categories: number;
  discovered: number;
  existing: number;
  downloaded: number;
  noSubtitles: number;
  failures: Array<{ target: string; message: string }>;
  cancelled: boolean;
}

export interface ScanOptions {
  language: string;
  existingIds: Set<string>;
  cancelled(): boolean;
  json(url: string): Promise<unknown>;
  text(url: string): Promise<string>;
  save(id: string, item: CatalogMedia, vtt: string, category: string): Promise<void>;
  progress(summary: ScanSummary): void;
}

const API = 'https://b.jw-cdn.org/apis/mediator/v1';
export function videoId(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z0-9_-]+_VIDEO$/i.test(value) ? value : null;
}

export function subtitleUrl(item: CatalogMedia): string | undefined {
  for (const file of item.files || []) {
    const url = file.subtitles?.url || file.textTracks?.find(track => track.src)?.src || file.tracks?.find(track => track.src)?.src;
    if (url) return url;
  }
}

export function validVtt(text: string): boolean {
  return /^\uFEFF?WEBVTT(?:[ \t]|\r?\n)/.test(text) && /(?:\d{2}:)?\d{2}:\d{2}\.\d{3}[ \t]+-->[ \t]+(?:\d{2}:)?\d{2}:\d{2}\.\d{3}/.test(text);
}

/** Old plugin notes have no language; treat them as the selected language. */
export function existingVideoId(frontmatter: Record<string, unknown>, body: string, language: string): string | null {
  const id = videoId(frontmatter.jwVideoId);
  if (!id) return null;
  if (typeof frontmatter.jwLanguage === 'string' && frontmatter.jwLanguage.toUpperCase() !== language.toUpperCase()) return null;
  const sections = [...body.matchAll(/^## (Transcript|Subtitles)[ \t]*\r?\n([\s\S]*?)(?=^#{1,2} |$(?![\s\S]))/gm)];
  const hasContent = sections.some(([, kind, content]) => kind === 'Subtitles' ? validVtt(content.trim()) : content.trim().length > 0);
  return hasContent ? id.toLowerCase() : null;
}

export async function scanCatalog(options: ScanOptions): Promise<ScanSummary> {
  const summary: ScanSummary = { categories: 0, discovered: 0, existing: 0, downloaded: 0, noSubtitles: 0, failures: [], cancelled: false };
  const queue = ['VideoOnDemand'];
  const queued = new Set(queue);
  const seen = new Set<string>();
  const language = encodeURIComponent(options.language);
  const fail = (target: string, error: unknown) => summary.failures.push({ target, message: error instanceof Error ? error.message : String(error) });
  for (let index = 0; index < queue.length && !options.cancelled(); index++) {
    const key = queue[index];
    let offset = 0;
    summary.categories++;
    do {
      if (options.cancelled()) break;
      let page: CatalogResponse;
      try {
        page = await options.json(`${API}/categories/${language}/${encodeURIComponent(key)}?detailed=1&limit=500&offset=${offset}`) as CatalogResponse;
        if (!page?.category || page.category.key !== key || (page.category.media !== undefined && !Array.isArray(page.category.media)) || (page.category.subcategories !== undefined && !Array.isArray(page.category.subcategories))) throw new Error('Unexpected catalog response');
      } catch (error) {
        if (!options.cancelled()) fail(`${key} (offset ${offset})`, error);
        break;
      }
      for (const child of page.category.subcategories || []) {
        if (typeof child.key === 'string' && child.key && !queued.has(child.key)) { queued.add(child.key); queue.push(child.key); }
      }
      for (let item of page.category.media || []) {
        if (options.cancelled()) break;
        if (item.type && item.type !== 'video') continue;
        const id = videoId(item.languageAgnosticNaturalKey);
        if (!id) { fail(key, new Error('Video entry has no valid language-independent ID')); continue; }
        const identity = id.toLowerCase();
        if (seen.has(identity)) continue;
        seen.add(identity);
        summary.discovered++;
        if (options.existingIds.has(identity)) { summary.existing++; options.progress(summary); continue; }
        try {
          // Some category listings contain summaries instead of full file metadata.
          if (!Array.isArray(item.files)) {
            const details = await options.json(`${API}/media-items/${language}/${encodeURIComponent(id)}?clientType=www`) as { media?: CatalogMedia[] };
            if (!Array.isArray(details?.media) || !details.media[0] || !Array.isArray(details.media[0].files)) throw new Error('Unexpected media response');
            item = details.media[0];
          }
          if (options.cancelled()) break;
          const url = subtitleUrl(item);
          if (!url) { summary.noSubtitles++; options.progress(summary); continue; }
          const vtt = await options.text(url);
          if (options.cancelled()) break;
          if (!validVtt(vtt)) throw new Error('Subtitle response is not a nonempty WebVTT transcript');
          await options.save(id, item, vtt, item.primaryCategory || key);
          options.existingIds.add(identity);
          summary.downloaded++;
        } catch (error) { if (!options.cancelled()) fail(id, error); }
        options.progress(summary);
      }
      if (options.cancelled()) break;
      const pagination = page.pagination;
      if (!pagination) break;
      const { totalCount, limit, offset: actualOffset } = pagination;
      if (![totalCount, limit, actualOffset].every(Number.isSafeInteger) || limit <= 0 || totalCount < 0 || actualOffset !== offset) {
        fail(key, new Error('Invalid catalog pagination; scan of this category is incomplete')); break;
      }
      if (offset + limit >= totalCount) break;
      if (!page.category.media?.length) { fail(key, new Error('Empty catalog page before end of category')); break; }
      offset += limit;
    } while (true);
    options.progress(summary);
  }
  summary.cancelled = options.cancelled();
  return summary;
}
