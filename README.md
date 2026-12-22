# JW Subtitles Downloader

An Obsidian plugin that downloads JW.ORG video subtitles and creates notes organized by category and year. Supports desktop and mobile, raw VTT, formatted transcripts, or both.

## Find missing subtitles

1. Choose your subtitle **Language code** and **Root folder** in plugin settings (English is `E`).
2. Run **Scan JW.ORG and download missing subtitles** from the command palette, or select **Scan JW.ORG** in settings.
3. The plugin checks existing notes throughout your vault, then follows all categories and pages in JW.ORG's video catalog for that language. It downloads missing subtitles without requiring a source list.

Existing transcripts are identified by `jwVideoId` in their YAML properties, so renamed or moved notes are recognized. A note must also contain a nonempty `## Transcript` section or valid VTT under `## Subtitles`; an empty placeholder does not count as a saved transcript. Keep these properties and headings when editing downloaded notes.

New notes include a `jwLanguage` property. **Older notes without that property are assumed to use the selected language.** If your vault mixes languages, add `jwLanguage: E` (or the appropriate JW language code) to those older notes before scanning another language. New scan downloads have the language code in their filename so multiple languages can coexist.

The scan preserves existing notes and personal annotations. If its destination filename is already occupied by a note that was not recognized as a saved transcript, it reports a conflict rather than overwriting it. Move that file or correct its metadata before retrying.

The first scan can take a long time and create many notes. Requests run sequentially with a delay (at least 750 ms; the mobile default is 1500 ms). Temporary network failures, HTTP 429, and server errors are retried up to twice. Rate-limit responses honor `Retry-After`.

Use **Cancel JW subtitle sync** to stop. An in-flight request may need to finish first. Completed downloads remain in your vault. Run the scan again to rediscover the catalog and download the remaining missing content; unsuccessful or unavailable subtitles are not permanently cached as complete.

A timestamped **JW Subtitle Scan** report in the root folder lists counts and errors, including incomplete category scans. Progress appears in a notice and the desktop status bar. Only one sync, scan, or recategorization can run at a time.

Coverage is all videos reachable through the public `VideoOnDemand` catalog in the selected language that expose downloadable subtitles. This does not discover unlisted videos or generate subtitles where none are provided. There is no background schedule; start each scan manually. Videos outside the plugin's named categories are saved under **Other**.

## Download history

Every successfully saved subtitle is appended immediately to **JW Subtitle Download Log.md** in the configured root folder. Each entry includes a UTC timestamp, a link to the transcript note, its language, and its video ID. This covers both catalog scans and URL-list syncs. Skipped and failed downloads do not create entries; refreshing a transcript through URL-list sync records the new save.

The log persists across scans and cancellations. Each scan report also lists the transcripts downloaded during that run. If a log write fails, the downloaded note is retained and a warning appears in the scan report and a notice. History starts with version 1.2.0; earlier download times are not reconstructed.

## Sync a specific URL list

Create `JW Subtitle Sources.md`, add JW.ORG video URLs, and run **Sync JW subtitles**. This original command continues to refresh notes at their generated paths; use the new missing-subtitles scan when you want to preserve existing transcripts.

## Build and test

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Copy `main.js` and `manifest.json` into an Obsidian vault plugin folder:

```text
<Vault>/.obsidian/plugins/jw-subtitles-downloader/
```

Enable the plugin in Obsidian, or disable and re-enable it after replacing an installed build. Tests use an in-memory vault and mocked network responses; they do not modify a real vault.

## Note

Use a reasonable request delay and verify JW.ORG terms and permissions before distributing the plugin.
