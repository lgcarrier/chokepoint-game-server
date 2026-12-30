// The same broadcast is projected separately for each seat. Never annotate
// shared game objects, drops or the room's event journal.
export function restrictView(game,recipient,packet) {
  if (!recipient?.human) throw Error('Fair play requires an assigned player');
  const {team}=recipient;
  const attackers=team==='MRC';
  // After elimination any surviving teammate can be followed. The camera
  // cannot see through walls from the dead player's old position.
  const eyes=recipient.alive ? [recipient] : packet.players.filter(p=>p.team===team && p.alive);
  const exposed=point=>!!point && eyes.some(p=>game.canSeePoint(p.id,point));
  const known=new Set();
  const players=packet.players.map(p=>{
    if (p.team===team || (p.alive ? eyes.some(eye=>game.canSee(eye.id,p.id)) : exposed(p.position))) {
      known.add(p.id);
      return p;
    }
    // Keep the public roster and scoreboard stable when a player leaves view.
    // No velocity, weapon, reload, camera, stance or last-known location.
    const {id,team:side,human,alive,kills,deaths,points}=p;
    return {id,team:side,human,alive,kills,deaths,points,hidden:true};
  });

  // Attackers know their own C4. Defenders learn its exact location on
  // optical contact, including while looking at the brick through a teammate.
  const o=packet.objective;
  const planted=o.planted && (attackers || o.resolution==='exploded' || exposed(o.position));
  const dropped=o.dropped && (attackers || exposed(o.dropped));
  const working=known.has(o.actor);
  // OPS need their objective markers. A hidden hostage must not reveal
  // the positions or IDs of the escorting team to the defenders.
  const objective=o.kind==='hostage' ? {...o,hostages:o.hostages.map(h=>{
    if (!attackers) return h;
    if (!eyes.some(eye=>game.canSee(eye.id,h.id)) && !exposed(h.position))
      return {id:h.id,skin:h.skin,position:null,rescued:h.rescued,hidden:true};
    return {...h,actor:known.has(h.actor) ? h.actor : null,leader:known.has(h.leader) ? h.leader : null,
      fearLeader:known.has(h.fearLeader) ? h.fearLeader : null};
  })} : {
    kind:o.kind,planted:o.planted,fuse:o.fuse,resolution:o.resolution,
    carrier:known.has(o.carrier) ? o.carrier : null,
    dropped:dropped ? o.dropped : null,
    position:planted ? o.position : null, placement:planted ? o.placement : null,
    site:planted ? o.site : null, kits:o.kits.filter(exposed),
    actor:working ? o.actor : null, action:working ? o.action : null,
    stance:working ? o.stance : null, progress:working ? o.progress : 0,
    required:working ? o.required : null,
    plantTarget:working && (attackers || exposed(o.plantTarget?.position)) ? o.plantTarget : null,
  };

  const events=[];
  for (const cue of packet.events) {
    const {type,time,player}=cue;
    // Kill feed, round results and the final explosion are public. An
    // announcement that the bomb was armed need not identify the site.
    if (type.startsWith('hostage')) {
      const h=objective.hostages?.find(h=>h.id===cue.id);
      if (h && !h.hidden) events.push({type,time,id:h.id});
    } else if (type==='death') {
      const {attacker,weapon,cause,headshot,wallbang,noscope,silenced,blind,backstab}=cue;
      events.push({type,time,player,attacker,weapon,cause,headshot,wallbang,noscope,silenced,blind,backstab});
    } else if (type==='bombExploded') events.push(cue);
    else if (type==='planted' || type==='defused') {
      events.push({type,time,...(known.has(player) && {player}),
        ...(planted && {site:objective.site,position:objective.position})});
    } else if (!player || known.has(player)) {
      // A hidden attacker's location is never sent with damage. A shot
      // through cover must not reveal a hidden target or its hit distance.
      if (type==='damage' && !known.has(cue.attacker)) events.push({...cue,attacker:null});
      else if (type==='shot' && cue.target && !known.has(cue.target)) {
        const {target,distance,contact,...shot}=cue;
        events.push({...shot,target:null});
      } else if (!cue.position || type==='damage' || exposed(cue.position) ||
          (attackers && (type==='bombDropped' || type==='plantStarted'))) events.push(cue);
    }
  }
  const drops=packet.drops.filter(d=>exposed(d.position))
    .map(d=>known.has(d.owner) ? d : {...d,owner:null});
  // Detonations and persistent smoke affect gameplay even when the thrower
  // is behind cover. Pin/launch coordinates would disclose their pose.
  const equipment=packet.equipment.filter(e=>e.name==='detonate' || e.name==='smokeEnd' ||
    (e.name==='bounce' ? exposed(e.position) : known.has(e.ownerId)));
  // The canister can enter view while its thrower remains behind cover.
  // Never forward an unseen projectile, even from a visible thrower.
  const projectiles=packet.projectiles?.filter(p=>exposed(p.position));
  return {...packet,fairPlay:true,players,objective,events,drops,equipment,projectiles};
}
