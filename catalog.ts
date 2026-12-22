import { CATALOG_API, CatalogIndex, Classification, classifyVideo, discoverCatalog } from './taxonomy';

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


export interface ScanSummary {
  categories: number; discovered: number; existing: number; downloaded: number; noSubtitles: number; excludedAudioDescriptions: number;
  failures: Array<{ target: string; message: string }>; cancelled: boolean;
}
export interface ScanOptions {
  language: string; existingIds: Set<string>; includeAudioDescriptions?: boolean; index?: CatalogIndex;
  cancelled(): boolean; json(url: string): Promise<unknown>; text(url: string): Promise<string>;
  save(id: string, item: CatalogMedia, vtt: string, category: string, classification: Classification): Promise<void>;
  progress(summary: ScanSummary): void;
}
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
  const summary: ScanSummary = { categories: 0, discovered: 0, existing: 0, downloaded: 0, noSubtitles: 0, excludedAudioDescriptions: 0, failures: [], cancelled: false };
  const index = options.index || await discoverCatalog({
    language: options.language, json: options.json, cancelled: options.cancelled,
    progress: (categories, videos) => { summary.categories = categories; summary.discovered = videos; options.progress(summary); },
  });
  summary.categories = index.categories;
  summary.discovered = index.videos.size;
  summary.failures = [...index.failures];
  for (const video of index.videos.values()) {
    if (index.cancelled || options.cancelled()) break;
    const { id } = video;
    const identity = id.toLowerCase();
    let classification = classifyVideo(index, video);
    if (options.includeAudioDescriptions === false && classification.audioDescription) {
      summary.excludedAudioDescriptions++; options.progress(summary); continue;
    }
    if (options.existingIds.has(identity)) { summary.existing++; options.progress(summary); continue; }
    try {
      let item = video.item;
      if (!Array.isArray(item.files)) {
        const details = await options.json(`${CATALOG_API}/media-items/${encodeURIComponent(options.language)}/${encodeURIComponent(id)}?clientType=www`) as { media?: CatalogMedia[] };
        if (!Array.isArray(details?.media) || !details.media[0] || !Array.isArray(details.media[0].files)) throw new Error('Unexpected media response');
        item = details.media[0];
        video.item = { ...video.item, ...item };
        classification = classifyVideo(index, video);
      }
      if (options.cancelled()) break;
      if (options.includeAudioDescriptions === false && classification.audioDescription) { summary.excludedAudioDescriptions++; continue; }
      const url = subtitleUrl(item);
      if (!url) { summary.noSubtitles++; options.progress(summary); continue; }
      const vtt = await options.text(url);
      if (options.cancelled()) break;
      if (!validVtt(vtt)) throw new Error('Subtitle response is not a nonempty WebVTT transcript');
      await options.save(id, item, vtt, classification.primaryKey, classification);
      options.existingIds.add(identity);
      summary.downloaded++;
    } catch (error) {
      if (!options.cancelled()) summary.failures.push({ target: id, message: error instanceof Error ? error.message : String(error) });
    }
    options.progress(summary);
  }
  summary.cancelled = index.cancelled || options.cancelled();
  return summary;
}
