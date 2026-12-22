import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const bundle = await build({ stdin: { contents: "export * from './taxonomy'; export * from './catalog'; export * from './reorganization';", resolveDir: process.cwd() }, bundle: true, format: 'esm', write: false });
const { discoverCatalog, classifyVideo, categoryFolder, planReorganization, scanCatalog } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nWords.\n';
const video = (id, primaryCategory = '') => ({ type: 'video', languageAgnosticNaturalKey: id, title: 'Test', primaryCategory, firstPublished: '2024-06-01T00:00:00Z', files: [{ subtitles: { url: 'https://example.test/' + id } }] });
const normal = video('pub-test_1_VIDEO', 'Gilead'), audio = video('pub-test_101_VIDEO');
const node = (key, name, parent, children = [], media = []) => ({ category: { key, name, parentCategory: parent ? { key: parent } : null, subcategories: children.map(key => ({ key })), media } });
const fixture = {
  VideoOnDemand: node('VideoOnDemand', 'Video Categories', null, ['Series', 'Events', 'VODAudioDescriptions']),
  Series: node('Series', 'Series', 'VideoOnDemand', ['Featured']),
  Featured: node('Featured', 'Featured', 'Series', [], [normal]),
  Events: node('Events', 'Programs and Events', 'VideoOnDemand', ['Gilead']),
  Gilead: node('Gilead', 'Gilead Graduations', 'Events', [], [normal]),
  VODAudioDescriptions: node('VODAudioDescriptions', 'Audio Descriptions', 'VideoOnDemand', ['AudioPrograms']),
  AudioPrograms: node('AudioPrograms', 'JW Broadcasting', 'VODAudioDescriptions', [], [audio]),
};
const json = async url => structuredClone(fixture[new URL(url).pathname.split('/').at(-1)]);

test('uses the canonical primary hierarchy and collects cross-listings before downloading', async () => {
  const index = await discoverCatalog({ language: 'E', json, cancelled: () => false });
  assert.deepEqual(index.failures, []);
  const classification = classifyVideo(index, index.videos.get(normal.languageAgnosticNaturalKey.toLowerCase()));
  assert.deepEqual(classification.path, ['Programs and Events', 'Gilead Graduations']);
  assert.deepEqual(classification.categoryPaths, ['Programs and Events/Gilead Graduations', 'Series/Featured']);
  assert.equal(categoryFolder(classification), 'Programs and Events/Gilead Graduations');
  let saves = 0;
  await scanCatalog({ language: 'E', existingIds: new Set(), index, includeAudioDescriptions: false, json, cancelled: () => false, text: async () => vtt,
    save: async (_id, _item, _text, _key, classification) => { saves++; assert.equal(classification.categoryPaths.length, 2); }, progress: () => {} });
  assert.equal(saves, 1);
});

test('audio descriptions with no primary key use their own hierarchy and respect the download toggle', async () => {
  const index = await discoverCatalog({ language: 'E', json, cancelled: () => false });
  const classification = classifyVideo(index, index.videos.get(audio.languageAgnosticNaturalKey.toLowerCase()));
  assert.equal(classification.audioDescription, true);
  assert.deepEqual(classification.path, ['Audio Descriptions', 'JW Broadcasting']);
  for (const enabled of [false, true]) {
    const requested = [];
    const result = await scanCatalog({ language: 'E', existingIds: new Set(), index, includeAudioDescriptions: enabled, json, cancelled: () => false,
      text: async url => { requested.push(url); return vtt; }, save: async () => {}, progress: () => {} });
    assert.equal(result.downloaded, enabled ? 2 : 1);
    assert.equal(result.excludedAudioDescriptions, enabled ? 0 : 1);
    assert.equal(requested.some(url => url.includes('_101_')), enabled);
  }
});

test('migration keeps filenames and years, includes saved audio descriptions, and ignores notes outside the subtitle folder', async () => {
  const index = await discoverCatalog({ language: 'E', json, cancelled: () => false });
  const notes = [
    { path: 'JW Subtitles/Other/Personal filename.md', metadata: { jwVideoId: normal.languageAgnosticNaturalKey, year: 2020, custom: 'keep' } },
    { path: 'JW Subtitles/Other/Audio.md', metadata: { jwVideoId: audio.languageAgnosticNaturalKey } },
    { path: 'Outside/Other.md', metadata: { jwVideoId: normal.languageAgnosticNaturalKey } },
  ];
  const plan = planReorganization(notes, index, 'JW Subtitles', 'E', notes.map(note => note.path));
  assert.equal(plan.length, 2);
  assert.equal(plan[0].to, 'JW Subtitles/Programs and Events/Gilead Graduations/2020/Personal filename.md');
  assert.equal(plan[1].to, 'JW Subtitles/Audio Descriptions/JW Broadcasting/2024/Audio.md');
  assert.equal(plan[0].properties.jwCategory, 'Gilead');
  assert.equal(notes[0].metadata.custom, 'keep');
});

test('migration blocks duplicate identities and case-insensitive destination collisions; preserves unlisted notes', async () => {
  const index = await discoverCatalog({ language: 'E', json, cancelled: () => false });
  const notes = ['One.md','Two.md'].map(name => ({ path: 'JW Subtitles/' + name, metadata: { jwVideoId: normal.languageAgnosticNaturalKey } }));
  assert.ok(planReorganization(notes, index, 'JW Subtitles', 'E', []).every(entry => entry.action === 'blocked'));
  const collision = planReorganization([notes[0]], index, 'JW Subtitles', 'E', ['jw subtitles/programs and events/gilead graduations/2024/one.md']);
  assert.equal(collision[0].action, 'blocked');
  assert.equal(planReorganization([{ path: 'JW Subtitles/Unknown.md', metadata: { jwVideoId: 'pub-missing_1_VIDEO' } }], index, 'JW Subtitles', 'E', [])[0].action, 'unlisted');
});

test('folder components cannot escape the subtitle root', () => {
  assert.equal(categoryFolder({ path: ['../Family', 'CON', 'Name: with/slash.'] }), '..-Family/_CON/Name- with-slash');
});
