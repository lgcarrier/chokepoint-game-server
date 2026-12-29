// Package only the official multiplayer assets needed by the Sites match. Never
// copy a whole checkout, a server directory, installed maps or a user's data.
import {constants} from 'node:fs';
import {copyFile,lstat,mkdir,readFile,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {frimasAssets} from '../src/frimas-assets.mjs';
import {dist, MULTIPLAYER_MAPS, RESCUE_MAPS} from '../src/game.mjs';

const simulation=['frimas','frimas-world','human-combat','human-controllers'];
const notices=['THIRD_PARTY_NOTICES.md','vendor/three/LICENSE','rendering/smaa/LICENSE.txt'];

async function source(path) {
  if (!/^(?:[\w-]+\/)*[\w@.-]+$/.test(path) || path.includes('..') || path.endsWith('.cpmap'))
    throw Error('Invalid multiplayer asset path: '+path);
  const file=join(dist,path);
  if (!(await lstat(file)).isFile() || await realpath(file)!==file)
    throw Error('multiplayer asset must be a regular file without symlinks: '+path);
  return file;
}

export async function multiplayerCatalog() {
  const registry=JSON.parse(await readFile(await source('registry.json'),'utf8'));
  const worlds=await readFile(await source('maps/official/worlds.js'),'utf8');
  const data=JSON.parse(worlds.replace(/^export const worlds = /,'').replace(/;\s*$/,''));
  const maps=[], bounds={};
  for (const id of MULTIPLAYER_MAPS) {
    const map=registry.find(row=>row.id===id);
    const mission=map?.variants.find(row=>row.id==='defusal');
    if (!mission || map.package || !data[id]) throw Error('Missing official Defusal map '+id);
    // Keep Defusal first for existing links. Admit only the rescue variant
    // offered by this build, even on maps with additional solo missions.
    const rescue=RESCUE_MAPS.includes(id) && map.variants.find(row=>row.id==='hostage');
    maps.push({...map,variants:rescue ? [mission,rescue] : [mission]});
    bounds[id]=data[id];
  }
  return new Map([
    ['registry.json',JSON.stringify(maps)+'\n'],
    ['maps/official/worlds.js','export const worlds = '+JSON.stringify(bounds)+';\n'],
  ]);
}

export async function prepareSitesAssets(destination) {
  const directory=resolve(destination);
  const roster=JSON.parse(await readFile(await source('assets/vintage/roster.json'),'utf8'));
  if (roster.artRevision!=='whole-v2') throw Error('Rebuild the game with the C++++ operator roster');
  const filtered=await multiplayerCatalog();
  const paths=new Set(notices);
  for (const name of simulation) paths.add('engine/simulation/'+name+'.js');
  for (const url of frimasAssets()) {
    // /local belongs to the match client, which is built separately.
    // Every supported loadout now has its own complete set of four pages.
    if (!url.startsWith('/local/')) paths.add(url.slice(1));
  }

  // Fail if a release is already present. Only clean up an incomplete output
  // we created ourselves, leaving both checkouts and previous releases intact.
  await mkdir(directory);
  try {
    let bytes=0;
    for (const path of paths) {
      const target=join(directory,path);
      const file=await source(path);
      await mkdir(dirname(target),{recursive:true});
      if (filtered.has(path)) await writeFile(target,filtered.get(path),{flag:'wx'});
      else await copyFile(file,target,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);
      bytes+=(await stat(target)).size;
    }
    const start=await readFile(join(directory,'engine/start.js'),'utf8');
    const build=/window\.CPGameplayBuild\s*=\s*['"]([a-f0-9]{20})['"]/.exec(start)?.[1];
    if (!build) throw Error('Missing build ID. Run npm run build in chokepoint-game');
    return {directory,build,files:paths.size,bytes};
  } catch (error) {
    await rm(directory,{recursive:true,force:true});
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  if (process.argv.length!==3) throw Error('Usage: node tools/sites-assets.mjs <new-directory>');
  console.log(JSON.stringify(await prepareSitesAssets(process.argv[2])));
}
