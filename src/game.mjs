// The browser and server must run one build. No copy of physics, map data,
// AI or combat rules lives in this repository.
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { realpath } from 'node:fs/promises';

const root = process.env.CHOKEPOINT_GAME_DIR || fileURLToPath(new URL('../../chokepoint-game',import.meta.url));
export const dist = await realpath(resolve(root,'dist')).catch(cause=>{
  throw new Error('Run npm run build in '+root+' before starting the server.',{cause});
});
const simulation = pathToFileURL(join(dist,'engine/simulation/frimas.js'));
export const {createFrimasSimulation,TICK_RATE,MAX_REWIND_TICKS} = await import(simulation);
export const seed = 18;
export const modes = new Map([
  ['coop', ['OPS-0','OPS-1']],
  ['versus', ['OPS-0','MRC-1']],
]);
