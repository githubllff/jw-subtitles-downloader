import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

const compiled = await build({ entryPoints: ['catalog.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
const { scanCatalog, existingVideoId, validVtt } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nA complete sentence.\n';
const media = (number, extra = {}) => ({ type: 'video', languageAgnosticNaturalKey: `pub-test_${number}_VIDEO`, title: `Video ${number}`, files: [{ subtitles: { url: `https://example.test/${number}.vtt` } }], ...extra });
const page = (key, videos = [], children = [], pagination) => ({ category: { key, media: videos, subcategories: children.map(key => ({ key })) }, ...(pagination ? { pagination } : {}) });
const options = overrides => ({ language: 'E', existingIds: new Set(), cancelled: () => false, json: async () => page('VideoOnDemand'), text: async () => vtt, save: async () => {}, progress: () => {}, ...overrides });

test('recognizes legacy, language-specific, VTT, and plain notes without counting empty placeholders', () => {
  const metadata = { jwVideoId: 'pub-test_1_VIDEO' };
  assert.equal(existingVideoId(metadata, `## Subtitles\n\n${vtt}`, 'E'), 'pub-test_1_video');
  assert.equal(existingVideoId(metadata, '## Transcript\r\n\r\nSaved text.\r\n', 'E'), 'pub-test_1_video');
  assert.equal(existingVideoId({ ...metadata, jwLanguage: 'S' }, '## Transcript\nText', 'E'), null);
  assert.equal(existingVideoId({ ...metadata, jwLanguage: 'e' }, '## Transcript\nText', 'E'), 'pub-test_1_video');
  assert.equal(existingVideoId(metadata, '## Transcript\n\n## Personal notes\nText', 'E'), null);
  assert.equal(existingVideoId(metadata, '## Subtitles\n\nWEBVTT', 'E'), null);
  assert.equal(existingVideoId({}, '## Transcript\nText', 'E'), null);
  assert.equal(validVtt('<html>Service unavailable</html>'), false);
  assert.equal(validVtt('\uFEFF' + vtt.replaceAll('\n', '\r\n')), true);
});

test('walks nested categories and pages, handles cycles and repeated videos, and skips existing IDs', async () => {
  const calls = [], saved = [], downloads = [];
  const summary = await scanCatalog(options({
    existingIds: new Set(['pub-test_1_video']),
    json: async url => {
      calls.push(url);
      const parsed = new URL(url), key = parsed.pathname.split('/').at(-1), offset = Number(parsed.searchParams.get('offset'));
      if (key === 'VideoOnDemand') return page(key, [], ['A', 'B']);
      if (key === 'A' && offset === 0) return page(key, [media(1), media(2)], ['VideoOnDemand', 'B'], { totalCount: 3, offset: 0, limit: 2 });
      if (key === 'A') return page(key, [media(3, { files: [] })], [], { totalCount: 3, offset: 2, limit: 2 });
      return page(key, [media(2), media(4), media(5, { type: 'audio' })]);
    },
    text: async url => { downloads.push(url); return vtt; },
    save: async id => { saved.push(id); },
  }));
  assert.deepEqual(saved, ['pub-test_2_VIDEO', 'pub-test_4_VIDEO']);
  assert.equal(calls.length, 4);
  assert.equal(downloads.length, 2);
  assert.deepEqual(summary, { categories: 3, discovered: 4, existing: 1, downloaded: 2, noSubtitles: 1, excludedAudioDescriptions: 0, failures: [], cancelled: false });
});

test('fetches missing metadata and passes the selected language and primary category', async () => {
  const saved = [];
  const summary = await scanCatalog(options({ language: 'S', json: async url => {
    assert.match(url, /\/S\//);
    return url.includes('/categories/') ? page('VideoOnDemand', [media(1, { files: undefined })]) : { media: [media(1, { primaryCategory: 'StudioTalks' })] };
  }, save: async (...args) => saved.push(args) }));
  assert.equal(summary.downloaded, 1);
  assert.equal(saved[0][3], 'StudioTalks');
});

test('records catalog, subtitle, and write failures; continues with other categories and allows retries', async () => {
  const existingIds = new Set();
  const summary = await scanCatalog(options({ existingIds, json: async url => {
    const key = new URL(url).pathname.split('/').at(-1);
    if (key === 'VideoOnDemand') return page(key, [], ['Broken', 'Good']);
    if (key === 'Broken') throw new Error('HTTP 503');
    return page(key, [media(1), media(2), media(3)]);
  }, text: async url => url.endsWith('/1.vtt') ? '<html>Error</html>' : vtt,
  save: async id => { if (id === 'pub-test_2_VIDEO') throw new Error('Disk full'); } }));
  assert.equal(summary.failures.length, 3);
  assert.equal(summary.downloaded, 1);
  assert.deepEqual([...existingIds], ['pub-test_3_video']);
  assert.equal(summary.noSubtitles, 0);
});

test('stops after cancellation during a subtitle request without writing it', async () => {
  let cancelled = false, saved = 0;
  const summary = await scanCatalog(options({ cancelled: () => cancelled, json: async () => page('VideoOnDemand', [media(1), media(2)]), text: async () => { cancelled = true; return vtt; }, save: async () => saved++ }));
  assert.equal(summary.cancelled, true);
  assert.equal(saved, 0);
  assert.equal(summary.failures.length, 0);
});

test('does not loop or silently claim success on broken pagination', async () => {
  let calls = 0;
  const summary = await scanCatalog(options({ json: async () => { calls++; return page('VideoOnDemand', [media(1)], [], { totalCount: 100, limit: 0, offset: 0 }); } }));
  assert.equal(calls, 1);
  assert.equal(summary.failures.length, 1);
});

// Exercise the actual plugin against an in-memory vault and mocked Obsidian API.
const pluginBuild = await build({ entryPoints: ['main.ts'], bundle: true, external: ['obsidian'], format: 'cjs', platform: 'node', write: false });
function harness(request) {
  const files = new Map(), folders = new Set(), messages = [], calls = [], commands = [];
  let clock = 1_800_000_000_000;
  class File { constructor(path, content) { this.path = path; this.name = path.split('/').at(-1); this.basename = this.name.slice(0, -3); this.content = content; } }
  class Notice { constructor(message) { messages.push(message); } setMessage(message) { messages.push(message); } hide() {} }
  const api = {
    Plugin: class { addCommand(command) { commands.push(command); } addSettingTab() {} addStatusBarItem() { return { setText() {} }; } async loadData() { return {}; } },
    PluginSettingTab: class {}, Modal: class {}, Notice, TFile: File, Platform: { isMobile: false },
    normalizePath: path => path.replaceAll('\\', '/').replace(/\/{2,}/g, '/'),
    parseYaml,
    requestUrl: async ({ url }) => { calls.push({ url, time: clock }); return request(url, plugin, calls); },
  };
  const module = { exports: {} };
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [clock++])); } static now() { return clock; } }
  new Function('require', 'module', 'exports', 'document', 'setTimeout', 'Date', pluginBuild.outputFiles[0].text)(
    name => { assert.equal(name, 'obsidian'); return api; }, module, module.exports,
    { createElement: () => ({ set innerHTML(value) { this.value = value; } }) },
    (callback, ms) => { clock += ms; queueMicrotask(callback); }, Clock,
  );
  const plugin = new module.exports.default();
  plugin.app = { vault: {
    getMarkdownFiles: () => [...files.values()].filter(file => file.path.endsWith('.md')),
    getAllLoadedFiles: () => [...files.values(), ...[...folders].map(path => ({ path }))],
    read: async file => file.content,
    getAbstractFileByPath: path => files.get(path) || (folders.has(path) ? { path } : null),
    createFolder: async path => { folders.add(path); },
    create: async (path, content) => { assert.ok(!files.has(path), 'must not overwrite an existing file'); const file = new File(path, content); files.set(path, file); return file; },
    modify: async () => assert.fail('missing-content scan must never modify existing notes'),
    append: async (file, content) => { assert.match(file.path, /JW Subtitle Download Log\.md$/); file.content += content; },
  } };
  plugin.app.fileManager = {
    renameFile: async (file, to) => {
      assert.ok(!files.has(to));
      const from = file.path;
      files.delete(from); file.path = to; file.name = to.split('/').at(-1); file.basename = file.name.slice(0, -3); files.set(to, file);
      // Stand-in for Obsidian's link maintenance; the plugin must use this API.
      for (const other of files.values()) if (other.path.endsWith('.md')) other.content = other.content.replaceAll('[[' + from.slice(0, -3) + ']]', '[[' + to.slice(0, -3) + ']]');
    },
    processFrontMatter: async (file, callback) => {
      const match = file.content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      const metadata = parseYaml(match[1]); callback(metadata);
      file.content = '---\n' + stringifyYaml(metadata) + '---\n' + file.content.slice(match[0].length);
    },
  };
  plugin.settings = { rootFolder: 'JW Subtitles', language: 'E', requestDelayMs: 750, outputMode: 'both', mobileOptimized: true };
  return { plugin, files, calls, messages, commands, add: (path, content) => files.set(path, new File(path, content)) };
}
const response = json => ({ status: 200, headers: {}, json, text: vtt });

test('plugin preserves a renamed legacy note inside the subtitle folder and reruns without downloading again', async () => {
  const h = harness(async url => response(url.includes('/categories/') ? page('VideoOnDemand', [media(1), media(2)]) : {}));
  const original = '---\njwVideoId: pub-test_1_VIDEO\n---\n## Transcript\nSaved transcript.\n## My notes\nKeep this.';
  h.add('JW Subtitles/Moved/My renamed note.md', original);
  await h.plugin.startMissingScan();
  assert.equal(h.files.get('JW Subtitles/Moved/My renamed note.md').content, original);
  const downloaded = [...h.files.values()].find(file => file.content.includes('jwVideoId: pub-test_2_VIDEO'));
  assert.ok(downloaded);
  assert.match(downloaded.content, /jwLanguage: "E"/);
  assert.match(downloaded.path, / - E\.md$/);
  assert.equal(h.calls.length, 2);
  assert.ok(h.calls[1].time - h.calls[0].time >= 750);
  const log = h.files.get('JW Subtitles/JW Subtitle Download Log.md');
  assert.ok(log);
  assert.match(log.content, /\[Video 2\]\(<Uncategorized\/2027\/Video%202%20-%20test_2%20-%20E.md>\)/);
  assert.match(log.content, /— E — `pub-test_2_VIDEO`/);
  assert.doesNotMatch(log.content, /pub-test_1_VIDEO/);
  assert.ok([...h.files.values()].some(file => file.name.startsWith('JW Subtitle Scan') && file.content.includes('## Downloaded subtitles') && file.content.includes('pub-test_2_VIDEO')));
  const originalLog = log.content;
  await h.plugin.startMissingScan();
  assert.equal(h.calls.length, 3, 'second scan only requests the catalog');
  assert.ok(h.messages.some(message => message.includes('0 downloaded, 2 already saved')));
  assert.equal(log.content, originalLog, 'already saved notes must not create duplicate log entries');
});

test('download log appends successful saves, survives cancellation, and excludes failed downloads', async () => {
  const h = harness(async (url, plugin) => {
    if (url.includes('/categories/')) return response(page('VideoOnDemand', [media(1), media(2), media(3), media(4)]));
    if (url.endsWith('/2.vtt')) return { ...response({}), text: '<html>Error</html>' };
    if (url.endsWith('/4.vtt')) plugin.cancelling = true;
    return response({});
  });
  await h.plugin.startMissingScan();
  const log = h.files.get('JW Subtitles/JW Subtitle Download Log.md').content;
  assert.equal((log.match(/^- /gm) || []).length, 2);
  assert.match(log, /pub-test_1_VIDEO/);
  assert.match(log, /pub-test_3_VIDEO/);
  assert.doesNotMatch(log, /pub-test_[24]_VIDEO/);
});

test('manual writes share the download log and escape note titles and paths', async () => {
  const h = harness(async () => { throw new Error('No network expected'); });
  await h.plugin.write({ id: 'pub-test_1_VIDEO', title: 'A [title] #1', year: 2026, category: 'other', pageUrl: 'https://www.jw.org/', vtt });
  const log = h.files.get('JW Subtitles/JW Subtitle Download Log.md').content;
  assert.ok(log.includes('A \\[title\\] #1'));
  assert.ok(log.includes('A%20%5Btitle%5D%20%231'));
});

test('a log failure still counts the saved transcript and records a warning in the scan report', async () => {
  const h = harness(async url => response(url.includes('/categories/') ? page('VideoOnDemand', [media(1)]) : {}));
  h.add('JW Subtitles/JW Subtitle Download Log.md', '# Existing log\n');
  h.plugin.app.vault.append = async () => { throw new Error('Log is read only'); };
  await h.plugin.startMissingScan();
  const report = [...h.files.values()].find(file => file.name.startsWith('JW Subtitle Scan'));
  assert.match(report.content, /Downloaded: 1/);
  assert.match(report.content, /## Download log warnings/);
  assert.match(report.content, /Log is read only/);
  assert.equal(h.files.get('JW Subtitles/JW Subtitle Download Log.md').content, '# Existing log\n');
});

test('plugin retries HTTP 429, honors Retry-After, and reports an existing destination without overwriting it', async () => {
  let requests = 0;
  const h = harness(async url => {
    if (++requests === 1) return { status: 429, headers: { 'Retry-After': '3' } };
    return response(url.includes('/categories/') ? page('VideoOnDemand', [media(1)]) : {});
  });
  h.add('JW Subtitles/Uncategorized/2027/Video 1 - test_1 - E.md', 'Unrelated content');
  // The test clock is in 2027; year fallback should use that same clock.
  await h.plugin.startMissingScan();
  assert.ok(h.calls[1].time - h.calls[0].time >= 3000);
  assert.equal(h.files.get('JW Subtitles/Uncategorized/2027/Video 1 - test_1 - E.md').content, 'Unrelated content');
  assert.ok(h.messages.some(message => message.includes('1 errors')));
  assert.ok([...h.files.values()].some(file => file.content.includes('Destination already exists')));
});

test('plugin blocks overlapping scans and cancellation prevents further writes', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const h = harness(async () => { await pending; return response(page('VideoOnDemand', [media(1)])); });
  const first = h.plugin.startMissingScan();
  await h.plugin.startMissingScan();
  assert.ok(h.messages.some(message => message.includes('already running')));
  h.plugin.cancelling = true;
  release();
  await first;
  assert.equal([...h.files.values()].filter(file => file.content.includes('jwVideoId:')).length, 0);
  assert.ok(h.messages.some(message => message.includes('cancelled')));
});

function hierarchyResponse(url) {
  const key = new URL(url).pathname.split('/').at(-1);
  if (!url.includes('/categories/')) return response({});
  const category = key === 'VideoOnDemand' ? { key, name: 'Videos', subcategories: [{ key: 'Events', name: 'Programs and Events' }] } :
    key === 'Events' ? { key, name: 'Programs and Events', parentCategory: { key: 'VideoOnDemand' }, subcategories: [{ key: 'Gilead', name: 'Gilead Graduations' }] } :
    { key, name: 'Gilead Graduations', parentCategory: { key: 'Events' }, media: [media(1, { primaryCategory: 'Gilead', firstPublished: '2024-01-01T12:00:00Z' })] };
  return response({ category });
}

test('scan never reads notes outside JW Subtitles, even if they contain the same video ID', async () => {
  const h = harness(async url => hierarchyResponse(url));
  h.add('Unrelated/Note.md', '---\njwVideoId: pub-test_1_VIDEO\n---\n## Transcript\nOutside');
  const read = h.plugin.app.vault.read;
  h.plugin.app.vault.read = async file => { assert.ok(file.path.startsWith('JW Subtitles/')); return read(file); };
  await h.plugin.startMissingScan();
  assert.ok(h.files.has('JW Subtitles/Programs and Events/Gilead Graduations/2024/Video 1 - test_1 - E.md'));
  assert.equal(h.files.get('Unrelated/Note.md').content, '---\njwVideoId: pub-test_1_VIDEO\n---\n## Transcript\nOutside');
});

test('preview does not move notes; apply uses file manager, preserves body/properties, and backs up original notes', async () => {
  const h = harness(async url => hierarchyResponse(url));
  const original = '---\njwVideoId: pub-test_1_VIDEO\nyear: 2020\ncustom: keep me\n---\n## Transcript\nMy transcript.\n## My notes\nKeep these too.\n';
  const from = 'JW Subtitles/Other/My renamed note.md';
  const to = 'JW Subtitles/Programs and Events/Gilead Graduations/2020/My renamed note.md';
  h.add(from, original);
  h.add('Unrelated/Reference.md', '[[' + from.slice(0, -3) + ']]');
  const read = h.plugin.app.vault.read;
  h.plugin.app.vault.read = async file => { assert.ok(file.path.startsWith('JW Subtitles/')); return read(file); };
  await h.plugin.reorganizeExistingNotes();
  assert.equal(h.files.get(from).content, original);
  assert.equal(h.files.has(to), false);
  assert.ok([...h.files.values()].some(file => file.name.startsWith('JW Subtitle Reorganization Preview')));
  await h.plugin.applyReorganization();
  assert.equal(h.files.has(from), false);
  assert.ok(h.files.get(to).content.endsWith('## Transcript\nMy transcript.\n## My notes\nKeep these too.\n'));
  assert.match(h.files.get(to).content, /custom: keep me/);
  assert.match(h.files.get(to).content, /jwCategory: Gilead/);
  assert.equal(h.files.get('Unrelated/Reference.md').content, '[[' + to.slice(0, -3) + ']]');
  assert.ok([...h.files.values()].some(file => file.path.endsWith('.md.bak') && file.content === original));
});

test('apply refuses a stale preview and never overwrites a newly occupied destination', async () => {
  const h = harness(async url => hierarchyResponse(url));
  const from = 'JW Subtitles/Old.md';
  const original = '---\njwVideoId: pub-test_1_VIDEO\nyear: 2024\n---\n## Transcript\nOriginal';
  h.add(from, original);
  await h.plugin.reorganizeExistingNotes();
  const to = 'JW Subtitles/Programs and Events/Gilead Graduations/2024/Old.md';
  h.add(to, 'Do not overwrite');
  await assert.rejects(() => h.plugin.applyReorganization(), /changed after the preview/);
  assert.equal(h.files.get(from).content, original);
  assert.equal(h.files.get(to).content, 'Do not overwrite');
});

test('backup failure leaves the original note untouched and is reported', async () => {
  const h = harness(async url => hierarchyResponse(url));
  const from = 'JW Subtitles/Old.md';
  const original = '---\njwVideoId: pub-test_1_VIDEO\nyear: 2024\n---\n## Transcript\nOriginal';
  h.add(from, original);
  await h.plugin.reorganizeExistingNotes();
  const create = h.plugin.app.vault.create;
  h.plugin.app.vault.create = async (path, content) => { if (path.endsWith('.bak')) throw new Error('Backup disk full'); return create(path, content); };
  await h.plugin.applyReorganization();
  assert.equal(h.files.get(from).content, original);
  assert.ok([...h.files.values()].some(file => file.name.startsWith('JW Subtitle Reorganization Result') && file.content.includes('Backup disk full')));
});
