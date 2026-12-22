// This module is served only by the local match host. It projects snapshots
// into the game's neutral spectator roster. It never creates a local player,
// ticks the rules, decides hits, or changes the authoritative input frame.
const clamp = x => Math.max(0, Math.min(1, x));
const lerp = (a, b, t) => a + (b - a) * t;
const angle = (a, b, t) => a + Math.atan2(Math.sin(b-a), Math.cos(b-a)) * t;

async function ready() {
  const deadline = performance.now() + 120_000;
  while (!window.__G?.matchQA?.manual || !window.__G.spectator?.active) {
    if (window.__fatal) throw Error(String(window.__fatal));
    if (performance.now() > deadline) throw Error('Frimas spectator did not start');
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

function updateScope(game, levels) {
  const scope = overlay('cp-scope');
  const weapon = document.querySelector('.spectator-weapon');
  // The spectator restores its base camera before each draw. Apply the native
  // horizontal-to-vertical scope conversion just before projection.
  game.render.addPrePass(() => {
    const target = game.spectator.target;
    const level = levels[target?.weapon]?.[target.scopeLevel - 1];
    const sniper = level && levels[target.weapon].length > 1;
    weapon.style.display = sniper ? 'none' : '';
    scope.hidden = !level;
    if (!level) return;
    game.camera.fov = 360 / Math.PI * Math.atan(.75 * Math.tan(level * Math.PI / 360));
    game.camera.updateProjectionMatrix();
    scope.dataset.kind = sniper ? 'sniper' : 'rifle';
    scope.toggleAttribute('data-moretti_twin_40-apex_338', target.weapon === 'apex_338');
    scope.toggleAttribute('data-painted-sniper', sniper && target.weapon !== 'apex_338');
  });
}

// Reuse the native projectile integrator only to animate props in flight.
// The server supplies actual bounces, explosions, damage and smoke lifetime.
function createEffects(game, createGrenadeSimulation, exposure) {
  const vec = p => new game.THREE.Vector3(p.x, p.y, p.z);
  const {moveProjectile} = createGrenadeSimulation({physics:game.physics});
  const props = new Map(), clouds = new Map();
  const smoke = overlay('cp-smoke-screen'), flash = overlay('cp-flash-screen');
  const flashes = exposure.envelope();
  const screen = (node, alpha) => {
    node.hidden = alpha <= 0;
    node.style.opacity = String(alpha);
  };

  function remove(id) {
    const prop = props.get(id)?.prop;
    if (!prop) return;
    prop.root.removeFromParent();
    prop.dispose();
    props.delete(id);
  }

  function reset() {
    for (const id of props.keys()) remove(id);
    for (const id of clouds.keys()) game.events.emit('equipment:smokeEnd', {id});
    clouds.clear();
    flashes.reset();
  }

  function ingest(event, now) {
    const {name, type, id, ownerId} = event;
    const position = event.position && vec(event.position);
    if (name === 'throw') {
      remove(id);
      const prop = game.vintageAssets.createWorldProp(type);
      prop.ready.catch(error => console.error('Grenade asset',error));
      prop.root.position.copy(position);
      game.scene.add(prop.root);
      // No projectile ID here. That disables synthetic bounce cues.
      props.set(id, {type, ownerId, prop, position, velocity:vec(event.velocity), bounces:0, time:now});
    } else if (name === 'bounce') {
      props.get(id)?.position.copy(position);
    } else if (name === 'detonate') {
      const thrown = id ?? [...props].find(([,p]) => p.ownerId === ownerId && p.type === type)?.[0];
      remove(thrown);
      if (type === 'frag_grenade') game.fx.explosion(position, 1.2, true);
      if (type === 'smoke_grenade') {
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
    } else if (name === 'smokeEnd') clouds.delete(id);
    game.events.emit('equipment:' + name, {...event, position});
  }

  function render(now, actor) {
    for (const [id,p] of props) {
      if (now - p.time > .5) {
        remove(id);
        continue;
      }
      while (p.time + 1/60 <= now + 1e-8) {
        moveProjectile(p, 1/60);
        p.time += 1/60;
      }
      p.prop.root.position.copy(p.position);
    }
    let density = 0;
    for (const [id,c] of clouds) {
      const age = now - c.start, left = c.duration - age;
      if (left <= 0) {
        clouds.delete(id);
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
  return {reset, ingest, render};
}

export async function createView() {
  const game = await ready();
  const {scopeLevels} = await import('/engine/combat/firearms.js');
  const {createGrenadeSimulation} = await import('/engine/simulation/equipment.js');
  const {FlashbangExposure} = await import('/engine/simulation/flashbang.js');
  const effects = createEffects(game, createGrenadeSimulation, FlashbangExposure);
  updateScope(game, scopeLevels);
  const spectator = window.__spectator;
  const state = game.matchRounds.state;
  const roster = new Map(state.players.map(p => [p.id, p]));
  let current, local, received, interval, fromTick, viewTick;
  const tracks = [];
  state.events = [];

  function apply(snapshot, seat) {
    const fresh = !current || current.round !== snapshot.round || snapshot.tick <= current.tick ||
      snapshot.tick - current.tick > 15 || current.status !== snapshot.status;
    if (fresh) {
      effects.reset();
      game.matchRounds.radio.reset();
      state.events.length = 0;
    }
    interval = fresh ? 0 : (snapshot.tick - current.tick) / 60;
    // Describe the interpolated scene actually displayed at input time.
    fromTick = fresh ? snapshot.tick : viewTick;
    if (fresh) viewTick = snapshot.tick;
    received = performance.now();
    current = snapshot;
    for (const key of ['phase','round','elapsed','roundElapsed','remaining','freezeRemaining','score','winner','reason']) {
      state[key] = snapshot[key];
    }
    state.objective = {kits:[], ...snapshot.objective};
    // Stable references avoid reallocating a Three.js prop every snapshot.
    state.drops = snapshot.drops.map(drop => state.drops.find(old => old.item === drop.item &&
      old.position.x === drop.position.x && old.position.y === drop.position.y &&
      old.position.z === drop.position.z && old.ammo?.silenced === drop.ammo?.silenced) ?? drop);
    tracks.length = 0;
    for (const player of snapshot.players) {
      const actor = roster.get(player.id);
      if (player.id!==seat && !fresh && player.alive && actor.alive) {
        tracks.push({actor, from:actor.position, yaw:actor.yaw, pitch:actor.pitch, to:player});
      }
      // The game reserves its "human" flag for a native browser controller.
      // All FPV and world actors here must follow the spectator path.
      const ammo = player.ammo ?? {[player.weapon]:{ammo:player.magazine ?? 0,reserve:0}};
      Object.assign(actor, player, {human:false, ammo, pitch:player.pitch ?? 0});
    }
    local = roster.get(seat);
    if (document.hidden) state.events.length = 0;
    else {
      for (const event of snapshot.events) {
        const origin = event.origin && new game.THREE.Vector3().copy(event.origin);
        state.events.push({...event, origin});
      }
      if (state.events.length > 256) state.events.splice(0, state.events.length - 256);
    }
    for (const event of snapshot.equipment) effects.ingest(event, snapshot.elapsed);
  }

  function render(dt, look, predicted) {
    if (!current || document.hidden) return;
    if (game.game.state === 'paused') game.game.resume();
    const progress = interval ? clamp((performance.now() - received) / (1000 * interval)) : 1;
    viewTick = lerp(fromTick,current.tick,progress);
    for (const {actor,from,yaw,pitch,to} of tracks) {
      const p = to.position;
      actor.position = {x:lerp(from.x,p.x,progress), y:lerp(from.y,p.y,progress), z:lerp(from.z,p.z,progress)};
      actor.yaw = angle(yaw,to.yaw,progress);
      actor.pitch = lerp(pitch,to.pitch ?? 0,progress);
    }
    if (local.alive && predicted) Object.assign(local,predicted);
    if (local.alive && look) {
      local.yaw = look.yaw ?? local.yaw;
      local.pitch = look.pitch ?? local.pitch;
    }
    if (game.spectator.side !== local.team) spectator.setSide(local.team);
    if (game.spectator.mode !== 'fpv') spectator.setMode('fpv');
    if (local.alive && game.spectator.target !== local) spectator.follow(local.id);
    const seconds = Math.max(.001, Math.min(.05, dt || 1/60));
    game.matchQA.step(seconds);
    game.matchRounds.radio.update(seconds);
    effects.render(state.elapsed, game.spectator.target);
  }

  return {apply,render,get viewTick() { return viewTick; }};
}
