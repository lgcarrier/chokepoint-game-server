// Keep the match renderer responsible for following a target, clipping the
// orbit to walls, dragging and zooming. The neutral offline dock also offers
// enemy cameras and free flight, so mount only the team controls here.
export function createObserver(playing,game,camera,nickname) {
  const {t,itemName,putIcon}=window.CPCombatUI;
  const dock=document.createElement('div');
  dock.className='sp-dock local-spectator';
  dock.hidden=true;
  dock.innerHTML=`
    <section class="sp-card" aria-label="${t('Followed teammate','Coéquipier suivi')}">
      <div class="sp-person">
        <div><small></small><strong class="sp-name"></strong></div>
        <span class="local-teammate-vitals"></span>
      </div>
      <div class="sp-gun"><i class="sp-icon"></i><strong></strong><span class="sp-ammo"></span></div>
      <div class="sp-utility"></div>
    </section>
    <section data-spectator-panel aria-label="${t('Spectator controls','Commandes de spectateur')}">
      <select data-spec="side" aria-label="${t('Teams to observe','Équipes à suivre')}" hidden>
        <option value="both">${t('Both teams','Les deux équipes')}</option>
        <option value="OPS">OPS</option><option value="MRC">MRC</option>
      </select>
      <button type="button" data-spec="prev" aria-label="${t('Previous teammate','Coéquipier précédent')}" title="${t('Shift + Space','Maj + Espace')}">◀</button>
      <select data-spec="target" aria-label="${t('Follow player','Suivre un joueur')}"></select>
      <button type="button" data-spec="next" aria-label="${t('Next teammate','Coéquipier suivant')}" title="${t('Space','Espace')}">▶</button>
      <select data-spec="mode" aria-label="${t('Camera','Caméra')}">
        <option value="fpv">${t('First person','Première personne')}</option>
        <option value="third">${t('Third person','Troisième personne')}</option>
      </select>
      <button type="button" data-spec="stats" aria-expanded="false">${t('Team stats','Tableau des scores')}</button>
      <button type="button" data-spec="hud">${t('Hide HUD','Masquer l’interface')} (H)</button>
    </section>`;
  playing.append(dock);
  const el=selector=>dock.querySelector(selector);
  const card=el('.sp-card'), target=el('[data-spec=target]'), mode=el('[data-spec=mode]');
  const previous=el('[data-spec=prev]'), next=el('[data-spec=next]');
  const stats=el('[data-spec=stats]'), side=el('[data-spec=side]');
  const ghost=new Option(t('Free flight','Vol libre'),'ghost');
  const hint=document.createElement('span');
  hint.className='local-camera-hint';
  dock.prepend(hint);
  let snapshot,team,listKey,cardKey,resetOrbit;
  const touch=matchMedia('(pointer: coarse)').matches;
  const flight=document.createElement('div');
  let flightPointer;
  function stopFlight() {
    if (flightPointer) {
      const {button,id}=flightPointer;
      if (button.hasPointerCapture(id)) button.releasePointerCapture(id);
      flightPointer=undefined;
    }
  }
  if (touch) {
    stats.textContent='Scores';
    el('[data-spec=hud]').textContent=t('Hide','Masquer');
    mode.options[0].text=t('1st person','1ʳᵉ personne');
    mode.options[1].text=t('3rd person','3ᵉ personne');
    side.options[0].text=t('Both teams','2 équipes');
    // Keep the unobstructed view reversible without a keyboard.
    playing.parentElement.addEventListener('click',event=>{
      if (!snapshot || event.target.closest('button,select,input,a,.local-notice')) return;
      if (!dock.hidden && stats.getAttribute('aria-expanded')==='true') stats.click();
      else toggleHUD();
    });
    flight.className='local-flight';
    flight.innerHTML=`
      <button type="button" data-spec="forward">▲ ${t('Forward','Avancer')}</button>
      <button type="button" data-spec="back">▼ ${t('Back','Reculer')}</button>`;
    dock.prepend(flight);
    // Hold to move along the camera's view, including pitch. Never synthesize
    // player controls, even if the observer switches cameras mid-gesture.
    const step=new game.THREE.Vector3();
    flight.onpointerdown=event=>{
      const button=event.target.closest('button');
      if (!button || game.spectator.mode!=='ghost') return;
      stopFlight();
      button.setPointerCapture(event.pointerId);
      flightPointer={button,id:event.pointerId};
      const speed=button.dataset.spec==='forward' ? 7 : -7;
      let last=performance.now();
      function move(now) {
        if (!button.hasPointerCapture(event.pointerId) || dock.hidden || flight.hidden ||
            document.hidden || game.spectator.mode!=='ghost') return;
        game.camera.getWorldDirection(step).multiplyScalar(speed*Math.max(0,Math.min(.05,(now-last)/1000)));
        const {x,y,z}=step.add(game.camera.position);
        camera.setPose({x,y,z});
        last=now;
        requestAnimationFrame(move);
      }
      requestAnimationFrame(move);
    };
  }
  const label=p=>(p.human ? nickname?.(p.id) || t('Player','Joueur') : 'Bot')+' · '+p.id;
  function showCard(player) {
    card.hidden=!player;
    if (!player) return;
    // Never display the offline actor's equipment. A server started before
    // the observation extension supplies just the weapon and magazine.
    const {id,weapon,observation:kit}=player;
    const rounds=kit?.ammo[weapon];
    const c4=snapshot.objective.carrier===id;
    const key=[label(player),player.team,weapon,!!player.reload,player.magazine,rounds?.reserve,rounds?.silenced,
      kit?.health,kit?.armor,kit?.money,kit?.hasDefusalKit,c4,JSON.stringify(kit?.grenades)].join('|');
    if (key===cardKey) return;
    cardKey=key;
    card.dataset.team=player.team;
    card.dataset.player=id;
    el('.sp-person small').textContent=t('FOLLOWING','SUIVI')+' · '+player.team;
    el('.sp-name').textContent=label(player);
    el('.local-teammate-vitals').textContent=kit ?
      Math.ceil(kit.health)+' '+t('HP','PV')+' · '+Math.ceil(kit.armor)+' '+t('AR','ARM')+' · $'+kit.money : '';
    putIcon(el('.sp-icon'),weapon,'stats',{suppressed:rounds?.silenced});
    el('.sp-gun strong').textContent=itemName(weapon,true);
    el('.sp-ammo').textContent=player.reload ? t('Reloading','Recharge') :
      rounds ? rounds.ammo+' / '+rounds.reserve : player.magazine ?? '';
    const extras=[c4 && 'C4',kit?.hasDefusalKit && t('Defuse kit','Trousse'),
      ...Object.entries(kit?.grenades || {}).filter(([,n])=>n).map(([id,n])=>itemName(id,true)+' ×'+n)].filter(Boolean);
    el('.sp-utility').textContent=extras.join(' · ');
  }
  function refresh() {
    if (!snapshot) return;
    const {target:watched,mode:current,side:filter}=game.spectator;
    const selected=watched?.id;
    side.hidden=!!team;
    side.value=filter;
    const canFly=!team && filter==='both';
    if (canFly && !ghost.parentNode) mode.add(ghost);
    if (!canFly && ghost.parentNode) ghost.remove();
    const allies=snapshot.players.filter(p=>p.alive && !p.hidden && (filter==='both' || p.team===filter));
    const key=filter+'|'+allies.map(label).join('|');
    if (key!==listKey) {
      listKey=key;
      target.replaceChildren(...(allies.length ? allies.map(p=>new Option(touch ? p.id : label(p),p.id)) :
        [new Option(t('Waiting for next round','En attente de la prochaine manche'),'')]));
      target.disabled=!allies.length;
      mode.disabled=!allies.length && !canFly;
      previous.disabled=next.disabled=allies.length<2;
    }
    if (target.value!==(selected ?? '')) target.value=selected ?? '';
    if (mode.value!==current) mode.value=current;
    if (touch) flight.hidden=current!=='ghost';
    const text=touch ? (current==='third' ? t('Drag to orbit · Tap to toggle HUD','Glisser pour pivoter · Toucher pour basculer l’interface') :
      t('Tap to toggle HUD','Toucher pour basculer l’interface')) : current==='ghost' ?
      t('WASD to fly · E / Q up and down · Drag to look · Scroll for speed',
        'WASD pour voler · E / Q pour monter et descendre · Glisser pour regarder · Molette pour la vitesse') :
      (current==='third' ? t('Drag to orbit · Scroll to zoom · ','Glisser pour pivoter · Molette pour zoomer · ') : '')+
      t('Space to switch players · V for camera','Espace pour changer de joueur · V pour la caméra');
    if (hint.textContent!==text) hint.textContent=text;
    hint.hidden=(!selected && !canFly) || (touch && current==='ghost');
    showCard(current!=='ghost' && allies.find(p=>p.id===selected));
  }
  function toggleHUD() {
    if (!snapshot) return;
    dock.hidden=playing.classList.toggle('clean-observer');
    if (dock.hidden) playing.parentElement.focus({preventScroll:true});
  }
  function cycle(delta) {
    if (camera.next(delta) && game.spectator.mode==='ghost') camera.setMode('fpv');
    refresh();
  }
  function switchMode(value) {
    if (mode.disabled) return;
    camera.setMode(value);
    if (value==='third' && resetOrbit) {
      camera.setPose({distance:2.7,orbitYaw:0,orbitPitch:.24});
      resetOrbit=false;
    }
    refresh();
  }
  function sync(packet,local) {
    const watch=packet.status==='playing' && !local?.alive;
    if (local && game.spectator.side!==local.team) camera.setSide(local.team);
    if (!watch) {
      if (snapshot) {
        snapshot=undefined;
        dock.hidden=true;
        playing.classList.remove('clean-observer');
        listKey=cardKey=undefined;
      }
      if (game.spectator.mode!=='fpv') camera.setMode('fpv');
      if (local?.alive && game.spectator.target!==local) camera.follow(local.id);
      return;
    }
    if (!snapshot || team!==local?.team || (local && snapshot.round!==packet.round)) {
      team=local?.team;
      if (!local) camera.setSide('both');
      dock.hidden=false;
      playing.classList.remove('clean-observer');
      camera.setMode('fpv');
      resetOrbit=true;
    }
    snapshot=packet;
    refresh();
  }
  previous.onclick=()=>cycle(-1);
  next.onclick=()=>cycle(1);
  mode.onchange=()=>switchMode(mode.value);
  side.onchange=()=>{ if (!team) camera.setSide(side.value); refresh(); };
  target.onchange=()=>{
    if (camera.follow(target.value) && game.spectator.mode==='ghost') camera.setMode('fpv');
    refresh();
  };
  el('[data-spec=hud]').onclick=toggleHUD;
  return {sync,cycle,toggleHUD,stats,stopFlight,toggleCamera:()=>switchMode(mode.options[(mode.selectedIndex+1)%mode.length].value)};
}
