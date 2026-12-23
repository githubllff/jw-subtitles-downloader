# JW Subtitles Downloader

An Obsidian plugin that downloads JW.ORG video subtitles and creates notes organized by category and year. Supports desktop and mobile, raw VTT, formatted transcripts, or both.

## Find and remove duplicate subtitles

Run **Find JW subtitle duplicates** from the command palette or **Find duplicates** in settings. The search reads only the configured subtitle root and its subfolders. It compares formatted transcripts and raw VTT, ignoring paragraph breaks, repeated spaces, case, punctuation, and cue timestamps. Near matches require similar titles (or the same video ID) and at least 98% text similarity by default; the settings slider allows 90–100%. Short generic text is treated conservatively. Different languages and audio-description variants remain separate. Older notes without a language property are assumed to use the selected language.

A preview report is saved, and a review dialog lets you choose a keeper and select individual copies. Nothing is selected for removal automatically. **Review JW subtitle duplicates** reopens the results during the same plugin session. Similarity is a review aid: inspect near matches before removing them. Notes with extra annotations or custom properties require acknowledgement; their additions are not merged into the keeper.

**Back up and trash selected copies** saves complete originals under `JW Duplicate Backups`, then moves only selected copies to Obsidian's vault `.trash`. It checks that both originals and keepers have not changed since the preview. A result report records removals and errors. Kept notes are not edited, and links to removed copies are not redirected. Restore a `.md.bak` backup by copying it to its original location and changing its extension back to `.md`. **Cancel JW subtitle sync** also cancels duplicate search or cleanup; already completed removals remain in trash with backups.

## Find missing subtitles

1. Choose your subtitle **Language code** and **Root folder** in plugin settings (English is `E`).
2. Run **Scan JW.ORG and download missing subtitles** from the command palette, or select **Scan JW.ORG** in settings.
3. The plugin checks existing notes **only inside the configured JW Subtitles root folder and its subfolders**, then follows all categories and pages in JW.ORG's video catalog for that language. It downloads missing subtitles without requiring a source list. Notes elsewhere in the vault are not inspected or counted as existing downloads.

Existing transcripts are identified by `jwVideoId` in their YAML properties, so renamed notes or notes moved within the subtitle folder are recognized. A note must also contain a nonempty `## Transcript` section or valid VTT under `## Subtitles`; an empty placeholder does not count as a saved transcript. Keep these properties and headings when editing downloaded notes.

New notes include a `jwLanguage` property. **Older notes without that property are assumed to use the selected language.** If your vault mixes languages, add `jwLanguage: E` (or the appropriate JW language code) to those older notes before scanning another language. New scan downloads have the language code in their filename so multiple languages can coexist.

The scan preserves existing notes and personal annotations. If its destination filename is already occupied by a note that was not recognized as a saved transcript, it reports a conflict rather than overwriting it. Move that file or correct its metadata before retrying.

The first scan can take a long time and create many notes. Requests run sequentially with a delay (at least 750 ms; the mobile default is 1500 ms). Temporary network failures, HTTP 429, and server errors are retried up to twice. Rate-limit responses honor `Retry-After`.

Use **Cancel JW subtitle sync** to stop. An in-flight request may need to finish first. Completed downloads remain in your vault. Run the scan again to rediscover the catalog and download the remaining missing content; unsuccessful or unavailable subtitles are not permanently cached as complete.

A timestamped **JW Subtitle Scan** report in the root folder lists counts and errors, including incomplete category scans. Progress appears in a notice and the desktop status bar. Only one sync, scan, or recategorization can run at a time.

Coverage is all videos reachable through the public `VideoOnDemand` catalog in the selected language that expose downloadable subtitles. This does not discover unlisted videos or generate subtitles where none are provided. There is no background schedule; start each scan manually.

## Category folders and audio descriptions

Main categories and subcategories are folders matching JW.ORG's live catalog, followed by a year folder. Examples:

```text
JW Subtitles/JW Broadcasting/Monthly Programs/2026/
JW Subtitles/Programs and Events/Gilead Graduations/2026/
JW Subtitles/The Bible/Bible Reading and Study/2026/
JW Subtitles/Audio Descriptions/JW Broadcasting/2026/
```

The full catalog is read before downloading, so a video's primary category and cross-listings are available even when encountered later. One note is saved per video ID and language. Its `jwCategory` and `jwCategoryPath` properties describe the chosen primary category; `jwCategories` and `jwCategoryKeys` record the other listings too. Category names are sanitized for filenames. An unresolved hierarchy falls back to **Uncategorized** and existing notes are not moved based on guesses.

**Download audio descriptions** in settings is enabled by default. Disable it to skip downloads of audio-described versions. Catalog metadata is still read to identify cross-listings correctly. Existing audio-description transcripts are preserved and can still be reorganized into their separate folder hierarchy.

## Reorganize existing subtitle notes

1. Run **Preview JW subtitle reorganization**. It reads only notes under the configured subtitle folder, reads JW.ORG's current catalog, and saves a report of proposed paths. No transcript is changed.
2. Review the report, then run **Apply previewed JW subtitle reorganization** in the same Obsidian session. Restarting Obsidian or changing the root folder, language, or relevant note metadata requires a fresh preview.

The plugin preserves filenames, transcript text, personal properties, and existing valid year values. When a year is missing it uses the catalog publication year, or **Unknown year** if unavailable. Duplicate IDs in the same language, occupied destinations, unresolved categories, and unlisted videos are left unchanged and flagged. An incomplete catalog fetch cannot be applied.

Before each change, the original note is copied to `JW Reorganization Backups/<timestamp>/...md.bak`; these backups are not Markdown notes and are ignored by later scans. The plugin uses Obsidian's file manager for moves so links can be updated according to Obsidian's **Automatically update internal links** setting. That link maintenance is performed by Obsidian; the plugin's own note inventory is confined to JW Subtitles. A result report records successes and failures. Cancel stops before the next note; completed changes remain.

## Download history

Every successfully saved subtitle is appended immediately to **JW Subtitle Download Log.md** in the configured root folder. Each entry includes a UTC timestamp, a link to the transcript note, its language, and its video ID. This covers both catalog scans and URL-list syncs. Skipped and failed downloads do not create entries.

The log persists across scans and cancellations. Each scan report also lists the transcripts downloaded during that run. If a log write fails, the downloaded note is retained and a warning appears in the scan report and a notice. History starts with version 1.2.0; earlier download times are not reconstructed.

## Sync a specific URL list

Create `JW Subtitle Sources.md` at the vault root, add JW.ORG video URLs, and run **Sync JW subtitles**. This command reads that specific source file and uses the same catalog hierarchy, audio-description toggle, and existing-note checks as a full scan. From version 1.3.0 it preserves existing transcripts rather than overwriting them. Videos missing from the selected language's public catalog are reported and left unchanged.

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
