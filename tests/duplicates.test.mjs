import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { parse as parseYaml } from 'yaml';
const compiled = await build({ entryPoints: ['duplicates.ts'], bundle: true, format: 'esm', write: false });
const { prepareDuplicateNote: prepare, findDuplicateGroups: find, hasUniqueAnnotations, defaultKeeper, safeRemovals, riskyRemovals, customDifferences, autoSelections } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
const words = Array.from({length: 300}, (_, i) => `word${i}`).join(' ');
const note = (path, text = words, meta = {}, extra = '') => prepare(path, `# A good example\n\n## Transcript\n${text}\n${extra}`, { title: 'A good example', ...meta }, 'E');
test('matches spacing and punctuation differences and VTT versus plain text', async () => {
  const a = note('a.md');
  const b = note('b.md', words.replaceAll(' ', '.\n\n'));
  const c = prepare('c.md', `## Subtitles\nWEBVTT\n\n1\n00:00:01.000 --> 00:00:05.000\n${words}\n`, {title: 'A good example'}, 'E');
  const result = await find([a,b,c]);
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].matches.length, 3);
  assert.ok(result.groups[0].matches.every(m => m.exact));
});
test('finds minor content edits with similar titles but rejects unrelated content', async () => {
  const result = await find([note('a'), note('b', words.replace('word150', 'changed'), {title:'A very good example'}), note('c', words.replaceAll('word','other'))]);
  assert.equal(result.groups.length,1);
  assert.equal(result.groups[0].notes.length,2);
  assert.equal(result.groups[0].matches[0].exact,false);
});
test('separates languages and audio descriptions and does not trust IDs alone', async () => {
  assert.equal((await find([note('a',words,{jwVideoId:'same'}), note('b',words.replaceAll('word','other'),{jwVideoId:'same'}),note('c',words,{jwLanguage:'S'}),note('d',words,{jwAudioDescription:true})])).groups.length,0);
  assert.equal((await find([note('a','Thank you',{title:'First'}),note('b','Thank you',{title:'Second'})])).groups.length,0);
});
test('detects extra notes and custom properties; honours cancellation', async () => {
  assert.equal(hasUniqueAnnotations(note('b',words,{tags:['personal']}),note('a')),true);
  assert.equal(hasUniqueAnnotations(note('b',words,{},'\n## Personal notes\nRemember this'),note('a')),true);
  assert.equal(hasUniqueAnnotations(note('b'),note('a')),false);
  assert.equal((await find([note('a'),note('b')],98,()=>true)).cancelled,true);
});
const managerBuild = await build({ entryPoints:['duplicate-manager.ts'], bundle:true, external:['obsidian'], format:'cjs', write:false });
function harness() {
  const files = new Map(), reads=[], trashed=[], events=[];
  class TFile { constructor(path,content){this.path=path;this.content=content;} }
  const api={TFile,Modal:class{},Notice:class{setMessage(){} hide(){}},parseYaml,normalizePath:p=>p.replaceAll('\\','/')};
  const module={exports:{}};
  new Function('require','module','exports',managerBuild.outputFiles[0].text)(()=>api,module,module.exports);
  const vault={
    getMarkdownFiles:()=>[...files.values()].filter(f=>f instanceof TFile && f.path.endsWith('.md')),
    getAbstractFileByPath:p=>files.get(p),
    read:async f=>{reads.push(f.path);return f.content;},
    createFolder:async p=>files.set(p,{}),
    create:async(p,c)=>{if(files.has(p))throw Error('Exists');events.push('create:'+p);const f=new TFile(p,c);files.set(p,f);return f;},
    append:async(f,c)=>{f.content+=c;},
    trash:async(f,system)=>{assert.equal(system,false);events.push('trash:'+f.path);trashed.push(f.path);files.delete(f.path);}
  };
  const add=(p,extra='')=>files.set(p,new TFile(p,`---\ntitle: A good example\n---\n## Transcript\n${words}\n${extra}`));
  add('JW Subtitles/a.md');add('JW Subtitles/b.md');add('Elsewhere/c.md');
  return {manager:new module.exports.DuplicateManager({vault}),files,reads,trashed,events,add,vault};
}
const settings={rootFolder:'JW Subtitles',language:'E'};
const selection=[{keep:'JW Subtitles/a.md',remove:'JW Subtitles/b.md',annotationsReviewed:false}];
const scan=h=>h.manager.find(settings,()=>false,()=>{});
const remove=h=>h.manager.removeSelected(settings,selection,()=>false,()=>{});
test('preview reads only subtitle root; removal backs up before trashing selected copy',async()=>{
  const h=harness();await scan(h);
  assert.ok(h.reads.every(p=>p.startsWith('JW Subtitles/')));
  assert.equal(h.trashed.length,0);
  const original=h.files.get(selection[0].remove).content;
  assert.equal((await remove(h)).removed,1);
  assert.deepEqual(h.trashed,[selection[0].remove]);
  const backup=[...h.files.values()].find(f=>f.path?.endsWith('b.md.bak'));
  assert.equal(backup.content,original);
  assert.ok(h.events.indexOf('create:'+backup.path)<h.events.indexOf('trash:'+selection[0].remove));
  assert.ok(h.files.has(selection[0].keep));assert.ok(h.files.has('Elsewhere/c.md'));
});
test('stale originals and keepers block all removal',async()=>{
  for(const path of [selection[0].keep,selection[0].remove]){
    const h=harness();await scan(h);h.files.get(path).content+='edited';
    await assert.rejects(remove(h),/changed/);assert.equal(h.trashed.length,0);
  }
});
test('annotation acknowledgement and fresh preview are required',async()=>{
  const h=harness();h.add(selection[0].remove,'\n## Personal notes\nImportant');await scan(h);
  await assert.rejects(remove(h),/extra notes/);assert.equal(h.trashed.length,0);
  await assert.rejects(h.manager.removeSelected({...settings,rootFolder:'Other'},selection,()=>false,()=>{}),/fresh/);
});
test('backup failure and cancellation preserve originals',async()=>{
  const h=harness();await scan(h);const create=h.vault.create;
  h.vault.create=async(p,c)=>{if(p.endsWith('.bak'))throw Error('Disk full');return create(p,c);};
  assert.equal((await remove(h)).failed,1);assert.equal(h.trashed.length,0);
  const other=harness();await scan(other);
  assert.equal((await other.manager.removeSelected(settings,selection,()=>true,()=>{})).cancelled,true);
  assert.equal(other.trashed.length,0);
});

test('auto-selection keeps the richest copy and removes clean duplicates without review', async () => {
  const a = note('a.md');
  const b = note('b.md');
  const c = note('c.md', words, {}, '\n## Personal notes\nRemember this');
  const result = await find([a, b, c]);
  assert.equal(result.groups.length, 1);
  const group = result.groups[0];
  assert.equal(defaultKeeper(group), c.path);
  assert.deepEqual(safeRemovals(group, c.path).sort(), [a.path, b.path].sort());
  assert.deepEqual(riskyRemovals(group, c.path), []);
  const selections = autoSelections(result.groups);
  assert.equal(selections.length, 2);
  assert.ok(selections.every(s => s.keep === c.path && !s.annotationsReviewed));
});

test('a clean copy beside an annotated keeper is safe to remove without review', async () => {
  const a = note('a.md');
  const b = note('b.md', words, {}, '\n## Personal notes\nRemember this');
  const result = await find([a, b]);
  const group = result.groups[0];
  assert.equal(defaultKeeper(group), b.path);
  assert.deepEqual(safeRemovals(group, b.path), [a.path]);
  assert.deepEqual(riskyRemovals(group, b.path), []);
});

test('a copy with content the keeper lacks needs review instead of auto-removal', async () => {
  const a = note('a.md');
  const b = note('b.md', words, {}, '\n## Personal notes\nRemember this');
  const result = await find([a, b]);
  const group = result.groups[0];
  assert.deepEqual(safeRemovals(group, a.path), []);
  assert.deepEqual(riskyRemovals(group, a.path), [b.path]);
});

test('customDifferences reports properties only in one copy', async () => {
  const a = note('a.md');
  const b = note('b.md', words, { tags: ['personal'], author: 'me' });
  const diffs = customDifferences(b, a);
  assert.deepEqual(Object.keys(diffs).sort(), ['author', 'tags']);
  assert.deepEqual(diffs.tags, { remove: ['personal'], keep: undefined });
});
