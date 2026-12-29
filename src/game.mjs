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
if (engine.FRIMAS_PROTOCOL!==protocol || !Array.isArray(engine.MULTIPLAYER_MAPS)) throw Error('Incompatible game build. Rebuild the matching chokepoint-game checkout.');
export const {createFrimasSimulation,MULTIPLAYER_MAPS,TICK_RATE,MAX_REWIND_TICKS}=engine;
export const {actorCrosshairSpread}=await import(new URL('../combat/firearms.js',simulation));
// Ship only the rescue layouts present in this exact game build.
const registry=JSON.parse(await readFile(join(dist,'registry.json'),'utf8'));
export const RESCUE_MAPS=MULTIPLAYER_MAPS.filter(id=>engine.MULTIPLAYER_VARIANTS?.includes('hostage') &&
  registry.find(map=>map.id===id)?.variants.some(v=>v.id==='hostage'));
export const seed = 18;
export const modes = new Map([
  ['coop', ['OPS-0','OPS-1']],
  ['versus', ['OPS-0','MRC-1']],
]);
