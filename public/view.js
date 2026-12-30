// This module is served only by the local match host. It projects snapshots
// into the game's neutral spectator roster. It never creates a local player,
// ticks the rules, decides hits, or changes the authoritative input frame.
import {createObserver} from './observer.js';

const clamp = (x, lo=0, hi=1) => Math.max(lo, Math.min(hi, x));
const lerp = (a, b, t) => a + (b - a) * t;
const angle = (a, b, t) => a + Math.atan2(Math.sin(b-a), Math.cos(b-a)) * t;

async function ready() {
  const deadline = performance.now() + 120_000;
  while (!window.__G?.matchQA?.manual || !window.__G.spectator?.active) {
    if (window.__fatal) throw Error(String(window.__fatal));
    if (performance.now() > deadline) throw Error('Match spectator did not start');
    await new Promise(requestAnimationFrame);
  }
  const game = window.__G;
  if (!game.matchRounds.useSnapshotView) {
    throw Error('Rebuild chokepoint-game with the local snapshot adapter');
  }
  game.matchRounds.useSnapshotView();
  window.__spectator.setHUD(false);
  window.__spectator.setMode('fpv');
  return game;
}

function overlay(className) {
  const node = document.createElement('div');
  node.className = className;
  node.dataset.spectatorWorld = '';
  node.hidden = true;
  document.body.append(node);
  return node;
}

// Sight motion is predicted for the owning player. Firing and equipment
// changes always follow the match clock and the server's magazine.
export function createWeaponView(game,rules) {
  const {scopeLevels,isSniper,requiresAimedScope,suppressorDuration,aimWeight,stepAim,aimFov,aimSensitivity,
    sightLookScale,showHipCrosshair,scopeFov,scopeZoomLabel}=rules;
  // The engine reads the saved FOV before admission. Keep the live value
  // through camera switches, round resets and transitions out of a scope.
  const {settings}=game.game.menus;
  const motion={aim:0,lowering:false,silencerProgress:null,shotAge:Infinity};
  let subject,weapon,linear=0,fov=settings.fov,temporary,scopeLevel=0;
  const scope = overlay('cp-scope');
  const label = document.createElement('span');
  scope.append(label);
  const canvas = document.querySelector('.spectator-weapon');

  function reset() {
    if (subject) delete subject.networkWeapon;
    subject=weapon=temporary=undefined;
    linear=motion.aim=scopeLevel=0;
    fov=settings.fov;
    motion.silencerProgress=null;
  }

  function intent(input,me,state,right,modePress) {
    const id=me.weapon;
    const stab=id==='combat_knife';
    const scoped=isSniper(id);
    const ads=right && !stab && !scoped;
    input.secondary=right && (stab || scoped) ||
      modePress && !stab && (!requiresAimedScope(id) || (ads && motion.aim>=.95));
    if (typeof me.aiming==='boolean') {
      input.ads=ads;
      return;
    }
    // Rooms opened before ADS support reject unknown fields. On these
    // hosts only, preview T locally until the authoritative magazine flips.
    if (temporary && (input.interact || input.drop || input.grenade)) temporary=undefined;
    const duration=suppressorDuration(id);
    if (duration && modePress && !temporary && !me.reload && !(me.drawUntil>state.elapsed) &&
        !input.interact && !input.grenade && !input.drop && ['live','planted'].includes(state.phase)) {
      temporary={until:state.elapsed+duration, suppressed:!!me.ammo[id]?.silenced};
    }
  }

  function update(actor,state,dt,now,localAim) {
    if (!actor) { if (subject) reset(); else fov=settings.fov; return; }
    if (subject!==actor || weapon!==actor.weapon) {
      reset();
      subject=actor;
      weapon=actor.weapon;
    }
    const kit=actor.observation ?? actor;
    const duration=suppressorDuration(weapon);
    if (temporary && (temporary.suppressed!==!!actor.ammo[weapon]?.silenced ||
        state.elapsed>=temporary.until+.25 || actor.reload || state.phase==='roundEnd')) temporary=undefined;
    const until=kit.silencerUntil ?? temporary?.until;
    motion.silencerProgress=duration && until ? clamp(1-(until-now)/duration) : null;
    const held=localAim ?? kit.aiming;
    const ready=actor.alive && actor.ammo[weapon] &&
      !actor.reload && !actor.networkEquipment && !actor.primedGrenade &&
      !(actor.drawUntil>state.elapsed) && motion.silencerProgress==null &&
      state.objective.actor!==actor.id && state.phase!=='roundEnd';
    // Draw the reticle, choose the FOV and scale input from the same valid
    // scope. A viewer joining an already aimed rifle sees its raised sights.
    const requested=actor.scopeLevel || (actor.scoped ? 1 : 0);
    scopeLevel=ready && scopeLevels[weapon]?.[requested-1] ? requested : 0;
    const next=scopeLevel && requiresAimedScope(weapon) ? 1 : stepAim(linear,ready && held && !isSniper(weapon),dt);
    motion.lowering=next<linear;
    linear=next;
    motion.aim=aimWeight(linear);
    motion.shotAge=actor.networkShot?.weapon===weapon ? Math.max(0,now-actor.networkShot.time) : Infinity;
    actor.networkWeapon=motion;
    const target=lerp(settings.fov,aimFov,motion.aim);
    const rate=motion.aim>.02 && motion.aim<.98 ? 30 : 7;
    fov=lerp(target,fov,Math.exp(-rate*dt));
    if (Math.abs(fov-target)<.01) fov=target;
  }

  // The native observer restores its base camera on each draw. Apply the
  // same eased FOV as solo before projection, with optics taking precedence.
  game.render.addPrePass(()=>{
    const optical=scopeFov(weapon,scopeLevel);
    const sniper=!!optical && isSniper(weapon);
    const display=sniper ? 'none' : '';
    if (canvas.style.display!==display) canvas.style.display=display;
    if (scope.hidden!==!optical) scope.hidden=!optical;
    const degrees=optical ?? fov;
    if (game.render.post) game.render.post.ads=motion.aim;
    if (game.camera.fov!==degrees) {
      game.camera.fov=degrees;
      game.camera.updateProjectionMatrix();
    }
    if (!optical) return;
    const zoom=scopeZoomLabel(settings.fov,degrees);
    if (label.textContent!==zoom) label.textContent=zoom;
    const kind=sniper ? 'sniper' : 'rifle';
    if (scope.dataset.kind!==kind) scope.dataset.kind=kind;
    scope.toggleAttribute('data-moretti_twin_40-apex_338',weapon==='apex_338');
    scope.toggleAttribute('data-painted-sniper',sniper && weapon!=='apex_338');
  });
  return {reset,intent,update,
    get showCrosshair(){ return showHipCrosshair(motion.aim,scopeLevel); },
    get switching(){ return motion.silencerProgress!=null; },
    get sensitivity(){
      return sightLookScale(weapon,scopeLevel,lerp(1,aimSensitivity,motion.aim));
    },
  };
}

// Keep one render object per physical drop, including two identical guns
// dropped at the very same position. Never mutate the host's packet.
export function reconcileDrops(previous,drops) {
  const available=previous.slice();
  return drops.map(drop=>{
    const i=available.findIndex(old=>old.item===drop.item && old.owner===drop.owner &&
      old.position.x===drop.position.x && old.position.y===drop.position.y &&
      old.position.z===drop.position.z && !!old.ammo?.silenced===!!drop.ammo?.silenced);
    return i<0 ? drop : available.splice(i,1)[0];
  });
}

// The host owns bounces and detonations. Move a private copy between
// snapshots only, using the game's own projectile integrator. A reconnect
// or newly visible grenade needs no earlier throw event or owner pose.
export function createProjectileView(game, moveProjectile) {
  const props=new Map();
  function remove(id) {
    const p=props.get(id);
    if (!p) return;
    p.prop.root.removeFromParent();
    p.prop.dispose();
    props.delete(id);
  }
  function reset() {
    for (const id of props.keys()) remove(id);
  }
  function draw(p,dt) {
    if (p.prop.updateFlight) p.prop.updateFlight(p,dt);
    else p.prop.root.position.copy(p.position);
  }
  function place({id,type,position,velocity,bounces=0},now,settled=false) {
    let p=props.get(id);
    if (!p || p.type!==type) {
      if (p) remove(id);
      const prop=game.vintageAssets.groundWeapons?.createProjectile(type) ?? game.vintageAssets.createWorldProp(type);
      prop.ready.catch(error=>console.error('Grenade asset',error));
      game.scene.add(prop.root);
      // No projectile ID here. That disables synthetic bounce cues.
      p={type,prop,position:new game.THREE.Vector3(),velocity:new game.THREE.Vector3(),time:now};
      props.set(id,p);
    }
    p.settled=settled;
    p.position.copy(position);
    p.velocity.copy(velocity);
    p.bounces=bounces;
    draw(p,Math.max(0,now-p.time));
    p.time=now;
  }
  // Protocol 7 hosts from before pose snapshots sent only equipment cues.
  // Never use this path for a filtered (even empty) list of visible poses.
  function legacyCue(event,now) {
    const {name,id,type,ownerId}=event;
    if (name==='throw') {
      place(event,now);
      props.get(id).ownerId=ownerId;
    } else if (name==='bounce') props.get(id)?.position.copy(event.position);
    else if (name==='detonate' && type!=='smoke_grenade') {
      remove(id ?? [...props].find(([,p])=>p.type===type && p.ownerId===ownerId)?.[0]);
    }
  }
  function sync(rows,now) {
    for (const [id,p] of props) if (!p.settled && !rows.some(row=>row.id===id)) remove(id);
    for (const row of rows) place(row,now);
  }
  function settle(id,position,now) {
    place({id,type:'smoke_grenade',position,velocity:{x:0,y:0,z:0},bounces:1},now,true);
  }
  function advance(now) {
    for (const p of props.values()) {
      if (p.settled) continue;
      while (p.time+1/60<=now+1e-8) {
        moveProjectile(p,1/60);
        draw(p,1/60);
        p.time+=1/60;
      }
    }
  }
  return {sync,settle,remove,advance,reset,legacyCue};
}

function createEffects(game, createGrenadeSimulation, exposure) {
  const vec = p => new game.THREE.Vector3(p.x, p.y, p.z);
  const {moveProjectile,clouds:smokeVolumes,occludes} = createGrenadeSimulation({physics:game.physics});
  const flights=createProjectileView(game,moveProjectile);
  const clouds=new Map();
  const smoke = overlay('cp-smoke-screen'), flash = overlay('cp-flash-screen');
  const flashes = exposure.envelope();
  const screen = (node, alpha) => {
    node.hidden = alpha <= 0;
    node.style.opacity = String(alpha);
  };

  function reset() {
    flights.reset();
    for (const id of clouds.keys()) game.events.emit('equipment:smokeEnd', {id});
    clouds.clear();
    smokeVolumes.length=0;
    flashes.reset();
  }

  function ingest(event, now) {
    const {name, type, id} = event;
    const position = event.position && vec(event.position);
    if (name === 'detonate') {
      if (type === 'frag_grenade') game.fx.explosion(position, 1.2, true);
      if (type === 'smoke_grenade') {
        flights.settle(id,position,now);
        clouds.set(id, {position, start:now - (event.age ?? 0), duration:event.duration, radius:event.radius, next:now});
        if (event.age > 0) return;
      }
      if (type === 'stun_grenade') {
        const forward = game.camera.getWorldDirection(new game.THREE.Vector3());
        const sample = exposure.sample(position, game.camera.position, forward,
          (from,to) => game.physics.lineOfSight(from,to));
        const dominant = flashes.add(sample, now);
        event = {...event, exposure:sample, dominant};
      }
    } else if (name === 'smokeEnd') {
      clouds.delete(id);
      flights.remove(id);
    }
    game.events.emit('equipment:' + name, {...event, position});
  }

  function render(now, actor) {
    let density = 0;
    smokeVolumes.length=0;
    for (const [id,c] of clouds) {
      const age = now - c.start, left = c.duration - age;
      if (left <= 0) {
        clouds.delete(id);
        flights.remove(id);
        game.events.emit('equipment:smokeEnd', {id});
        continue;
      }
      if (now >= c.next && left > 2.5) {
        const vent = c.position.clone();
        vent.y += .09;
        const vel = new game.THREE.Vector3(Math.cos(age*7.3), .35, Math.sin(age*7.3));
        game.fx.smoke(vent, {size:.48,life:.85,count:3,alpha:.84,rise:.5,vel,color:0xbabbb6});
        game.fx.smoke(vent, {size:1.9,life:2.4,count:2,alpha:.47,rise:.42,vel:vel.multiplyScalar(2),color:0xbabbb6});
        c.next = now + .12;
      }
      // Use the grenade simulation's sight test for the same smoke that
      // the guest is seeing, including clouds restored after reconnect.
      if (!c.center) c.center=vec(c.position).add(new game.THREE.Vector3(0,.85,0));
      smokeVolumes.push({position:c.center,radius:c.radius,age});
      const radius = c.radius * clamp(age / 1.2);
      const {x,y,z} = game.camera.position;
      const distance = Math.hypot(c.position.x-x, c.position.y+.85-y, c.position.z-z);
      if (distance < radius) density = Math.max(density, .78 * (1-distance/radius)**.55 * clamp(left/3));
    }
    screen(smoke, density);
    // Restore impairment even if a reconnect missed the initial flash.
    const impairment = Math.max(0, (actor?.blindedUntil ?? 0) - now);
    screen(flash, Math.max(flashes.opacity(now), clamp(impairment/12)));
  }
  return {reset, ingest, render, occludes, flights};
}

// Interpolate only known poses. The render tick sent with each input must
// describe the scene the player last saw, including on a burst of snapshots.
export function createRemoteMotion(tuckHeight) {
  const tracks=new Map();
  const ticksPerMs=60/1000;
  let tick, arrival, lastDraw, viewTick, fromTick, duration, start, jitter=0;

  function begin(next,now,fresh) {
    const gap=next-tick;
    if (fresh || tick===undefined || gap<=0 || next-viewTick>15) {
      tracks.clear();
      fromTick=viewTick=next;
      duration=jitter=0;
      lastDraw=now;
    } else {
      // Estimate arrival jitter in simulation ticks. A small reserve (up
      // to two ticks) helps cover late packets. Do not accumulate delay or
      // accelerate a whole burst into one 50 ms snapshot interval.
      const deviation=Math.abs((now-arrival)*ticksPerMs-gap);
      jitter+=.25*(Math.min(3,deviation)-jitter);
      const target=Math.max(gap,3+Math.min(2,jitter));
      const span=next-viewTick;
      const rate=clamp(1+(span-target)/5,.5,1.4);
      fromTick=viewTick;
      start=lastDraw;
      duration=span/(rate*ticksPerMs);
    }
    tick=next;
    arrival=now;
  }

  // Call before assigning the received pose to the stable renderer actor.
  function track(actor,player) {
    if (!duration || !actor.alive || !actor.position || !player?.alive || player.hidden) {
      tracks.delete(actor);
      return;
    }
    let path=tracks.get(actor);
    if (!path || path.drawn) {
      path={
        from:actor.position,eyeY:actor.position.y+actor.presentationEyeHeight,
        yaw:actor.yaw,pitch:actor.pitch,
        airborne:actor.networkHuman && !actor.onGround,crouching:actor.crouching,
        operatorRow:actor.operatorRow,weapon:actor.weapon,silenced:!!actor.ammo?.[actor.weapon]?.silenced,
      };
      tracks.set(actor,path);
    }
    // A second snapshot before a draw replaces only the destination. Keep
    // the last displayed feet, eye and stance together as the source.
    path.drawn=false;
    path.to=player;
    path.tuck=path.airborne && player.human && !player.onGround
      ? (Number(player.crouching)-Number(path.crouching))*tuckHeight : 0;
  }

  function draw(now) {
    lastDraw=now;
    const progress=duration ? clamp((now-start)/duration) : 1;
    viewTick=lerp(fromTick,tick,progress);
    for (const [actor,path] of tracks) {
      const {from,tuck,eyeY,yaw,pitch,to}=path;
      const p=to.position;
      actor.position={x:lerp(from.x,p.x,progress),y:lerp(from.y+tuck,p.y,progress),z:lerp(from.z,p.z,progress)};
      // Midair tuck moves the feet instantly. Interpolate the underlying
      // jump and the observer's eye in world space separately.
      if (to.human) actor.presentationEyeHeight=lerp(eyeY,p.y+to.presentationEyeHeight,progress)-actor.position.y;
      actor.yaw=angle(yaw,to.yaw,progress);
      actor.pitch=lerp(pitch,to.pitch ?? 0,progress);
      // Discrete frames follow the nearer sample. Stance and held-item
      // switches take effect immediately, like the tuck and weapon above.
      const same=path.crouching===to.crouching && path.weapon===to.weapon && path.silenced===!!to.silenced;
      actor.operatorRow=progress<.5 && same && Number.isInteger(path.operatorRow) && Number.isInteger(to.operatorRow)
        ? path.operatorRow : to.operatorRow;
      path.drawn=true;
    }
  }

  return {begin,track,draw,get viewTick(){return viewTick;}};
}

// The renderer preloads ten operator objects. Its sprite, shadow and sight
// records keep those references even when the host starts a smaller match.
// Removing a row alone would leave a live, visible operator at its spawn.
function hideActor(actor) {
  Object.assign(actor,{human:false,networkHuman:false,alive:false,position:null,
    observation:undefined,operatorRow:undefined,weapon:null,ammo:{},crosshairSpread:undefined,networkShot:undefined,networkEquipment:null,primedGrenade:null});
}

export function createSnapshotRoster(state,remote,nickname,operator) {
  const pool=new Map(state.players.map(actor=>[actor.id,actor]));
  const roster=new Map(pool);
  // Keep controller flags separate. Otherwise the native game would
  // treat a network actor as its own first-person controller.
  const radarPlayers=new Map(state.players.map(actor=>[actor.id,Object.create(actor)]));
  const radarState=Object.create(state);
  radarState.players=Array.from(radarPlayers.values());
  function select(players) {
    if (players.length===state.players.length && players.every((p,i)=>p.id===state.players[i].id)) return false;
    const ids=new Set(players.map(p=>p.id));
    if (!ids.size || ids.size!==players.length || players.some(p=>!pool.has(p.id)))
      throw Error('Unexpected match roster');
    for (const [id,actor] of roster) if (!ids.has(id)) hideActor(actor);
    roster.clear();
    for (const id of ids) roster.set(id,pool.get(id));
    state.players=Array.from(roster.values());
    radarState.players=Array.from(ids,id=>radarPlayers.get(id));
    return true;
  }
  function sync(snapshot,seat,received,reset) {
    const fresh=select(snapshot.players) || reset;
    remote.begin(snapshot.tick,received,fresh);
    for (const player of snapshot.players) {
      const actor = roster.get(player.id);
      actor.name=player.human ? nickname?.(player.id) || player.id : player.id;
      radarPlayers.get(player.id).human=player.human;
      remote.track(actor,player.id===seat ? null : player);
      // Scoreboard-only rows have no usable pose. Discard the last render
      // state so a reveal can never interpolate across the hidden interval.
      if (player.hidden) {
        actor.team=player.team;
        hideActor(actor);
        continue;
      }
      // The game reserves its "human" flag for a native browser controller.
      // All FPV and world actors here must follow the spectator path.
      if (fresh || actor.weapon!==player.weapon) actor.networkShot=undefined;
      const ammo = player.ammo ?? player.observation?.ammo ?? {[player.weapon]:{ammo:player.magazine ?? 0,reserve:0,silenced:!!player.silenced}};
      const held=player.movement?.heldGrenade ?? player.observation?.heldGrenade;
      Object.assign(actor,player,{human:false,networkHuman:player.human,ammo,
        primedGrenade:held ? {type:held} : null,
        operatorRow:player.operatorRow,scopeLevel:player.scopeLevel,
        crosshairSpread:player.crosshairSpread ?? player.observation?.crosshairSpread,
        observation:player.observation,pitch:player.pitch ?? 0});
      // Uniforms travel in the lobby, independent of the gameplay snapshots.
      if (operator) actor.skin=operator(player.id,player.team);
    }
    return fresh;
  }
  return {roster,radarPlayers,radarState,sync};
}

// Revisions are local to a recipient and only arrive during buy time. A
// completed decode still needs one draw, including the current spectator
// camera. Never confirm a superseded roster or await anything on a live frame.
export function createRoundPreparation(prepare,confirm) {
  let current;
  function update(snapshot,reset) {
    const id=snapshot.assetRevision;
    if (snapshot.status!=='playing' || snapshot.phase!=='freeze' || !id) {
      current=undefined;
    } else if (reset || !current || current.id!==id || current.round!==snapshot.round) {
      current={id,round:snapshot.round,attempts:0,next:0};
    }
  }
  function drew(snapshot,now) {
    const task=current;
    if (!task || task.loading || now<task.next) return;
    if (task.loaded) {
      // Repeat only if the host still advertises this revision after an
      // acknowledgement was lost during a Direct / relay transition.
      task.next=now+1000;
      confirm({type:'assets',revision:task.id});
      return;
    }
    if (task.attempts>=3) return;
    task.loading=true;
    task.attempts++;
    prepare(snapshot).then(ok=>{task.loaded=ok;},()=>{}).finally(()=>{
      task.loading=false;
      if (!task.loaded) task.next=performance.now()+500*task.attempts;
    });
  }
  return {update,drew,reset(){current=undefined;}};
}

export async function createView(playing,config,menuOpen,nickname,operator,sendControl,localProgress) {
  const game = await ready();
  const { VintageAssets } = await import('/engine/sprites/atlas.js');
  const { createNetworkGear } = await import('/engine/sprites/network-gear.js');
  const rules = await import('/engine/combat/firearms.js');
  const {createGrenadeSimulation} = await import('/engine/simulation/equipment.js');
  const {FlashbangExposure} = await import('/engine/simulation/flashbang.js');
  const effects = createEffects(game, createGrenadeSimulation, FlashbangExposure);
  const weaponView=createWeaponView(game,rules);
  const observer=createObserver(playing,game,window.__spectator,nickname);
  const state = game.matchRounds.state;
  const remote=createRemoteMotion(window.CZ.movement.tuck);
  const {roster,radarPlayers,radarState,sync}=createSnapshotRoster(state,remote,nickname,operator);
  // Network seats use the spectator camera. Its visible loadout belongs
  // to this recipient, including any restricted view of the other team.
  const gear = game.networkGear = createNetworkGear(game.THREE, VintageAssets, {
    limited:navigator.deviceMemory <= 4 || game.quality.name==='low',
    skinFor:id=>roster.get(id)?.skin,
  });
  window.addEventListener('pagehide',()=>gear.dispose(),{once:true});
  let startup,download;
  const preparation=createRoundPreparation(async snapshot=>{
    const [actors,kit,opening]=await Promise.all([
      game.matchRounds.prepareSnapshotActors(snapshot),
      gear.prepare(),
      startup,
      window.__spectator.ready(),
      game.audio?.ready,game.matchRounds.radio?.ready,
    ]);
    return actors && kit && opening!==false;
  },sendControl);
  let current, local, received, interval;
  const {createTacticalRadar}=await import('/engine/radar.js');
  const feedback=window.CZ.createSpectatorFeedback(playing,game.camera);
  const match={state,config,getPlayer:id=>roster.get(id)};
  const rounds={
    state:radarState,
    get human(){ return current?.status==='playing' && local?.alive ? radarPlayers.get(local.id) : null; },
    get modalOpen(){ return menuOpen(); },
    get canMove(){ return state.phase==='live' || state.phase==='planted'; },
  };
  const eye=actor=>actor.presentationEyeHeight;
  function visible(observer,target,inView) {
    // The raycaster compares the actual roster objects by identity.
    const from=new game.THREE.Vector3().copy(observer.position);
    from.y+=eye(observer);
    return game.matchRounds.visiblePoint(roster.get(observer.id),roster.get(target.id),
      point=>inView(point) && !effects.occludes(from,point));
  }
  const radar=createTacticalRadar(game,rounds,{
    crates:game.level.crates, sites:game.level.layout.sites,
  },visible,eye);
  playing.querySelector('.match-navigation').prepend(radar.element);
  state.events = [];

  function apply(snapshot, seat, reset=false) {
    received=performance.now();
    const fresh=sync(snapshot,seat,received,reset || !current || current.round!==snapshot.round ||
      snapshot.tick<=current.tick || snapshot.tick-current.tick>15 || current.status!==snapshot.status);
    if (fresh) {
      effects.reset();
      radar.reset();
      feedback.reset();
      weaponView.reset();
      game.matchRounds.radio.reset();
      state.events.length = 0;
    }
    interval = fresh ? 0 : (snapshot.tick - current.tick) / 60;
    current = snapshot;
    for (const key of ['phase','round','elapsed','roundElapsed','remaining','freezeRemaining','score','winner','reason']) {
      state[key] = snapshot[key];
    }
    // Civilian meshes hold their actor reference for the entire round.
    // Keep the received packet immutable, including its authoritative pose.
    const objective=snapshot.objective;
    if (objective.kind==='hostage') {
      const actors=state.objective.hostages;
      for (const [index,h] of objective.hostages.entries()) {
        Object.assign(actors[index],h,{hidden:!!h.hidden});
      }
      state.objective={...objective,hostages:actors};
    } else state.objective = {kits:[], ...objective};
    state.drops = reconcileDrops(fresh ? [] : state.drops,snapshot.drops);
    local = roster.get(seat);
    if (seat!==null && !local) throw Error('Missing assigned seat');
    game.matchRounds.snapshotMarkers?.(snapshot.status==='playing' ? local : null);
    observer.sync(snapshot,local);
    // Standalone hosts have no interactive lobby. Only start here when we
    // know the assigned seat. A reconnect in combat must never start a pack.
    if (!operator && local && !download && snapshot.round===1 && snapshot.phase==='freeze') {
      download=new AbortController();
      startup=game.vintageAssets.prepareMatch(local.skin,local.team,localProgress,download.signal)
        .catch(()=>false).finally(()=>localProgress?.());
    }
    if (startup && snapshot.phase!=='freeze') {
      download.abort();
      startup=undefined;
    }
    gear.update(snapshot,seat,game.spectator.target?.id);
    preparation.update(snapshot,reset);
    game.matchRounds.snapshotCues?.(snapshot,fresh);
    if (document.hidden) state.events.length = 0;
    else {
      for (const event of snapshot.events) {
        if (event.player && !roster.get(event.player)?.position) continue;
        if (event.type==='damage' && event.player===seat) feedback.damage(match,event);
        if (event.type==='shot' && roster.has(event.player)) {
          roster.get(event.player).networkShot={weapon:event.weapon,time:event.time};
        }
        const origin = event.origin && new game.THREE.Vector3().copy(event.origin);
        state.events.push({...event, origin});
      }
      if (state.events.length > 256) state.events.splice(0, state.events.length - 256);
    }
    for (const event of snapshot.equipment) {
      if (!snapshot.projectiles) effects.flights.legacyCue(event,snapshot.elapsed);
      effects.ingest(event,snapshot.elapsed);
    }
    if (snapshot.projectiles) effects.flights.sync(snapshot.projectiles,snapshot.elapsed);
  }

  function render(dt, look, predicted, aimHeld) {
    if (!current || document.hidden) return;
    if (game.game.state === 'paused') game.game.resume();
    const clock=performance.now();
    const progress = interval ? clamp((clock - received) / (1000 * interval)) : 1;
    remote.draw(clock);
    if (local?.alive && predicted) Object.assign(local,predicted);
    if (local?.alive && look) {
      local.yaw = look.yaw ?? local.yaw;
      local.pitch = look.pitch ?? local.pitch;
    }
    const seconds = Math.max(.001, Math.min(.05, dt || 1/60));
    const fpv=game.spectator.mode==='fpv' ? game.spectator.target : null;
    const now=state.elapsed+progress*interval;
    const focused=current.status==='playing' && fpv && state.phase!=='roundEnd' && !menuOpen();
    weaponView.update(focused ? fpv : null,state,dt,now,fpv===local ? aimHeld : undefined);
    game.render.suspendAdaptation=current.status!=='playing' || !!menuOpen();
    effects.flights.advance(now);
    game.matchQA.step(seconds);
    if (state.phase==='freeze') preparation.drew(current,clock);
    game.matchRounds.radio.update(seconds);
    effects.render(state.elapsed,fpv?.observation ?? fpv);
    radar.update(seconds);
    feedback.update(match,focused ? fpv : null,weaponView.showCrosshair);
  }

  return {apply,render,radar,observer,weaponView,menus:game.game.menus,
    resetPreparation:preparation.reset,
    prepareMatch:(...args)=>game.vintageAssets.prepareMatch(...args),
    get quality(){return game.quality.name;},get viewTick(){return remote.viewTick;}};
}
