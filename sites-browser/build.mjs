// Bundle the same scripted simulation and room implementation used by Node.
// Import this checkout's resolved build metadata, never a second copy of the map.
import {build} from 'esbuild';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {dist,gameBuild,modes,protocol,seed,RESCUE_MAPS} from '../src/game.mjs';

const dir=fileURLToPath(new URL('./',import.meta.url));
export async function buildBrowserHost() {
  const result=await build({
    absWorkingDir:dir,entryPoints:['worker.mjs'],bundle:true,write:false,
    format:'iife',platform:'browser',target:'es2022',minify:true,legalComments:'inline',
    plugins:[{
      name:'browser-room',
      setup(ctx) {
        ctx.onResolve({filter:/^node:crypto$/},()=>({path:join(dir,'random.mjs')}));
        ctx.onResolve({filter:/^\.\/game\.mjs$/},args=>{
          if (args.resolveDir===fileURLToPath(new URL('../src',import.meta.url)))
            return {path:'frimas',namespace:'browser-room'};
        });
        ctx.onLoad({filter:/.*/,namespace:'browser-room'},()=>({
          resolveDir:join(dist,'engine','simulation'),
          contents:`
            export {createFrimasSimulation,MULTIPLAYER_MAPS,TICK_RATE,MAX_REWIND_TICKS} from './frimas.js';
            export {actorCrosshairSpread} from '../combat/firearms.js';
            export const gameBuild=${JSON.stringify(gameBuild)},protocol=${protocol},seed=${seed};
            export const RESCUE_MAPS=${JSON.stringify(RESCUE_MAPS)};
            export const modes=new Map(${JSON.stringify([...modes])});
          `,
        }));
      },
    }],
    define:{__FRIMAS_PROTOCOL__:JSON.stringify(protocol),__FRIMAS_BUILD__:JSON.stringify(gameBuild)},
  });
  return {code:result.outputFiles[0].text,gameBuild,protocol};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {code}=await buildBrowserHost();
  await mkdir(join(dir,'output'),{recursive:true});
  await writeFile(join(dir,'output','frimas-worker.js'),code);
  console.log('Frimas worker',gameBuild,'protocol',protocol,Buffer.byteLength(code),'bytes');
}
