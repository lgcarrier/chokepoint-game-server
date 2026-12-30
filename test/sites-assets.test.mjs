import assert from 'node:assert/strict';
import test from 'node:test';
import {tmpdir} from 'node:os';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {dist,MULTIPLAYER_MAPS} from '../src/game.mjs';
import {isFrimasAsset} from '../src/frimas-assets.mjs';
import {prepareSitesAssets} from '../tools/sites-assets.mjs';

test('Sites game fragment contains only multiplayer scenes and starts both presets on each map',async t=>{
  const scratch=await mkdtemp(join(tmpdir(),'frimas-sites-'));
  t.after(()=>rm(scratch,{recursive:true,force:true}));
  // Make the fragment importable from Node 22, independently of the developer checkout.
  await writeFile(join(scratch,'package.json'),'{"type":"module"}');
  const dir=join(scratch,'game');
  const output=await prepareSitesAssets(dir);
  await assert.rejects(prepareSitesAssets(dir),{code:'EEXIST'});
  const original=pathToFileURL(dist+'/');
  const ids=MULTIPLAYER_MAPS;
  const expected=(await readdir(original,{recursive:true})).filter(p=>isFrimasAsset('/'+p));
  expected.push('THIRD_PARTY_NOTICES.md','vendor/three/LICENSE','rendering/smaa/LICENSE.txt');
  for (const name of ['frimas','frimas-world','human-combat','human-controllers','interactive-worlds','layered-level'])
    expected.push('engine/simulation/'+name+'.js');
  const paths=[];
  let bytes=0;
  for (const entry of await readdir(dir,{recursive:true,withFileTypes:true})) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile());
    const file=join(entry.parentPath,entry.name);
    const path=file.slice(dir.length+1);
    assert.doesNotMatch(path,/(^|\/)\.|\.(?:cpmap|bin|log)$|^(?:local|src|public|tools|test|output|node_modules|assets\/ml)\//);
    if (path.startsWith('maps/') && (path.endsWith('/scene.js') || path.endsWith('-scene.js')))
      assert.ok(ids.some(id=>path==='maps/official/'+id+'/scene.js'),path);
    const data=await readFile(file);
    if (!['registry.json','maps/official/worlds.js'].includes(path))
      assert.ok(data.equals(await readFile(new URL(path,original))),path);
    bytes+=data.byteLength;
    paths.push(path);
  }
  assert.deepEqual(paths.sort(),expected.sort());
  assert.equal(output.files,paths.length);
  assert.equal(output.bytes,bytes);
  assert.match(output.build,/^[0-9a-f]{20}$/);
  const remaining=JSON.parse(await readFile(join(dir,'registry.json'),'utf8'));
  const registry=JSON.parse(await readFile(new URL('registry.json',original),'utf8'));
  const expectedLayouts=registry.filter(m=>!m.package).map(({id,variants})=>
    [id,['defusal','hostage'].filter(mode=>variants.some(v=>v.id===mode))]).filter(([,modes])=>modes.length);
  assert.deepEqual(remaining.map(m=>[m.id,m.variants.map(v=>v.id)]).sort(),expectedLayouts.sort());
  assert.equal(remaining.length,31);
  assert.equal(remaining.flatMap(m=>m.variants).length,55);
  const {worlds}=await import(pathToFileURL(join(dir,'maps/official/worlds.js')));
  assert.deepEqual(Object.keys(worlds),ids);
  const full=(await import(new URL('maps/official/worlds.js',original))).worlds;
  for (const id of ids) assert.deepEqual(worlds[id],full[id]);
  const {createFrimasSimulation}=await import(pathToFileURL(join(dir,'engine/simulation/frimas.js')));
  for (const {id:mapId,variants} of remaining) for (const {id:variant} of variants) for (const humans of [['OPS-0','OPS-1'],['OPS-0','MRC-1']]) {
    const sim=createFrimasSimulation({humans,mapId,variant});
    assert.equal(sim.state.objective.kind,variant);
    assert.equal(sim.mapId,mapId);
    for (let tick=0;tick<420;tick++) sim.step();
    assert.equal(sim.tick,420);
    assert.equal(sim.state.phase,'live');
    assert.equal(sim.state.players.length,10);
    assert.deepEqual(sim.state.players.filter(p=>p.human).map(p=>p.id).sort(),[...humans].sort());
  }
  t.diagnostic('Isolated multiplayer game '+output.build+' · '+output.files+' files, '+output.bytes+' bytes');
});
