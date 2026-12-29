import {MULTIPLAYER_MAPS,RESCUE_MAPS} from './game.mjs';

// Old links and handshakes omit the variant and remain Bomb Defusal.
export function supportsMission(mapId,variant='defusal') {
  return variant==='defusal' ? MULTIPLAYER_MAPS.includes(mapId) :
    variant==='hostage' && RESCUE_MAPS.includes(mapId);
}
