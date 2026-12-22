// Local rendering protocol. All ten poses are present, even through walls.
// Never serialize the privileged game object, brains or per-player statistics.
function player(game,p,self) {
  const {id,team,human,alive,position,yaw,pitch,speed,crouching,crouchBlend,walking,onGround,
    weapon,kills,deaths,points,drawUntil,reload,muzzleUntil,cooldown,punch,scoped,scopeLevel} = p;
  const pose = {id,team,human,alive,position,yaw,pitch,speed,crouching,crouchBlend,walking,onGround,
    weapon,kills,deaths,points,drawUntil,reload,muzzleUntil,cooldown,punch,scoped,scopeLevel,
    presentationEyeHeight:game.eyeHeight(id),magazine:p.ammo[weapon]?.ammo};
  if (id !== self) return pose;
  const {health,armor,helmet,hasDefusalKit,inventory,ammo,money,grenades,blindedUntil,cpBlindRemaining} = p;
  return {...pose,movement:game.movementState(id),health,armor,helmet,hasDefusalKit,inventory,ammo,money,grenades,blindedUntil,cpBlindRemaining};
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
  'planted','defused','bombExploded','plantStarted','defuseStarted','defuseKitPickedUp','sideswap','buy']);

export function snapshot(game,status,seat,ack,journal) {
  const {phase,round,elapsed,roundElapsed,remaining,freezeRemaining,score,winner,reason,
    objective,players,drops} = game.state;
  const events = journal.events.filter(e=>cues.has(e.type) &&
    (e.type!=='buy' || e.player===seat) &&
    (e.type!=='damage' || e.player===seat || e.attacker===seat)
  ).map(({impactGroup,...cue})=>cue);
  return {
    type:'state',tick:game.tick,status,ack,phase,round,elapsed,roundElapsed,remaining,
    freezeRemaining,score,winner,reason,objective,
    drops:drops.map(({item,position,owner})=>({item,position,owner})),
    players:players.map(p=>player(game,p,seat)),events,equipment:journal.equipment,
  };
}
