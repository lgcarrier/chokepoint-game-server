import {restrictView} from './fair-play.mjs';
import {actorCrosshairSpread} from './game.mjs';

// Trusted matches use the complete presentation roster. Fair play filters per seat.
// Never serialize the privileged game object, brains or per-player statistics.
function loadout(p,elapsed) {
  const {health,armor,helmet,hasDefusalKit,inventory,ammo,money,grenades,blindedUntil} = p;
  // Only the owner and admitted observers receive the angular preview.
  // Per-weapon accuracy and shot counters stay on the host.
  const crosshairSpread=actorCrosshairSpread(p,elapsed);
  return {health,armor,helmet,hasDefusalKit,inventory,ammo,money,grenades,blindedUntil,
    ...(Number.isFinite(crosshairSpread) && {crosshairSpread}),
    aiming:p.aiming,silencerUntil:p.silencerUntil};
}

function player(game,p,self,observedTeam,ownTeam) {
  const {id,team,human,alive,position,yaw,pitch,speed,crouching,crouchBlend,walking,onGround,
    weapon,kills,deaths,points,drawUntil,reload,muzzleUntil,cooldown,punch,scoped,scopeLevel} = p;
  const pose = {id,team,human,alive,position,yaw,pitch,speed,crouching,crouchBlend,walking,onGround,
    weapon,kills,deaths,points,drawUntil,reload,muzzleUntil,cooldown,punch,scoped,scopeLevel,
    presentationEyeHeight:game.eyeHeight(id),magazine:p.ammo[weapon]?.ammo};
  if (p.ammo[weapon]?.silenced) pose.silenced=true;
  if (id===self) return {...pose,movement:game.movementState(id),...loadout(p,game.state.elapsed),
    canBuy:game.canBuy?.(p.id),...game.refunds?.(p.id),cpBlindRemaining:p.cpBlindRemaining};
  if (team===ownTeam) pose.economy=game.economy?.(id);
  // Only a separately admitted, read-only viewer has an explicit null seat.
  if (self===null || (observedTeam && team===observedTeam)) {
    pose.observation=loadout(p,game.state.elapsed);
    // A bot keeps its gun selected while priming. Share only the item,
    // never the planned target or the bot's decision timer.
    if (p.primedGrenade) pose.observation.heldGrenade=p.primedGrenade.type;
  }
  return pose;
}

export function createJournal() {
  let last;
  const pending = [], smoke = new Map();
  function onEquipment(tick,name,e) {
    const {id,type,ownerId,position,velocity,surface,radius,duration} = e;
    const item = {tick,name,id,type,ownerId,position,velocity,surface,radius,duration};
    if (name==='smokeEnd') smoke.delete(id);
    if (name==='detonate' && type==='smoke_grenade') smoke.set(id,item);
    pending.push(item);
  }
  // One drain per broadcast, so both clients get the same event window.
  function drain(game) {
    const events = game.state.events;
    const recent = events.slice(last ? events.lastIndexOf(last)+1 : 0);
    last = events.at(-1);
    return {events:recent,equipment:pending.splice(0)};
  }
  function restore(game,hz) {
    const equipment = Array.from(smoke.values(),e=>({...e,age:(game.tick-e.tick)/hz}));
    return {events:[],equipment};
  }
  return {onEquipment,drain,restore};
}

const cues = new Set(['live','roundStart','roundEnd','matchEnd','shot','damage','death',
  'reload','reloadStage','reloaded','weaponDropped','weaponPickedUp','bombDropped','bombPickedUp',
  'planted','defused','bombExploded','plantStarted','defuseStarted','defuseKitPickedUp','sideswap','buy','refund','radio']);

export function snapshot(game,status,seat,ack,journal,fairPlay=false) {
  const {phase,round,elapsed,roundElapsed,remaining,freezeRemaining,score,winner,reason,
    objective,players,drops} = game.state;
  // Resolve from the current authoritative roster on every send. A seat ID
  // survives side changes, bot substitutions and the next round's respawn.
  const recipient=players.find(p=>p.id===seat);
  const observedTeam=status==='playing' && recipient?.human && recipient.alive===false ? recipient.team : null;
  const events = journal.events.filter(e=>cues.has(e.type) &&
    (!['buy','refund'].includes(e.type) || (seat!==null && e.player===seat)) &&
    (e.type!=='radio' || (recipient?.human && recipient.team===e.team)) &&
    (e.type!=='damage' || (seat!==null && (e.player===seat || e.attacker===seat)))
  ).map(({impactGroup,...cue})=>cue);
  const packet={
    type:'state',tick:game.tick,status,...(seat===null ? {} : {ack}),phase,round,elapsed,roundElapsed,remaining,
    freezeRemaining,score,winner,reason,objective,
    drops:drops.map(({item,position,owner})=>({item,position,owner})),
    players:players.map(p=>player(game,p,seat,observedTeam,recipient?.team)),events,equipment:journal.equipment,
  };
  return fairPlay ? restrictView(game,recipient,packet) : packet;
}
