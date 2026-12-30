// The browser and server must run one build. No copy of physics, map data,
// AI or combat rules lives in this repository.
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFile, realpath } from 'node:fs/promises';

const root = process.env.CHOKEPOINT_GAME_DIR || fileURLToPath(new URL('../../chokepoint-game',import.meta.url));
export const dist = await realpath(resolve(root,'dist')).catch(cause=>{
  throw new Error('Run npm run build in '+root+' before starting the server.',{cause});
});
// Pin the actual static build at process start, alongside the simulation.
const start=await readFile(join(dist,'engine/start.js'),'utf8');
export const gameBuild=/window\.CPGameplayBuild\s*=\s*['"]([a-f0-9]{20})['"]/.exec(start)?.[1];
if (!gameBuild) throw Error('Missing Chokepoint build ID. Rebuild the game before starting the server.');
export const protocol=7;
const simulation = pathToFileURL(join(dist,'engine/simulation/frimas.js'));
const engine=await import(simulation);
if (engine.FRIMAS_PROTOCOL!==protocol || typeof engine.supportsMultiplayerMission!=='function')
  throw Error('Incompatible game build. Rebuild the matching chokepoint-game checkout.');
export const {createFrimasSimulation,MULTIPLAYER_MAPS,MULTIPLAYER_DEFUSAL_MAPS:DEFUSAL_MAPS,
  MULTIPLAYER_RESCUE_MAPS:RESCUE_MAPS,supportsMultiplayerMission,TICK_RATE,MAX_REWIND_TICKS}=engine;
export const {actorCrosshairSpread}=await import(new URL('../combat/firearms.js',simulation));

// One catalog for the local lobby, guest invitation and Sites package. Fail
// before opening rooms if the simulation and the built registry disagree.
const registry=JSON.parse(await readFile(join(dist,'registry.json'),'utf8'));
export const multiplayerMaps=MULTIPLAYER_MAPS.map(id=>{
  const map=registry.find(row=>row.id===id);
  if (!map || map.package) throw Error('Missing official multiplayer map '+id);
  const variants=[];
  for (const mode of ['defusal','hostage']) {
    const mission=map.variants.find(row=>row.id===mode);
    if (!!mission!==supportsMultiplayerMission(id,mode))
      throw Error('Multiplayer layout mismatch for '+id+' / '+mode);
    if (mission) variants.push(mission);
  }
  if (!variants.length) throw Error('No multiplayer layout for '+id);
  return {...map,variants};
});
export const seed = 18;
export const modes = new Map([
  ['coop', ['OPS-0','OPS-1']],
  ['versus', ['OPS-0','MRC-1']],
]);
