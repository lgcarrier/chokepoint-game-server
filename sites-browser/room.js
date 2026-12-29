import {measureHost,recommendHost,hostRoutes} from './host-check.js';
import {connectionCheck,hostMonitor,inputSummary,lobbyLinks} from './match-health.js';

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

export function createRoomUI({notice,t,session,send,network,inputReport,transport,roster,createOperatorPicker,prepareMatch}) {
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
      <label hidden>${t('Your seat','Votre place')}<select id="room-seat"></select></label>
    </div>
    <div id="room-roster" aria-live="off"></div>
    <div class="room-connection">
      <div id="room-check" hidden></div>
      <button type="button" id="room-compare" hidden aria-controls="room-candidates" aria-expanded="false">${t('Compare hosts','Comparer les hôtes')}</button>
      <button type="button" id="room-internet" hidden aria-controls="room-discovery" aria-expanded="false"></button>
    </div>
    <div id="room-candidates" hidden>
      <div class="compare-heading"><strong>${t('Compare hosts','Comparer les hôtes')}</strong>
        <button type="button" id="room-finish">${t('Done','Fermer')}</button></div>
      <p>${t('Send 128 KiB of test data to Sites. Only the host gets your delay, variation and estimated upload. Results expire in two minutes.',
        'Envoyez 128 Kio de données de test à Sites. Seul l’hôte reçoit le délai, sa variation et le débit estimé. Les résultats expirent après deux minutes.')}</p>
      <button type="button" id="room-probe"></button>
      <div id="room-progress" role="status"></div>
      <div id="room-evidence" hidden></div>
      <div id="room-advice" role="status"></div>
      <div id="room-rank"></div>
    </div>
    <div id="room-discovery" hidden>
      <label><input type="checkbox" id="room-stun" autocomplete="off">
        ${t('Allow Cloudflare STUN on this device','Autoriser le service STUN de Cloudflare sur cet appareil')}</label>
      <p>${t('This can help connect different networks. Cloudflare sees your public IP and port. Other players choose separately. Sites handles all relay traffic.',
        'Cette option peut relier des réseaux différents. Cloudflare voit votre adresse IP publique et votre port. Chaque joueur choisit pour son appareil. Sites assure tout le relais.')}</p>
      <button type="button" id="room-retry" hidden>${t('Retry Direct','Réessayer en direct')}</button>
      <div id="room-retry-status" role="status"></div>
    </div>
    <section id="room-assets" hidden>
      <div><label for="room-loaded"></label><output id="room-percent" aria-live="off"></output></div>
      <progress id="room-loaded" max="100" value="0"></progress>
      <p></p>
    </section>
    <button type="button" id="room-ready" aria-pressed="false"></button>
    <output id="room-countdown" hidden></output>
    <label id="room-sharing" hidden>
      <input type="checkbox" id="room-share-inputs" autocomplete="off">
      <span>${t('Share input delay and connection counts with the host. They can save these numbers.',
        'Partager mes délais et mes compteurs réseau avec l’hôte. L’hôte peut enregistrer ces données.')}</span>
    </label>
    <p id="room-tip"></p>
    <button type="button" id="room-input-report" hidden>${t('Save input latency report','Enregistrer le rapport de latence')}</button>`;
  notice.insertBefore(card,panel);
  const inviteLabel=document.createElement('div');
  inviteLabel.className='player-invite-label';
  inviteLabel.textContent=t('Invite a player','Inviter un joueur');
  panel.querySelector('#private-invite').prepend(inviteLabel);
  const find=id=>card.querySelector('#room-'+id);
  const name=find('name'), team=find('team'), ready=find('ready'), path=find('path');
  const picker=createOperatorPicker(roster,operator=>edit({operator}),window.__G.events);
  find('roster').before(picker.element);
  const countdown=find('countdown');
  const assets=find('assets'), loaded=find('loaded'), percent=find('percent');
  const caption=assets.querySelector('label'), downloadInfo=assets.querySelector('p');
  let loading;
  function stopLoading() {
    loading?.controller.abort();
    loading=undefined;
    assets.hidden=true;
    ready.disabled=false;
  }
  // Fetch the selected sleeves while the room is open. A swapped seat or
  // uniform owns a new completion, regardless of when the old one finishes.
  function prepare(player) {
    if (!player || !prepareMatch) return;
    const {operator,team}=player;
    if (loading?.operator===operator && loading.team===team) {
      if (loading.failed) ready.textContent=t('Retry download','Réessayer le téléchargement');
      return;
    }
    stopLoading();
    const task=loading={operator,team,controller:new AbortController()};
    assets.hidden=false;
    ready.disabled=true;
    downloadInfo.textContent=navigator.connection?.saveData ?
      t('Data Saver · Essential gear only','Économiseur de données · Équipement essentiel seulement') :
      t('About 101 MB extra on first load. Wi-Fi recommended.',
        'Environ 101 Mo de plus au premier chargement. Wi-Fi recommandé.');
    function report({done=0,total=1,phase}={}) {
      if (task!==loading) return;
      const n=Math.min(99,Math.floor(100*done/Math.max(1,total)));
      loaded.value=n;
      percent.textContent=n+t('%',' %');
      caption.textContent=phase==='operators' ? t('Loading operators','Chargement des opérateurs') :
        phase==='weapons' ? t('Loading weapons','Chargement des armes') :
          t('Preparing gear','Préparation de l’équipement');
    }
    report();
    prepareMatch(operator,team,report,task.controller.signal).catch(()=>false).then(ok=>{
      if (task!==loading) return;
      ready.disabled=false;
      task.failed=!ok;
      if (ok) {
        loaded.value=100;
        percent.textContent=t('100%','100 %');
        caption.textContent=t('Equipment ready','Équipement prêt');
        downloadInfo.textContent='';
      } else {
        caption.textContent=t('Download interrupted','Téléchargement interrompu');
        ready.textContent=t('Retry download','Réessayer le téléchargement');
      }
    });
  }
  window.addEventListener('pagehide',stopLoading);
  const discovery=find('discovery'),toggle=find('internet'),stun=find('stun');
  function revealDiscovery(show){
    discovery.hidden=!show;
    toggle.setAttribute('aria-expanded',String(show));
  }
  toggle.onclick=()=>{
    showCandidates(false);
    revealDiscovery(discovery.hidden);
    // In a ten-seat lobby keep the disclosure and the Ready button visible.
    if(!discovery.hidden)ready.scrollIntoView({block:'nearest'});
  };
  function syncDiscovery(){
    const socket=transport?.();
    toggle.hidden=!socket?.discoveryAvailable || session.role==='spectator';
    if(toggle.hidden){revealDiscovery(false);return}
    stun.checked=socket.discoveryEnabled;
    const label=stun.checked?t('Internet Direct · on','Direct par Internet · activé'):
      t('Internet Direct','Direct par Internet');
    if(toggle.textContent!==label)toggle.textContent=label;
  }
  stun.onchange=()=>{
    transport()?.setDiscovery(stun.checked);
    syncDiscovery();
  };
  function hostDiscovery(){
    try {
      const key='frimas.discovery.launch';
      const age=Date.now()-Number(sessionStorage.getItem(key));
      sessionStorage.removeItem(key);
      if(age>=0 && age<180000)transport()?.setDiscovery(true);
    }catch{/* Use the in-room controls when storage is unavailable. */}
  }
  const host=t('Host','Hôte'),guest=t('Guest','Invité');
  const roleName=role=>role==='host' ? host : guest;
  const local=()=>lobby?.players.find(p=>format ? p.slot===slot : p.role===session.role);
  const title=card.querySelector('h2');
  let lobby,mode,fair=false,slot,format;
  // Check volunteers before readying up. The lobby has no way to transfer
  // a running simulation or its invitation keys to a different browser.
  const compare=find('compare'),candidates=find('candidates'),probe=find('probe');
  const progress=find('progress'),rank=find('rank'),advice=find('advice');
  const evidence=find('evidence'),routeHistory=hostRoutes();
  let reports=[],cooldown=0,pendingCheck=false,checkGeneration=0,expires=0,painted;
  const eligible=()=>format && lobby?.stage==='setup' && session.role!=='spectator' && !!local();
  const rate=kbps=>(kbps/1000).toFixed(1).replace('.',t('.',','))+' Mbit/s';
  const stats=row=>row.rtt+' ms · Δ'+row.jitter+' ms · '+rate(row.kbps);
  function showCandidates(open){
    candidates.hidden=!open;
    compare.setAttribute('aria-expanded',String(open));
    if(open)revealDiscovery(false);
  }
  find('finish').onclick=()=>{
    showCandidates(false);
    compare.focus({preventScroll:true});
    ready.scrollIntoView({block:'nearest'});
  };
  compare.onclick=()=>{
    showCandidates(candidates.hidden);
    if(!candidates.hidden){
      if(session.role==='host')candidates.scrollIntoView({block:'nearest'});
      else ready.scrollIntoView({block:'nearest'});
    }
  };
  function renderChecks(info){
    compare.hidden=!eligible();
    if(compare.hidden){showCandidates(false);return}
    const now=performance.now();
    if(expires && expires<=now){expires=0;progress.textContent=''}
    probe.disabled=pendingCheck || cooldown>now;
    probe.textContent=pendingCheck?t('Testing…','Test en cours…'):cooldown>now?
      t('Retest in ','Réessayer dans ')+Math.ceil((cooldown-now)/1000)+' s':
      t('Test my connection','Tester ma connexion');
    if(session.role!=='host')return;
    const players=lobby.players;
    const player=n=>players.find(p=>p.slot===n && p.connected);
    const label=n=>{
      const p=player(n);
      return (p.name || roleName(p.role))+' · '+seatName(p);
    };
    const rows=reports.filter(p=>player(p.slot));
    const routes=routeHistory.sample(players,(info??network())?.peers,transport()?.discoveryAvailable,now);
    const key=JSON.stringify([routes,rows.map(p=>[p,label(p.slot)])]);
    if(key===painted)return;
    painted=key;
    compare.textContent=t('Compare hosts','Comparer les hôtes')+(rows.length?' ('+rows.length+')':'');
    // Allow 400 kbit/s per remote seat plus a spectator and burst margin.
    const required=400*players.length;
    const best=recommendHost(rows,required,routes);
    rank.replaceChildren();
    for(const row of rows){
      const line=document.createElement('div'),person=document.createElement('b'),value=document.createElement('span');
      if(row.slot===best)line.className='preferred';
      person.textContent=label(row.slot);
      value.textContent=stats(row);
      line.append(person,value);rank.append(line);
    }
    const direct=routes.direct.length+'/'+routes.total;
    evidence.hidden=false;
    evidence.dataset.state=routes.state;
    evidence.textContent=routes.state==='sites-only'?t('Relay only · Sites tests guide this choice.',
      'Relais uniquement · Choix selon les tests Sites.'):
      !routes.total?t('Waiting for guests.','En attente des invités.'):
      routes.state==='checking'?t('Checking guest connections…','Vérification des connexions…'):
      routes.state==='relay'?routes.relay+'/'+routes.total+t(' guests rely on Sites.',' invités passent par Sites.'):
      t('Stable Direct links to you · ','Liens directs stables avec vous · ')+direct;
    advice.textContent=!rows.some(p=>p.slot===0)?
      t('Test your connection first. Upload target is ','Testez votre connexion. Débit visé de ')+rate(required)+'.':
      rows.length<2?t('Ask a guest to test. Upload target is ','Invitez un joueur à faire le test. Débit visé de ')+rate(required)+'.':
      best===null?t('No volunteer reached the upload target of ','Aucun volontaire n’a atteint le débit visé de ')+rate(required)+'.':
      best===0?routes.state==='relay'?
        t('Keep hosting. Check Internet Direct with guests.','Gardez la partie. Vérifiez Direct par Internet avec les invités.'):
        t('Keep this host.','Gardez cet hôte.'):
      t('Try ','Essayez ')+label(best)+t(' as host in a new room. Other links are untested.',
        ' comme hôte dans une autre partie. Autres liens non testés.');
  }
  probe.onclick=async()=>{
    if(!eligible() || pendingCheck || cooldown>performance.now())return;
    const generation=++checkGeneration;
    pendingCheck=true;
    progress.textContent='';
    renderChecks();
    try{
      const data=await measureHost();
      if(generation!==checkGeneration || !eligible())return;
      send({type:'hostCheck',...data});
      cooldown=performance.now()+11000;
      expires=performance.now()+120000;
      if(session.role==='guest'){
        progress.textContent=t('Sent to host · ','Envoyé à l’hôte · ')+stats(data);
        if(!candidates.hidden)ready.scrollIntoView({block:'nearest'});
      }
    }catch{
      if(generation===checkGeneration)progress.textContent=t('Test unavailable. You can still play.',
        'Test indisponible. Vous pouvez quand même jouer.');
    }finally{
      if(generation===checkGeneration){pendingCheck=false;renderChecks()}
    }
  };
  function clearChecks(){
    routeHistory.clear();
    evidence.hidden=true;
    checkGeneration++;
    pendingCheck=false;progress.textContent='';reports=[];painted=undefined;
    cooldown=expires=0;
    showCandidates(false);
  }
  const retry=find('retry'),retryStatus=find('retry-status');
  retry.onclick=()=>{
    if(transport()?.retryDirect()){
      retry.disabled=true;
      retryStatus.textContent=t('Checking Direct. Sites stays connected.','Vérification en cours. Le relais reste actif.');
    }
  };
  function directControls(info){
    const links=(info?.peers??[info]).filter(p=>p && p.directStatus!=='off' && p.peerRoute==='Sites');
    retry.hidden=!links.length;
    retry.disabled=!links.some(p=>p.directRetryable);
    if(!links.length || !retry.disabled)retryStatus.textContent='';
  }
  let rows=[];
  function addRow(role){
    const row=document.createElement('div');
    row.innerHTML='<b></b><div><div class="room-player"></div><div class="room-role"></div></div><span class="room-signal" hidden></span><div class="room-status"></div>';
    find('roster').append(row);
    const [side,person,signal,status]=row.children;
    person.lastChild.textContent=roleName(role);
    return {row,side,person:person.firstChild,signal,status};
  }

  const seatName=p=>p.team+' '+(Number(p.seat.slice(4))+1);
  const openSeat=p=>!p.connected && !p.reserveMs;
  const available=()=>lobby.players.filter(openSeat);
  const assign=find('seat');
  const error=document.createElement('div');
  error.id='room-error';
  error.hidden=true;
  error.setAttribute('role','alert');
  const manager=document.createElement('section');
  manager.id='room-manager';
  manager.hidden=true;
  manager.innerHTML=`
    <details id="room-edits">
      <summary>${t('Move or swap players','Déplacer ou échanger des joueurs')}</summary>
      <div class="room-fields">
        <label>${t('Player','Joueur')}<select id="room-source"></select></label>
        <label>${t('Destination','Destination')}<select id="room-target"></select></label>
      </div>
      <p>${t('Moving players resets ready checks and replaces any affected open seat link.',
        'Un déplacement annule les confirmations et renouvelle le lien de la place libre touchée.')}</p>
      <button type="button" id="room-move"></button>
    </details>
    <div id="room-reserved" hidden>
      <label>${t('Reserved seat','Place réservée')}<select id="room-lost"></select></label>
      <p>${t('Reopening a seat cancels the disconnected player’s right to return.',
        'Libérer une place annule le droit de retour du joueur déconnecté.')}</p>
      <button type="button" id="room-release"></button>
    </div>`;
  panel.insertBefore(manager,panel.querySelector('#spectator-invite'));
  const control=id=>manager.querySelector('#room-'+id);
  const source=control('source'),target=control('target'),move=control('move');
  const lost=control('lost'),reopen=control('release');
  const actor=p=>seatName(p)+' · '+(p.name||roleName(p.role));
  const destination=p=>p.connected ? actor(p) : seatName(p)+' · '+t('Open','Libre');
  let pending=false,confirmUntil=0;
  function options(select,list,label,selected=select.value){
    const next=list.map(p=>[label(p),String(p.slot)]);
    if(next.length!==select.options.length || next.some(([text,value],i)=>
      select.options[i].value!==value || select.options[i].text!==text)){
      select.replaceChildren(...next.map(([text,value])=>new Option(text,value)));
    }
    if(list.some(p=>String(p.slot)===String(selected)))select.value=String(selected);
  }
  function targets(){
    const choices=lobby.players.filter(p=>p.slot!==Number(source.value) && !p.reserveMs);
    options(target,choices,destination);
    const swap=choices.some(p=>p.slot===Number(target.value)&&p.connected);
    move.textContent=swap?t('Swap seats','Échanger les places'):t('Move player','Déplacer le joueur');
    move.disabled=pending || !source.value || !target.value;
  }
  function resetRelease(){
    confirmUntil=0;
    reopen.textContent=t('Reopen seat','Libérer la place');
  }
  function renderTools(){
    const hostTools=session.role==='host' && !!format && !!lobby;
    manager.hidden=!hostTools;
    if(!hostTools)return;
    const here=lobby.players.filter(p=>p.connected);
    const vacant=available();
    const canMove=Number.isInteger(lobby.revision) && lobby.stage==='setup' && here.length+vacant.length>1;
    control('edits').hidden=!canMove;
    if(canMove){
      options(source,here,actor);
      targets();
    }
    const away=lobby.players.filter(p=>Number.isInteger(lobby.revision) && p.slot && !p.connected && p.reserveMs>0);
    const previous=lost.value;
    options(lost,away,actor);
    control('reserved').hidden=!away.length;
    if(lost.value!==previous || !confirmUntil)resetRelease();
    reopen.disabled=pending;
    manager.hidden=!canMove && !away.length;
  }
  function request(values){
    if(pending)return;
    pending=true;
    error.hidden=true;
    move.disabled=reopen.disabled=assign.disabled=true;
    send({type:'lobby',revision:lobby.revision,...values});
  }
  source.onchange=target.onchange=targets;
  move.onclick=()=>request({move:Number(source.value),to:Number(target.value)});
  assign.onchange=()=>{
    const to=Number(assign.value);
    if(to!==slot){
      assign.value=String(slot);
      request({move:slot,to});
    }
  };
  lost.onchange=resetRelease;
  reopen.onclick=()=>{
    if(confirmUntil>performance.now()){
      resetRelease();
      request({release:Number(lost.value)});
    }else{
      confirmUntil=performance.now()+5000;
      reopen.textContent=t('Confirm release','Confirmer la libération');
    }
  };
  function seatError(){
    pending=false;
    renderTools();
    assign.disabled=!lobby || lobby.stage!=='setup' || !available().length;
    const parent=card.hidden ? panel : card;
    parent.insertBefore(error,parent.lastElementChild);
    error.textContent=t('That seat changed. Check the roster and try again.',
      'Cette place a changé. Vérifiez les équipes et réessayez.');
    error.hidden=false;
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
  ready.onclick=()=>{
    if (loading?.failed) {
      stopLoading();
      ready.textContent=t('Ready','Prêt');
      prepare(local());
    } else if (!ready.disabled) edit({ready:!local().ready});
  };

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
  const healthPanel=document.createElement('section');
  healthPanel.id='room-health';
  healthPanel.setAttribute('aria-live','off');
  healthPanel.hidden=true;
  healthPanel.innerHTML=`
    <div class="health-head"><strong>${t('Match health','État de la partie')}</strong><button type="button" id="room-report">${t('Save report','Enregistrer le rapport')}</button></div>
    <div id="room-rates"></div>
    <p id="room-alert" hidden></p>
    <div id="room-input-head" hidden>
      <span>${t('Player','Joueur')}</span><span>${t('Route · RTT · Jitter','Liaison · RTT · Gigue')}</span>
      <span class="input-columns"></span>
    </div>
    <div id="room-links"></div>
    <p>${t('Input p95 covers 10 s. Counts start at join. Local reports exclude names and links.',
      'Délai p95 sur 10 s. Compteurs depuis la connexion. Rapports locaux sans noms ni liens.')}</p>`;
  panel.insertBefore(healthPanel,manager);
  let monitor=hostMonitor(),remote=[],receivedAt=-Infinity,sharedAt=-Infinity,lastShared='';
  let readout='',liveLinks=[];
  function download(data,filename){
    const file=new Blob([JSON.stringify(data,null,2)+'\n'],{type:'application/json'});
    const a=document.createElement('a');
    a.download=filename;
    a.href=URL.createObjectURL(file);
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  }
  healthPanel.querySelector('#room-report').onclick=()=>{
    if(monitor.sampled)download(monitor.report(),'frimas-network.json');
  };
  const guestInputs=()=>session.role==='guest'?inputReport?.():undefined;
  // Guests explicitly opt in for this connection and match. No URL,
  // saved preference, seat replacement or rematch inherits their choice.
  const share=find('share-inputs');
  let canShare=false,lastInputShare=-Infinity;
  function resetSharing(){
    share.checked=false;
    lastInputShare=-Infinity;
  }
  function updateSharing(){
    if(!canShare || lobby?.stage!=='playing')return;
    if(!share.checked){
      send({type:'inputHealth',match:lobby.match,clear:true});
      lastInputShare=-Infinity;
    }
  }
  share.onchange=updateSharing;
  function toggleSharing(){
    if(!canShare || lobby?.stage!=='playing')return false;
    share.checked=!share.checked;
    updateSharing();
    return true;
  }
  function shareSample(info,now){
    if(!canShare || !share.checked || lobby?.stage!=='playing' ||
        now-lastInputShare<1800)return;
    const summary=inputSummary(info,guestInputs());
    if(!summary)return;
    send({type:'inputHealth',match:lobby.match,...summary});
    lastInputShare=now;
  }
  function saveInputs(){
    const data=guestInputs();
    if(!data?.routes.length)return false;
    download(data,'frimas-input.json');
    return true;
  }
  const saveButton=find('input-report');
  saveButton.onclick=saveInputs;
  function inputMeter(){
    const data=guestInputs();
    if(!data?.routes.length)return '';
    let stalls=0,late=0;
    const paths=data.routes.map(link=>{
      stalls+=link.stalls;
      late+=link.late;
      return routeName(link.route)+' '+(link.ackP95Ms===null?'–':link.ackP95Ms+' ms');
    });
    const timing=data.relayLast10s;
    const ms=v=>Number.isFinite(v)?v+' ms':'–';
    const costs=timing?'\n'+t('Queue / HTTP / Sites p95','File / HTTP / Sites p95')+' · 10 s'+
      '\n'+[timing.queueP95Ms,timing.httpP95Ms,timing.serviceP95Ms].map(ms).join(' / '):'';
    return '\n'+t('Input p95 since joining','Délai p95 depuis la connexion')+
      '\n'+paths.join(' · ')+costs+
      '\n'+t('Stalls ≥1 s','Pauses ≥1 s')+'  '+stalls+' · '+t('Late >3 s','Retards >3 s')+'  '+late+
      '\n'+t('Shift + F6 · Save local report','Maj + F6 · Enregistrer le rapport local')+
      (canShare?'\n'+(share.checked?t('F8 · Stop sharing stats with host','F8 · Arrêter le partage avec l’hôte'):
        t('F8 · Share delay and counts with host','F8 · Partager délais et compteurs avec l’hôte')):'');
  }
  const quality=health=>({
    checking:t('Checking','Vérification'),weak:t('Unstable','Instable'),
    stalled:t('No response','Sans réponse'),good:t('Good','Bonne')
  })[health]??t('Checking','Vérification');
  function label(link){
    if(!link)return quality('checking');
    const ms=Number.isFinite(link.rttMs)?' · '+Math.round(link.rttMs)+' ms':'';
    const hint=link.health==='good'?'':' · '+quality(link.health);
    return routeName(link.peerRoute)+ms+hint;
  }
  function warningText(warning){
    return warning==='host'?t('Host under load','Hôte surchargé'):
      warning==='link'?t('Unstable connection','Connexion instable'):'';
  }
  const headings=[t('Input p95','Délai p95'),t('Stalls','Pauses'),t('Late','Retards'),
    t('Overflow','Débord.'),t('Switches','Bascules'),t('Age','Âge')];
  const inputHead=healthPanel.querySelector('#room-input-head');
  function columns(values){
    return values.map((value,i)=>{
      const cell=document.createElement('span');
      cell.textContent=value;
      cell.dataset.label=headings[i];
      return cell;
    });
  }
  inputHead.lastElementChild.append(...columns(headings));
  function addReading(row,link,now){
    const reading=monitor.guestInput(link.slot,now);
    const output=document.createElement('span');
    if(reading){
      const {p95Ms,stalls,late,overflow,routeChanges,ageMs}=reading;
      output.className='input-columns shared-inputs';
      output.append(...columns([p95Ms===null?'–':p95Ms+' ms',stalls,late,overflow,routeChanges,
        Math.floor(ageMs/1000)+' s']));
      output.classList.toggle('delayed',p95Ms>(link.peerRoute==='Direct'?150:350));
    }else{
      output.className='no-inputs';
      output.textContent=t('No shared data','Aucune donnée partagée');
    }
    row.append(output);
  }
  function paintHealth(){
    healthPanel.hidden=session.role!=='host' || !monitor.sampled;
    if(healthPanel.hidden || panel.hidden)return;
    const alert=healthPanel.querySelector('#room-alert');
    alert.hidden=!monitor.warning;
    alert.textContent=warningText(monitor.warning)+' · '+(monitor.warning==='host'?
      t('Keep this tab active and close other busy apps.','Gardez cet onglet actif et fermez les applications exigeantes.'):
      t('Check the affected player’s route below.','Vérifiez la connexion du joueur touché ci-dessous.'));
    healthPanel.querySelector('#room-rates').textContent=readout;
    const list=healthPanel.querySelector('#room-links');
    const now=performance.now();
    inputHead.hidden=!liveLinks.length;
    list.replaceChildren(...liveLinks.map(link=>{
      const row=document.createElement('div');
      row.dataset.health=link.health;
      const p=lobby?.players.find(p=>p.slot===link.slot)??lobby?.players[1];
      const who=document.createElement('b');
      who.textContent=p?actor(p):guest;
      if(p)row.style.order=(p.team==='OPS'?0:5)+Number(p.seat.slice(4));
      const route=document.createElement('span');
      const ms=value=>Number.isFinite(value)?Math.round(value)+' ms':'–';
      route.className='health-route';
      route.dataset.label=t('Route · RTT · Jitter','Liaison · RTT · Gigue');
      route.textContent=routeName(link.peerRoute)+' · '+ms(link.rttMs)+' · '+ms(link.jitterMs);
      route.title=quality(link.health);
      row.append(who,route);
      addReading(row,link,now);
      return row;
    }));
  }
  function sample(info,state,gap,now) {
    if(session.role==='guest' && state?.status==='playing')shareSample(info,now);
    if(session.role!=='host' || !state)return '';
    const warning=monitor.sample(info,state,gap,now);
    const fmt=(n,digits)=>Number.isFinite(n)?n.toFixed(digits):'–';
    readout=t('Upload','Envoi')+' '+fmt(info.uploadBps*8/1e6,2)+' Mbit/s · '+
      fmt(state.serverHz||null,1)+' Hz · '+fmt(state.stepP99Ms||null,1)+' ms p99';
    const peers=info.peers??(info.peerRoute?[{...info,slot:1}]:[]);
    liveLinks=lobbyLinks(peers);
    for(const link of liveLinks)link.jitterMs=peers.find(p=>p.slot===link.slot)?.jitterMs;
    paintHealth();
    return warningText(warning);
  }
  function refreshPath() {
    if(confirmUntil && confirmUntil<performance.now())resetRelease();
    if (card.hidden) return;
    if(session.role==='host' && lobby?.score)paintHealth();
    syncDiscovery();
    const info=network();
    directControls(info);
    renderChecks(info);
    const via=route(info);
    const lag=Number.isFinite(info?.rttMs) && via!=='Host' ? ' · '+Math.round(info.rttMs)+' ms' : '';
    path.textContent=routeSummary(info)+(format && session.role==='host'?'':lag);
    path.classList.toggle('slow',info?.rttMs>180 || info?.jitterMs>70);
    if(!format || !lobby || lobby.score)return;
    const now=performance.now(),isHost=session.role==='host';
    const playing=lobby.players.filter(p=>p.slot && p.connected);
    const routes=isHost?lobbyLinks(info?.peers):now-receivedAt<6500?remote.slice():[];
    if(!isHost && slot && info){
      const self=lobbyLinks([{...info,slot,peerRoute:info.route}])[0];
      if(self)routes.splice(0,routes.length,...routes.filter(p=>p.slot!==slot),self);
    }
    const links=routes.filter(p=>playing.some(other=>other.slot===p.slot));
    if(isHost && links.length && now-sharedAt>=1800){
      const key=JSON.stringify(links);
      if(key!==lastShared || now-sharedAt>=4000){
        send({type:'links',links});
        lastShared=key;
        sharedAt=now;
      }
    }
    for(const {slot:num,signal} of rows){
      const active=playing.some(p=>p.slot===num);
      const link=links.find(p=>p.slot===num);
      signal.hidden=!active;
      if(active){
        signal.dataset.health=link?.health??'checking';
        signal.textContent=label(link);
        signal.title=quality(link?.health);
      }
    }
    const status=connectionCheck(links,playing.length);
    const check=find('check');
    check.dataset.health=status;
    check.textContent={
      waiting:t('Connections will be checked as players join.','Les connexions seront vérifiées à l’arrivée des joueurs.'),
      checking:t('Checking connections…','Vérification des connexions…'),
      good:t('Connection check passed','Connexions vérifiées'),
      weak:t('High delay or unstable link. You can still start.','Délai élevé ou lien instable. Vous pouvez quand même commencer.'),
      stalled:t('A player is not responding. Wait for reconnection.','Un joueur ne répond plus. Attendez la reconnexion.'),
    }[status];
  }
  setInterval(refreshPath,1000);
  function display(connection) {
    const eligible=session.role==='host' && !!navigator.wakeLock &&
      ['waiting','playing','ended'].includes(connection);
    if (guard.hidden===eligible) {guard.hidden=!eligible;wake()}
    const visible=!!lobby && lobby.stage!=='playing' && ['waiting','ended'].includes(connection);
    card.hidden=!visible;
    notice.classList.toggle('room-open',visible);
    if (!visible) {
      if(connection!=='playing'){manager.hidden=true;healthPanel.hidden=true}
      return;
    }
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
      const readyCount=lobby.players.filter(p=>p.ready && p.connected).length;
      if(!ended)find('format').textContent=lobby.players.filter(p=>p.connected).length+'/'+lobby.players.length+
        t(' connected',' en ligne')+' · '+readyCount+
        t(' ready',readyCount===1?' prêt':' prêts')+' · '+(format.bots?t('Bots fill open seats','Bots aux places libres'):t('Players only','Joueurs seulement'))+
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
      if(format)row.style.order=(p.team==='OPS'?0:5)+Number(p.seat.slice(4));
      rows[i].signal.hidden=true;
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
    picker.show(ended ? null : player?.team,player?.operator,counting || !!player?.ready);
    find('sharing').hidden=!player || !canShare || ended;
    find('check').hidden=!format || ended;
    team.parentElement.hidden=!!format;
    assign.parentElement.hidden=!format;
    if(player && format && !ended){
      options(assign,[player,...available()],seatName,slot);
      assign.disabled=!Number.isInteger(lobby.revision) || counting || pending || assign.options.length===1;
      assign.title=t('Changing seats resets everyone’s ready check.','Changer de place annule toutes les confirmations.');
    }
    if(format && isHost)renderTools();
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
      prepare(player);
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
    if(isHost && ended)paintHealth();
    saveButton.hidden=!ended || !guestInputs()?.routes.length;
    if (isHost && !format) {
      const peer=lobby.players[1];
      panel.hidden=false;
      if (peer.connected && panel.querySelector('#invite-link').value) session.updateLink({});
      panel.querySelector('#private-invite').hidden=peer.connected;
    }
    refreshPath();
  }
  return {
    preferences,display,sample,seatError,inputMeter,saveInputs,hostDiscovery,toggleSharing,
    inputHealth(packet){
      if(session.role!=='host' || lobby?.stage!=='playing' || packet.match!==lobby.match)return;
      monitor.receive(packet,performance.now());
      if(packet.clear)paintHealth();
    },
    hostChecks(packet){
      if(session.role!=='host' || !eligible() || !Array.isArray(packet.rows))return;
      reports=packet.rows;
      renderChecks();
    },
    links(packet){
      if(session.role==='host' || !format || !lobby || lobby.stage==='playing')return;
      remote=lobbyLinks(packet.links);
      receivedAt=performance.now();
      refreshPath();
    },
    welcome(packet){
      stopLoading();
      resetSharing();
      canShare=session.role==='guest' && packet.inputReports===true;
      clearChecks();
      mode=packet.mode;fair=packet.fairPlay===true;lobby=undefined;
      // A transport reconnect in this document keeps the local selection.
      // Opening a new invitation or reloading starts with discovery off.
      if(stun.checked && session.role==='guest')transport()?.setDiscovery(true);
      slot=packet.slot;format=packet.format;
      if(format && session.role==='host')panel.prepend(candidates);
      pending=false;remote=[];sharedAt=receivedAt=-Infinity;lastShared='';
      error.hidden=true;
      notice.classList.toggle('custom-room',!!format);
    },
    invite(packet){session.newInvite(packet);},
    update(packet) {
      if(lobby && lobby.match!==packet.match){
        monitor=hostMonitor();
        resetSharing();
        healthPanel.hidden=true;
      }
      if(lobby?.revision!==packet.revision)resetRelease();
      if(lobby?.stage==='setup' && packet.stage!=='setup')clearChecks();
      lobby=packet;
      if (packet.stage==='playing') stopLoading();
      pending=false;
      error.hidden=true;
      if (format){
        session.roster(packet);
        renderTools();
      }
      else if (session.role==='host' && packet.stage!=='playing')
        session.state({status:'waiting',peerReserveMs:packet.players[1].reserveMs});
      return local()?.seat;
    },
    get enabled(){return !!lobby;},
    nickname(id){return lobby?.players.find(p=>p.seat===id)?.name;},
    operator(id,team){
      const selected=lobby?.players.find(p=>p.seat===id)?.operator;
      const uniforms=roster[team];
      return uniforms.includes(selected) ? selected : uniforms[Number(id.slice(4))%uniforms.length];
    },
    pathText(info){return routeSummary(info);},
  };
}
