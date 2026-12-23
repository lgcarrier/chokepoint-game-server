// Private Sites room. The Worker owns seats, ready votes, countdown and score.
// This controller displays confirmed state and only sends the local player's edits.
// Opt-in and scoped to the current host tab. Losing foreground or closing
// the room releases the request. A suspended browser can still stop a match.
export function screenGuard(wakeLock,report) {
  let wanted=false,holding,pending=false;
  return async function update(enabled,visible) {
    wanted=enabled && visible;
    if(!wanted){
      const old=holding;
      holding=undefined;
      report(enabled?'paused':'off');
      if(old)await old.release().catch(()=>{});
      return;
    }
    if(holding || pending)return;
    pending=true;
    try{
      const lock=await wakeLock.request('screen');
      if(!wanted) {await lock.release();return}
      holding=lock;
      lock.addEventListener('release',()=>{
        if (holding!==lock) return;
        holding=undefined;
        report('paused');
      },{once:true});
      report('active');
    }catch{if(wanted)report('denied')}
    finally{pending=false}
  };
}

export function createRoomUI({notice,t,session,send,network}) {
  const panel=notice.querySelector('#private-panel');
  const guard=document.createElement('div');
  guard.hidden=true;
  guard.innerHTML=`<label id="room-awake"><input type="checkbox">${t('Keep screen awake while hosting','Garder l’écran allumé pendant la partie')}</label>
    <div role="status" id="room-awake-msg"></div>`;
  panel.insertBefore(guard,panel.lastElementChild);
  const check=guard.querySelector('input');
  const hold=screenGuard(navigator.wakeLock,status=>{
    guard.lastElementChild.textContent={
      off:'',active:t('Active while this tab is visible.','Actif quand cet onglet est visible.'),
      paused:t('Paused by the browser.','En pause dans le navigateur.'),
      denied:t('Unavailable. Keep the device awake.','Indisponible. Gardez l’appareil éveillé.')
    }[status];
    if(status==='denied') check.checked=false;
  });
  function wake(){void hold(!guard.hidden && check.checked,!document.hidden)}
  check.onchange=wake;
  document.addEventListener('visibilitychange',wake);
  window.addEventListener('pagehide',()=>void hold(false,false));
  const card=document.createElement('section');
  card.id='room';
  card.hidden=true;
  card.innerHTML=`
    <header><h2></h2><output id="room-path" aria-live="off"></output></header>
    <p id="room-format"></p>
    <div class="room-fields">
      <label>${t('Nickname','Pseudo')}<input id="room-name" type="text" maxlength="18" autocomplete="off" spellcheck="false"></label>
      <label>${t('Your team','Votre équipe')}<select id="room-team">
        <option value="OPS">OPS · ${t('Defend','Défense')}</option>
        <option value="MRC">MRC · ${t('Attack','Attaque')}</option>
      </select></label>
    </div>
    <div id="room-roster"></div>
    <button type="button" id="room-ready" aria-pressed="false"></button>
    <output id="room-countdown" hidden></output>
    <p id="room-tip"></p>`;
  notice.insertBefore(card,panel);
  const inviteLabel=document.createElement('div');
  inviteLabel.className='player-invite-label';
  inviteLabel.textContent=t('Invite a player','Inviter un joueur');
  panel.querySelector('#private-invite').prepend(inviteLabel);
  const find=id=>card.querySelector('#room-'+id);
  const name=find('name'), team=find('team'), ready=find('ready'), path=find('path');
  const countdown=find('countdown');
  const host=t('Host','Hôte'),guest=t('Guest','Invité');
  const roleName=role=>role==='host' ? host : guest;
  const local=()=>lobby?.players.find(p=>format ? p.slot===slot : p.role===session.role);
  const title=card.querySelector('h2');
  let lobby,mode,fair=false,slot,format;
  let rows=[];
  function addRow(role){
    const row=document.createElement('div');
    row.innerHTML='<b></b><div><div class="room-player"></div><div class="room-role"></div></div><div class="room-status"></div>';
    find('roster').append(row);
    const [side,person,status]=row.children;
    person.lastChild.textContent=roleName(role);
    return {row,side,person:person.firstChild,status};
  }

  function preferences() {
    const params=new URL(location.href).searchParams;
    const match=/^([1-5])v([1-5])$/.exec(params.get('size'));
    const options=match && params.get('localMatch')==='versus' ?
      {format:{ops:Number(match[1]),mrc:Number(match[2]),bots:params.get('fill')==='1'}} : {};
    try {
      const data=JSON.parse(sessionStorage.getItem('frimas.setup'));
      if (typeof data?.name==='string' && ['OPS','MRC'].includes(data.team))
        return {...options,team:data.team,name:data.name.slice(0,18)};
    } catch {}
    return options;
  }
  function edit(values) {
    if (local() && !card.hidden) send({type:'lobby',...values});
  }
  name.onchange=()=>{
    const clean=name.value.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}_.'’ -]/gu,'').replace(/ +/g,' ').trim();
    name.value=clean;
    edit({name:clean});
  };
  team.onchange=()=>edit({team:team.value});
  ready.onclick=()=>edit({ready:!local().ready});

  const routeName=route=>route==='Sites'?t('Sites relay','Relais Sites'):
    route==='Direct'?t('Direct','Direct'):host;
  function route(info) {
    return info?.peerRoute || info?.route;
  }
  function routeSummary(info){
    if(!format || session.role!=='host' || !info?.peers?.length)return routeName(route(info));
    const n=info.peers.filter(p=>p.peerRoute==='Direct').length;
    const other=info.peers.length-n;
    if(!other)return n+' '+routeName('Direct');
    return (n?n+' '+routeName('Direct')+' · ':'')+other+' '+routeName('Sites');
  }
  function refreshPath() {
    if (card.hidden) return;
    const info=network();
    const via=route(info);
    const lag=Number.isFinite(info?.rttMs) && via!=='Host' ? ' · '+Math.round(info.rttMs)+' ms' : '';
    path.textContent=routeSummary(info)+lag;
    if(format && session.role==='host'){
      for(const {row,slot} of rows){
        const link=info?.peers?.find(p=>p.slot===slot);
        const route=row.querySelector('.room-role');
        if(!link || !route)continue;
        route.textContent=routeName(link.peerRoute)+(Number.isFinite(link.rttMs)?' · '+link.rttMs+' ms':'');
        route.hidden=false;
      }
    }
    path.classList.toggle('slow',info?.rttMs>180 || info?.jitterMs>70);
  }
  setInterval(refreshPath,1000);
  function display(connection) {
    const eligible=session.role==='host' && !!navigator.wakeLock &&
      ['waiting','playing','ended'].includes(connection);
    if (guard.hidden===eligible) {guard.hidden=!eligible;wake()}
    const visible=!!lobby && lobby.stage!=='playing' && ['waiting','ended'].includes(connection);
    card.hidden=!visible;
    notice.classList.toggle('room-open',visible);
    if (!visible) return;
    const player=local(),isHost=session.role==='host';
    const counting=lobby.stage==='countdown', ended=!!lobby.score;
    const coop=mode==='coop', side=lobby.players[0].team;
    const both=lobby.players.every(p=>p.connected);
    title.textContent=ended ? 'OPS '+lobby.score.OPS+'  /  '+lobby.score.MRC+' MRC' :
      coop ? t('Co-op','En coopération') : t('Versus','Face à face');
    find('format').textContent=ended ? t('Match complete','Partie terminée')+' · '+t('Match ','Partie ')+lobby.match :
      (coop ? side+t(' · 2 players + 3 bots vs. 5 bots',' · 2 joueurs et 3 bots contre 5 bots') :
        t('1 player + 4 bots per team','1 joueur et 4 bots par équipe'))+
        (fair?t(' · Limited visibility',' · Visibilité limitée'):'');
    if(format){
      title.textContent=ended ? title.textContent : 'OPS '+format.ops+' '+t('vs','contre')+' '+format.mrc+' MRC';
      if(!ended)find('format').textContent=lobby.players.filter(p=>p.connected).length+'/'+lobby.players.length+
        t(' connected',' en ligne')+' · '+(format.bots?t('Bots fill open seats','Bots aux places libres'):t('Players only','Joueurs seulement'))+
        (fair?t(' · Limited visibility',' · Visibilité limitée'):'');
    }
    if(rows.length!==lobby.players.length){
      find('roster').replaceChildren();
      rows=lobby.players.map(p=>addRow(p.role));
    }
    for (const [i,p] of lobby.players.entries()) {
      const {row,side,person,status}=rows[i];
      rows[i].slot=p.slot;
      row.dataset.team=p.team;
      side.textContent=format ? p.team+' '+(Number(p.seat.slice(4))+1) : p.team;
      row.classList.toggle('confirmed',p.ready && p.connected);
      person.textContent=p.name || (p.connected || p.reserveMs ? roleName(p.role) : t('Open seat','Place libre'));
      person.nextElementSibling.textContent=roleName(p.role);
      person.nextElementSibling.hidden=!p.name;
      if(format){
        row.dataset.slot=String(p.slot);
        row.classList.toggle('self',p.slot===slot);
        if(p.slot===slot){
          person.nextElementSibling.hidden=false;
          person.nextElementSibling.textContent=t('You','Vous');
        }
      }
      status.textContent=!p.connected ? p.reserveMs ? t('Reconnecting','Reconnexion') : t('Waiting','En attente') :
        p.ready ? t('✓ Ready','✓ Prêt') : t('Joined','En ligne');
      if(format && !p.connected && !p.reserveMs){
        person.textContent=format.bots?t('Bot','Bot'):t('Open seat','Place libre');
        status.textContent=format.bots?t('Available','Disponible'):t('Waiting','En attente');
      }
    }
    card.querySelector('.room-fields').hidden=!player || ended;
    ready.hidden=!player;
    if (player) {
      name.placeholder=roleName(player.role);
      if (document.activeElement!==name) name.value=player.name;
      team.value=player.team;
      name.disabled=counting;
      team.disabled=!!format || counting;
      ready.setAttribute('aria-pressed',String(player.ready));
      ready.textContent=player.ready ? t('Cancel ready','Annuler la confirmation') :
        ended ? t('Play again','Rejouer') : t('Ready','Prêt');
    }
    countdown.hidden=!counting;
    countdown.textContent=counting ? t('Starting in ','Début dans ')+lobby.seconds+' s' : '';
    find('tip').textContent=!player ? t('You’ll watch both teams when play starts.','Vous verrez les deux équipes dès le début de la partie.') :
      ended ? t('Both players must confirm a rematch.','Les deux joueurs doivent confirmer la revanche.') :
      isHost && !both ? t('Send the player link and keep this tab open.','Envoyez le lien de jeu et gardez cet onglet ouvert.') :
      coop ? t('Changing sides moves both players and resets ready checks.','Changer de camp déplace les deux joueurs. Confirmez à nouveau.') :
        t('Switching sides swaps both players and resets ready checks.','Changer de camp inverse les équipes. Confirmez à nouveau.');
    if(format && player){
      find('tip').textContent=ended ? t('Ready up to play again with the same teams.','Confirmez pour rejouer avec les mêmes équipes.') :
        isHost && !both ? t('Choose an open seat and send its link privately. Each seat has its own link.',
                            'Choisissez une place libre et envoyez son lien en privé. Chaque place a son propre lien.') :
        format.bots ? t('When everyone here is ready, bots fill open seats.','Quand tous les joueurs présents sont prêts, les bots occupent les places libres.') :
          t('Play begins when every seat is filled and ready.','La partie commence quand toutes les places sont prises et que tout le monde est prêt.');
    }
    if(isHost && format)panel.hidden=false;
    if (isHost && !format) {
      const peer=lobby.players[1];
      panel.hidden=false;
      if (peer.connected && panel.querySelector('#invite-link').value) session.updateLink({});
      panel.querySelector('#private-invite').hidden=peer.connected;
    }
    refreshPath();
  }
  return {
    preferences,display,
    welcome(packet){
      mode=packet.mode;fair=packet.fairPlay===true;lobby=undefined;
      slot=packet.slot;format=packet.format;
      notice.classList.toggle('custom-room',!!format);
    },
    invite(packet){session.newInvite(packet);},
    update(packet) {
      lobby=packet;
      if (format)session.roster(packet);
      else if (session.role==='host' && packet.stage!=='playing')
        session.state({status:'waiting',peerReserveMs:packet.players[1].reserveMs});
      return local()?.seat;
    },
    get enabled(){return !!lobby;},
    nickname(id){return lobby?.players.find(p=>p.seat===id)?.name;},
    pathText(info){return routeSummary(info);},
  };
}
