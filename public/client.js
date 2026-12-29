// This entry point is injected only for multiplayer. It owns the
// controls before spectator.js registers its shortcuts in the capture phase.
import { MATCH_ROUND_CONFIG } from '/engine/rules/config.js';
import {roundBuyItems} from '/engine/rules/simulation.js';
import {hostageStatus} from '/engine/interface.js';
import {roundConfig} from '/engine/simulation/round.js';
import {createBuyMenu} from '/engine/buy-menu.js';
import {createMouseLook} from '/engine/mouse-look.js';
import {createMatchMenu} from './match-menu.js';
import {CP_WEAPON_DATA} from '/engine/combat/arsenal.js';
import {lowAmmoLimit} from '/engine/combat/firearms.js';
import {createSlotPicker, prefs} from '/engine/combat/slots.js';
import {createNetworkRadio} from '/engine/radio-ui.js';
import { privateMatch } from './private.js';
import { createSocket, createRoomUI } from './connection.js';
import { createView } from './view.js';
import { VintageAssets } from '/engine/sprites/atlas.js';
import { createOperatorPicker } from '/engine/sprites/operator-picker.js';
import { createReconciliation } from './reconciliation.js';

const version=document.querySelector('meta[name="chokepoint-network"]')?.content;
const protocol=7;
const sites=!!createRoomUI;
let roomUI,format,slot,customSeats;
const nickname=id=>roomUI?.nickname(id);
// Keep actor IDs stable for prediction. Players see the same one-based
// seat label in the lobby, on the scoreboard and on the current side.
const seatLabel=p=>format && p ? p.team+' '+(1+Number(p.id.slice(4))) : p?.id;
if (sites) {
  const lang=new URLSearchParams(location.search).get('lang');
  if (lang==='fr'||lang==='en') window.CZMapLanguage?.choose(lang);
  document.documentElement.lang=window.CZMapLanguage?.language==='fr'?'fr-CA':'en';
}
const params = new URLSearchParams(location.search);
const mode = params.get('localMatch'), mapId = params.get('map');
const variant=params.get('variant') ?? 'defusal', rescue=variant==='hostage';
let mapName;
const { t, itemName, putIcon, killFeed } = window.CPCombatUI;
const root = document.createElement('section');
root.id = 'cp-local';
root.tabIndex = -1;
root.className = 'cp-round-ui';
root.dataset.spectatorWorld = '';
root.innerHTML = `
  <section class="local-notice" role="status" hidden>
    <small><b></b> &nbsp; / &nbsp; ${rescue ? t('HOSTAGE RESCUE','SAUVETAGE D’OTAGES') : t('BOMB DEFUSAL', 'DÉSAMORÇAGE')}</small>
    <strong></strong><span></span>
    <a target="_blank" rel="noopener" hidden>${t('Open second client', 'Ouvrir le deuxième client')} ↗</a>
  </section>
  <div class="local-playing" hidden>
    <div class="cp-match-score">
      <span class="match-team-score"></span><strong class="match-clock"></strong><span class="match-team-score"></span>
    </div>
    <p class="cp-match-status"></p>
    <div class="match-navigation">
      <div class="local-label"><b></b> <span></span></div>
      <button type="button" id="open-match-menu" aria-haspopup="dialog"><span>${t('Esc','Échap')} · </span>Menu</button>
    </div>
    <div class="cp-match-corner"></div>
    <div class="match-player-info">
      <button type="button" class="cp-match-money" hidden></button>
      <div class="match-vitals">
        <span class="match-vital"><svg class="match-icon"><use href="/assets/hud/symbols.svg#medkit"/></svg><b></b></span>
        <span class="match-vital"><svg class="match-icon"><use href="/assets/hud/symbols.svg#vest"/></svg><b></b></span>
        <span class="match-kit"></span>
      </div>
    </div>
    <div class="match-ammo">
      <small class="match-ammo-cue"></small>
      <div class="cp-held"><i></i><span class="match-weapon-name"></span></div>
      <div class="match-ammo-row"><b></b><span></span></div>
    </div>
    <section class="cp-match-scoreboard" hidden></section>
    <div class="cp-match-prompt" hidden><span></span><progress max="1"></progress></div>
    <div class="local-help" hidden></div>
    <span class="local-mouse"></span>
    <output class="local-network" aria-live="off" hidden></output>
    <p class="local-feedback" role="status" hidden></p>
  </div>`;

document.body.append(root);
const el = selector => root.querySelector(selector);
const notice = el('.local-notice'), playing = el('.local-playing');
const localDownload=sites ? null : document.createElement('div');
if (localDownload) notice.append(localDownload);
const feed = killFeed(el('.cp-match-corner'), player => (player.human && nickname(player.id)) || seatLabel(player));
const help = el('.local-help'), board = el('.cp-match-scoreboard');
let boardKey, pinned=false, tabHeld=false;
const mouse=createMouseLook(root,useMouseFallback);
let menuUnlockPending=false, resumeAfterUnlock=false;
const look = {yaw:0,pitch:0};
let view, prediction, socket, token, seat, state, me, seq = 0, retryAt = 0, connection = 'loading';
let lastFrame = performance.now(), mouseFallback = false;
const locked = () => document.pointerLockElement === root;
function sendControl(packet) {
  if (socket?.readyState===WebSocket.OPEN) socket.send(JSON.stringify(packet));
}
const session=privateMatch({mode,root,notice,t,release,sites,send:sendControl,onDismiss:afterManagement});
let matchMenu,returnToMenu=false,departing=false;
const menuOpen=()=>buyMenu.open || matchMenu?.visible || session?.managing || departing;
const active = () => connection === 'playing' && !menuOpen() && me?.alive && !document.hidden;
const viewer=()=>session?.role==='spectator';
const flyingKeys=new Set(['KeyW','KeyA','KeyS','KeyD','KeyE','KeyQ','ArrowUp','ArrowDown','ArrowLeft','ArrowRight']);
const grenades = ['frag_grenade','stun_grenade','smoke_grenade'];
const buys = {
  KeyN:'rebuy', Digit7:grenades[0], Digit8:grenades[1], Digit9:grenades[2],
  Digit0:'defusal_kit',
};

const playerHelp=[
  ['Tab',t('Team stats','Tableau des scores')], ['M / Alt',t('Radar mode / overview','Mode du radar / vue d’ensemble')],
  ['WASD',t('Move','Se déplacer')], [t('Shift','Maj'),t('Walk','Marcher')],
  ['Ctrl',t('Crouch','S’accroupir')], [t('Space','Espace'),t('Jump','Sauter')],
  ['← ↑ ↓ →',t('Aim','Viser')], [t('LMB / Enter','Clic G / Entrée'),t('Fire','Tirer')],
  [t('Hold RMB','Maintenir le clic droit'),t('Aim · Tap for sniper zoom','Viser · Clic pour la lunette de précision')],
  ['T',t('Suppressor / burst / scope','Silencieux / rafale / lunette')], ['R',t('Reload','Recharger')],
  ['E',rescue ? t('Hold to escort or reassure','Maintenir pour escorter ou rassurer') : t('Use · Plant · Defuse','Utiliser · Poser · Désamorcer')],
  ['1 / 2 / 3',t('Primary / Pistol / Knife','Principale / Pistolet / Couteau')],
  rescue ? ['4',t('Cycle grenades','Changer de grenade')] : ['4 / 5',t('Cycle grenades · Hold fire to prime / C4','Grenades · Maintenir le tir pour dégoupiller / C4')],
  [t('Wheel / Q','Molette / Q'),t('Cycle inventory / Last item','Parcourir l’inventaire / Dernier objet')],
  ['Z / X / C',t('Radio · Tab + R to mute','Radio · Tab + R pour couper le son')],
  ['B / O',t('Buy menu / Equipment','Menu d’achat / Équipement')],
  ['F1 / F2',t('Auto-buy / Re-buy','Achat auto / Racheter')],
  ['7 / 8 / 9',t('Buy frag / flash / smoke','Acheter frag / flash / fumée')],
  ...(rescue ? [] : [['0',t('Buy defusal kit','Acheter une trousse')]]), [', / .',t('Buy primary / pistol ammo','Acheter munitions / pistolet')],
];
function showHelp(pressed) {
  help.hidden=!pressed || !board.hidden;
  if (help.hidden) return;
  showControls(help);
}
function showControls(container) {
  const controls=me?.alive ? [...playerHelp,[
    (Object.values(prefs).includes('KeyG') ? '' : 'G, ')+t('Backspace / H','Retour arrière / H'),
    rescue ? t('Drop weapon','Lâcher l’arme') : t('Drop weapon / C4','Lâcher arme / C4'),
  ],[
    prefs.ping==='Mouse1' ? t('Middle click','Clic du milieu') : prefs.ping?.replace(/^Key/,'') || '—',
    t('Contextual ping','Signal contextuel'),
  ]] : [
    [t('Space / Shift + Space','Espace / Maj + Espace'),t('Next / previous player','Joueur suivant / précédent')],
    ['V',t('Change camera','Changer de caméra')],
    [t('Drag / scroll','Glisser / molette'),t('Orbit / zoom','Pivoter / zoomer')],
    ['H',t('Hide or show HUD','Masquer ou afficher l’interface')],
    ['Tab',t('Team stats','Tableau des scores')],
    ...(viewer() ? [
      ['WASD',t('Fly with both teams selected','Vol libre avec les deux équipes')],
      ['E / Q',t('Fly up / down','Monter / descendre')],
    ] : []),
  ];
  controls.unshift([t('Esc','Échap'),t('Match menu','Menu de partie')],
    ['F3 / F6',t('Options / Network stats','Options / Statistiques réseau')]);
  if (session?.role==='host') controls.push(['I',t('Manage match','Gérer la partie')]);
  container.replaceChildren();
  for (const [keys,hint] of controls) {
    const key=document.createElement('kbd');
    key.textContent=keys;
    const text=document.createElement('span');
    text.textContent=hint;
    container.append(key,text);
  }
}

// Read-only QA diagnostics. Never publish the reconnect credential or socket.
Object.defineProperty(window, '__localMatch', {value:Object.freeze({
  get room(){return session?.room;}, get role(){return session?.role;},
  get slot(){return slot;}, get format(){return format && {...format};},
  get seat(){return seat;}, get tick(){return state?.tick;}, get ack(){return state?.ack;},
  get seq(){return seq;}, get status(){return state?.status;}, get connection(){return connection;},
  get state(){return structuredClone(state);},
  get network(){return socket?.diagnostics?.();},
  get prediction(){return prediction?.diagnostics();},
})});

function write(node, text) {
  if (node.textContent !== String(text)) node.textContent = text;
}
// Optional, local-only diagnostics. The server reports its own clock and
// step costs. A frozen tab must never count as a sample of display speed.
const meter=el('.local-network');
let meterAt=0,frames=0,lastStateAt=0;
let routeLabel,routeAt=0;
function connectionHealth(info,gap) {
  const direct=info.peerRoute==='Direct' || info.route==='Direct';
  const missed=direct ? info.missedProbes : info.recentFailures;
  const attempts=direct ? info.probes : info.recentRequests;
  const rate=attempts ? missed/attempts : undefined;
  const slow=gap>400 || info.rttMs>180 || info.jitterMs>70 || (attempts>=5 && rate>.05);
  const loss=direct?t('Missed probes','Sondes perdues'):t('Relay errors','Erreurs du relais');
  return {slow,label:loss+'  '+(attempts ? missed+'/'+attempts+' ('+Math.round(100*rate)+'%)':'–')};
}
function updateNetwork(now) {
  if (roomUI && now-routeAt>=1000 && connection==='playing') {
    routeAt=now;
    const info=socket.diagnostics() ?? {route:'Host'};
    const stalled=now-lastStateAt>1200;
    const alert=roomUI.sample(info,state,now-lastStateAt,now);
    const lag=Number.isFinite(info.rttMs) ? ' '+Math.round(info.rttMs)+' ms' : '';
    write(routeLabel,stalled ? t('Waiting for update…','En attente de données…') : roomUI.pathText(info)+lag+(alert?' · '+alert:''));
    const health=connectionHealth(info,now-lastStateAt);
    routeLabel.classList.toggle('slow',health.slow || !!alert);
    routeLabel.dataset.signal=stalled ? 'waiting' : health.slow || alert ? 'weak' : 'ok';
  }
  if (meter.hidden || !state || document.hidden || connection!=='playing') return;
  frames++;
  if (now-meterAt<500) return;
  const predicted=prediction.diagnostics();
  const hz=state.serverHz, p99=state.stepP99Ms;
  const fmt=(value,digits=0)=>Number.isFinite(value) ? value.toFixed(digits) : '–';
  const gap=Math.max(0,now-lastStateAt);
  const info=socket?.diagnostics?.();
  // A custom host can run entirely against bots. Its Worker turnaround
  // is still measurable, but it has no remote RTT or packet loss.
  const localOnly=info?.route==='Host' && !info.peerRoute;
  const rtt=localOnly ? undefined : info?.rttMs ?? state.latencyMs;
  const delay=Number.isFinite(rtt) ? ' · '+fmt(rtt)+' ms RTT' : '';
  const detail=info ? (localOnly ? '' :
    '\n'+t('Jitter','Gigue')+'  '+fmt(info.jitterMs)+' ms · Sites '+fmt(info.relayBytes/1024)+' KiB'+
    '\n'+connectionHealth(info,gap).label+' · 30 s')+
    (Number.isFinite(info.inputMedianMs)?'\n'+t('Input ACK','Commandes confirmées')+
      '  '+fmt(info.inputMedianMs)+' / '+fmt(info.inputP95Ms)+' ms (p50 / p95) · 10 s':'')+
    (Number.isFinite(info.uploadBps)?'\n'+t('Upload','Envoi')+'  '+fmt(info.uploadBps*8/1e6,2)+' Mbit/s'+
        (info.directReconnects?' · '+t('Direct returns','Retours en direct')+' '+info.directReconnects:''):'')+
    (info.relayUnavailable?'\n'+t('Relay unavailable · Stay connected','Relais indisponible · Gardez la connexion'):'') : '';
  meter.classList.toggle('delayed',gap>250 || rtt>180 || p99>1000/60 || (hz>0 && hz<55));
  write(meter,fmt(frames*1000/(now-meterAt))+' FPS'+(info ? ' · '+roomUI.pathText(info) : '')+delay+detail+
    '\n'+t('Server','Serveur')+'  '+fmt(hz || null,1)+' Hz · '+fmt(p99 || null,2)+' ms p99'+
    '\n'+t('Snapshot age','État reçu il y a')+'  '+fmt(gap)+' ms'+
    (me?.alive ? '\n'+t('Pending','En attente')+'  '+predicted.pending+' · '+'Correction'+'  '+
      fmt(predicted.correction*100,1)+' cm' : '')+(roomUI?.inputMeter()??''));
  frames=0;
  meterAt=now;
}

const picker=createSlotPicker({root,loadout:()=>me,active:()=>me?.weapon,
  equip:id=>sample({weapon:id}),hasBomb:()=>state?.objective?.carrier===me?.id});
const radio=createNetworkRadio({playing,board,send:command=>sample({radio:command}),
  state:()=>state,me:()=>me,active,nickname,seatLabel});
const shopConfig=roundConfig(MATCH_ROUND_CONFIG,{
  mode:variant,firearms:Object.keys(MATCH_ROUND_CONFIG.items),
});
const money=el('.cp-match-money'), feedback=el('.local-feedback');
const orders=new Map();
let feedbackTimer, resumeShop=true;
function notify(message,seconds) {
  write(feedback,message);
  feedback.hidden=false;
  clearTimeout(feedbackTimer);
  feedbackTimer=setTimeout(()=>{feedback.hidden=true;},seconds*1000);
}
function orderItem(input) {
  if (!me?.canBuy) return false;
  const seq=send(input);
  if (!seq) return false;
  return new Promise(resolve=>orders.set(seq,{input,resolve}));
}
function cancelOrders() {
  for (const order of orders.values()) order.resolve(null);
  orders.clear();
  feedback.hidden=true;
}
function settleOrders(packet) {
  for (const [seq,{input,resolve}] of orders) {
    if (seq>packet.ack) break;
    orders.delete(seq);
    const quick=input.buy==='autobuy' || input.buy==='rebuy';
    // Quick buys emit a receipt for each component, not a bundle receipt.
    resolve(packet.events.some(event=>event.player===seat &&
      event.type===(input.refund ? 'refund' : 'buy') &&
      (quick || event.item===(input.buy || input.refund))));
  }
}
function releaseForMenu() {
  release();
  if (locked() && !menuUnlockPending) {
    menuUnlockPending=true;
    document.exitPointerLock();
  }
}
const buyMenu=createBuyMenu({
  rounds:{
    get human(){return me;},
    get state(){return state;},
    get canBuy(){return me?.canBuy;},
    items:()=>roundBuyItems(shopConfig,me,{fillReserve:true}),
    refundPrice:id=>me.refundPrices?.[id] ?? 0,
    refund:id=>orderItem({refund:id}),
    buy:(id,{fillReserve})=>orderItem(fillReserve && (id==='primammo' || id==='secammo')
      ? {buy:id,fillReserve:true} : {buy:id}),
  },
  nameOf:p=>(p.human && nickname(p.id)) || p.team+' '+(Number(p.id.slice(4))+1),
  unsupported:id=>id==='ballistic_shield' || id==='nvg',
  notify,
  denied:()=>window.__G?.audio?.emitGameplaySound?.({type:'buy_denied',source:me,local:true}),
  onOpen() {
    feedback.hidden=money.hidden=true;
    releaseForMenu();
  },
  onClose() {
    if (resumeShop && active()) captureMouse({fromMenu:true});
  },
});
playing.append(buyMenu.element);
money.onclick=()=>{if (active()) buyMenu.show();};
function closeShop() {
  resumeShop=false;
  buyMenu.close();
  resumeShop=true;
}
function toggleNetwork() {
  meter.hidden=!meter.hidden;
  frames=0;
  meterAt=performance.now();
}
function openMenu(action) {
  if (connection!=='playing' || session?.managing || departing || matchMenu.visible) return;
  closeShop();
  releaseForMenu();
  window.__G.spectator.clearInput();
  // Do not carry a held touch flight gesture into the menu.
  view.observer.stopFlight();
  matchMenu.open(action);
}
el('#open-match-menu').onclick=()=>openMenu();
function resume() {
  root.focus({preventScroll:true});
  if (active()) captureMouse({fromMenu:true});
}
function afterManagement() {
  if (returnToMenu) {
    returnToMenu=false;
    openMenu('manage');
  } else resume();
}

// A deliberate exit must never enter the socket's automatic retry loop.
// Keep the invitation gateway on its own origin. It has no public lobby.
let exitTimer;
function finishExit() {
  if (connection==='closed') return;
  clearTimeout(exitTimer);
  const host=session?.role==='host';
  session?.finish();
  socket?.forget?.();
  const gateway=['guest','viewer'].includes(new URLSearchParams(location.search).get('private'));
  announce('closed',host?t('Match ended','Partie terminée'):t('You left the match','Vous avez quitté la partie'),
    gateway?t('You can close this tab.','Vous pouvez fermer cet onglet.'):t('Returning to the lobby…','Retour au salon…'));
  socket?.close();
  // The browser host owns the Worker. Give its final messages time to
  // reach Direct and relay clients before unloading the host page.
  if (!gateway) setTimeout(()=>location.replace('/?lang='+t('en','fr')),sites && host?2500:0);
}
function leave() {
  if (departing || connection!=='playing') return;
  departing=true;
  const host=session?.role==='host';
  announce('leaving',host?t('Ending match…','Fin de la partie…'):t('Leaving match…','Départ de la partie…'));
  // An offline relay cannot acknowledge departure. Still let the player
  // exit locally. The normal disconnect deadline bounds any reservation.
  exitTimer=setTimeout(finishExit,5000);
  sendControl({type:host?'cancel':'leave'});
}

function announce(next, headline='', detail='') {
  connection = next;
  root.dataset.connection = next;
  if (next!=='playing') {
    returnToMenu=false;
    matchMenu?.close();
    closeShop();
    picker.reset();
    radio.reset();
    cancelOrders();
  }
  session?.announce(next);
  roomUI?.display(next);
  playing.hidden = next !== 'playing';
  notice.hidden = !playing.hidden;
  if (notice.hidden) {
    // Waiting-room actions can leave focus on a hidden copy button.
    root.focus({preventScroll:true});
    return;
  }
  if (locked()) document.exitPointerLock();
  write(el('.local-notice strong'),headline);
  write(el('.local-notice span'),detail);
  const link = el('.local-notice a');
  link.hidden = !!session || next !== 'waiting';
  if (!link.hidden) link.href = location.href;
}
function updateBoard() {
  if (board.hidden || !state) return;
  const carrier=viewer() ? state.objective.carrier : me.team==='MRC' && state.objective.carrier;
  const key=[seat,carrier,state.score.OPS,state.score.MRC,...state.players.map(p=>
    [p.id,p.team,p.alive,p.human,p.kills,p.deaths,p.points].join(':'))].join('|');
  if (boardKey===key) return;
  boardKey=key;
  function add(parent,tag,text,cls) {
    const node=document.createElement(tag);
    if (text!=null) node.textContent=text;
    if (cls) node.className=cls;
    parent.append(node);
    return node;
  }
  board.replaceChildren();
  for (const team of ['OPS','MRC']) {
    const group=add(board,'div',null,'cp-score-team');
    add(group,'h3',team+' · '+state.score[team]);
    const table=add(group,'table');
    const header=add(table,'tr');
    for (const name of [t('Player','Joueur'),t('K','É'),t('D','M'),t('Objectives','Objectifs')]) add(header,'th',name);
    for (const player of state.players) {
      if (player.team!==team) continue;
      const row=add(table,'tr');
      row.classList.toggle('eliminated',!player.alive);
      row.classList.toggle('local-self',player.id===seat);
      const label=player.human ? nickname(player.id) ||
        (player.id===seat ? t('You','Vous') : t('Player','Joueur')) : 'Bot';
      const name=add(row,'td',label);
      add(name,'span',' · '+seatLabel(player),'local-seat');
      if (player.alive && player.id===carrier && team==='MRC') add(name,'span','C4','cp-score-c4');
      for (const stat of [player.kills,player.deaths,player.points]) add(row,'td',stat);
    }
  }
  radio.scoreboard();
}
function showBoard(show) {
  board.hidden=!show;
  view?.observer.stats.setAttribute('aria-expanded',String(show));
  view?.radar.overview('Tab',show);
  if (show) { help.hidden=true; picker.hide(); radio.close(); updateBoard(); }
}
function spectatorKey(code,reverse) {
  if (code==='Space') view.observer.cycle(reverse ? -1 : 1);
  else if (code==='KeyV') view.observer.toggleCamera();
  else if (code==='KeyH') view.observer.toggleHUD();
  else if (code==='KeyI' && session?.role!=='host') toggleStats();
}
function toggleStats() {
  pinned=!pinned;
  showBoard(pinned || tabHeld);
}
function showHUD() {
  const {phase,remaining,freezeRemaining,score,round,objective} = state;
  const freeze = phase === 'freeze', planted = phase === 'planted';
  const seconds = Math.ceil(Math.max(0,freeze ? freezeRemaining : remaining));
  const time = Math.floor(seconds/60)+'∶'+String(seconds%60).padStart(2,'0');
  const alive=!!me?.alive;
  root.dataset.team = me?.team ?? 'both';
  write(el('.local-label b'),seatLabel(me) ?? seat ?? t('Spectator','Spectateur'));
  const replacements = format ? customSeats.filter(p=>p.reserveMs>0).length :
    Number(state.players.filter(p=>p.human).length===1);
  const grace = state.peerReserveMs>0 ? ' '+Math.ceil(state.peerReserveMs/1000)+' s' : '';
  write(el('.local-label span'),(me && !format ? me.team+' · ' : '')+t('Round ','Manche ')+round +
    (state.fairPlay ? t(' · Limited visibility',' · Visibilité limitée') : '')+
    (replacements>1 ? ' · '+replacements+t(' bot substitutes',' robots remplaçants') :
      replacements ? t(' · Bot substitute',' · Robot remplaçant')+grace : ''));
  write(el('.match-team-score'),'OPS '+score.OPS);
  write(el('.match-team-score:last-child'),score.MRC+' MRC');
  write(el('.match-clock'),(planted ? 'C4 ' : '')+time);
  el('.match-clock').classList.toggle('urgent',planted);
  const phaseLabel = phase === 'roundEnd' ? (state.winner === 'draw' ? t('Draw','Nulle') :
    state.winner+' · '+t('Round won','Manche gagnée')) : !me ? '' : !alive ? t('Eliminated','Éliminé') :
    freeze && localDownload?.textContent ? localDownload.textContent :
    freeze && state.preparing ? (state.assetRevision ? t('Preparing gear…','Préparation de l’équipement…') :
      t('Waiting for players…','En attente des joueurs…')) :
    freeze ? t('B · Buy menu','B · Menu d’achat')+' '+t('O · Equipment','O · Équipement') :
    rescue && phase==='live' ? hostageStatus(objective,me,t) : '';
  write(el('.cp-match-status'),phaseLabel);
  el('.cp-match-status').hidden = !phaseLabel;
  updateBoard();
  radio.update();
  el('.match-player-info').hidden=el('.match-ammo').hidden=!alive;
  if (alive) showEquipment(objective);
  else {
    el('.cp-match-prompt').hidden=true;
    el('.local-mouse').hidden=true;
  }
  for (const event of state.events) {
    if (event.type === 'death') feed.death(event,state.players,seat);
  }
}
function showEquipment(objective) {
  const mag = me.ammo?.[me.weapon];
  const gun = CP_WEAPON_DATA.guns[me.weapon];
  const held = grenades.includes(me.weapon) ? me.weapon : null;
  write(el('.match-vital b'),Math.max(0,Math.ceil(me.health)));
  el('.match-vital').classList.toggle('critical',me.health < 30);
  write(el('.match-vital:nth-child(2) b'),Math.ceil(me.armor));
  write(el('.match-kit'),objective.carrier === seat ? 'C4' : me.hasDefusalKit ? t('Kit','Trousse') : '');
  money.hidden=buyMenu.open || !(me.canBuy || !board.hidden);
  write(money,'$'+Math.floor(me.money)+(me.canBuy ? t(' · B Buy',' · B Acheter') : ''));
  const low=!!gun && mag?.ammo<=lowAmmoLimit(gun.magSize);
  el('.match-ammo').classList.toggle('low',low);
  let cue='';
  if (held) cue=me.movement?.heldGrenade ? t('Release to throw','Relâcher pour lancer') :
    t('Hold fire to prime','Maintenir le tir pour dégoupiller');
  else if (me.weapon==='c4') cue=t('Hold E or fire to plant','Maintenir E ou le tir pour poser');
  else if (gun && mag) {
    // HUD updates run on receipt, before this snapshot's first rendered frame.
    const switching=me.silencerUntil==null ? view.weaponView.switching : me.silencerUntil>state.elapsed;
    if (me.reload) cue=t('Reloading','Recharge');
    else if (switching) cue=t('Switching suppressor','Réglage du silencieux');
    else if (low && mag.reserve>0) cue=t('R · Reload','R · Recharger');
    else if (!mag.ammo) cue=t('Empty','Vide');
    else if (mag.burst) cue=t('Burst','Rafale');
    else if (mag.silenced) cue=t('Suppressed','Silencieux');
  }
  write(el('.match-ammo-cue'),cue);
  putIcon(el('.cp-held i'),me.weapon,'stats',{suppressed:mag?.silenced});
  write(el('.match-weapon-name'),itemName(me.weapon,true));
  write(el('.match-ammo-row b'),held ? me.grenades[held] : gun ? mag?.ammo ?? '' : '');
  write(el('.match-ammo-row span'),gun && mag ? '/ '+mag.reserve : '');
  const target=objective.hostages?.find(h=>h.id===objective.target);
  el('.cp-match-prompt').hidden = !target && (objective.actor !== seat || !objective.required);
  if (target) {
    write(el('.cp-match-prompt span'),target.fear==='panic' ?
      t('Hold E to reassure','Maintenir E pour rassurer') : t('Hold E to escort','Maintenir E pour escorter'));
    el('.cp-match-prompt progress').value=target.actor===seat ? target.progress/shopConfig.hostageUseTime : 0;
  } else if (objective.actor === seat && objective.required) {
    write(el('.cp-match-prompt span'),objective.action === 'plant' ? t('Planting','Pose') : t('Defusing','Désamorçage'));
    el('.cp-match-prompt progress').value = objective.progress/objective.required;
  }
  write(el('.local-mouse'),t('Click to aim · Tab for scores · F4 for controls','Cliquer pour viser · Tab pour les scores · F4 pour les commandes'));
  el('.local-mouse').hidden = locked() || mouseFallback || !help.hidden || !board.hidden || menuOpen();
}

const keys = new Set(), taps = new Set();
const down = key => keys.has(key) || taps.has(key);
const actions = new Set([
  'KeyW','KeyS','KeyA','KeyD','KeyE','KeyR','KeyT','KeyG','KeyH','Backspace',
  'ArrowLeft','ArrowRight','ArrowUp','ArrowDown','ControlLeft','ControlRight',
  'ShiftLeft','ShiftRight','Space','Enter','NumpadEnter','Tab','F4',
  ...Object.keys(buys),
]);
function clearInput() {
  keys.clear();
  taps.clear();
  mouse.reset();
  resumeAfterUnlock=false;
}
function send(input) {
  if (me?.alive && connection === 'playing' && socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < 16384) {
    socket.send(JSON.stringify({type:'input',seq:++seq,input,viewTick:view.viewTick}));
    prediction.predict(seq,input);
    return seq;
  }
}
function release() {
  clearInput();
  picker.hide();
  radio.close();
  help.hidden=true;
  mouseFallback=false;
  root.classList.remove('free-aim');
  pinned=tabHeld=false;
  showBoard(false);
  send({});
  prediction?.reset();
}
function turn(dx,dy) {
  const angle = look.yaw-dx;
  look.yaw = Math.atan2(Math.sin(angle),Math.cos(angle));
  look.pitch = Math.max(-Math.PI/2,Math.min(Math.PI/2,look.pitch-dy));
}

function sample(command) {
  if (!active()) return;
  const input = {
    ...look,
    forward:Number(down('KeyW'))-Number(down('KeyS')),
    right:Number(down('KeyD'))-Number(down('KeyA')),
    walk:down('ShiftLeft') || down('ShiftRight'),
    crouch:down('ControlLeft') || down('ControlRight'),
    jump:down('Space'), reload:down('KeyR'), interact:down('KeyE'),
    fire:down('mouse0') || down('Enter') || down('NumpadEnter'), ...command,
  };
  // Send edges for purchases and drops, held state for everything else.
  // A short tap between two samples must still reach the host once.
  for (const key of taps) {
    if (buys[key]) input.buy = buys[key];
    if (key === 'KeyG' || key === 'Backspace' || key === 'KeyH')
      input.drop = key === 'KeyH' || me.weapon==='c4' ? 'bomb' : 'weapon';
  }
  if (grenades.includes(me.weapon)) {
    if (input.fire) input.grenade=me.weapon;
    input.fire=false;
  } else if (me.weapon==='c4') {
    input.interact ||= input.fire;
    input.fire=false;
  } else view.weaponView.intent(input,me,state,down('mouse2'),taps.has('KeyT'));
  send(input);
  taps.clear();
}
for (const name of ['keydown','keyup']) {
  window.addEventListener(name, event=>{
    const code = event.code;
    if (code==='Escape' && name==='keydown' && !event.repeat && unlockFrame) {
      cancelAnimationFrame(unlockFrame);
      unlockFrame=0;
      // Pointer unlock arrived before the radio's Escape keydown.
      if (radioUnlock) {
        event.stopImmediatePropagation();
        event.preventDefault();
        resume();
        return;
      }
    }
    if (matchMenu?.visible) {
      // Keep Tab, Enter and native sliders/selects available to the dialog.
      event.stopImmediatePropagation();
      matchMenu.key(event);
      return;
    }
    if (roomUI && event.target.id==='room-name' && code==='Enter' && !event.isComposing) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (name==='keydown') event.target.blur();
      return;
    }
    if (connection==='playing' && !meter.hidden && !session?.managing && !event.metaKey &&
        !event.altKey && !event.ctrlKey && !event.shiftKey && code==='F8' &&
        name==='keydown' && !event.repeat && roomUI?.toggleSharing()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (connection==='playing' && !session?.managing && !event.metaKey && !event.altKey &&
        (code==='F6' || code==='F3')) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (name==='keydown' && !event.repeat) {
        if (code==='F6' && !meter.hidden && event.shiftKey && roomUI?.saveInputs()) return;
        if (code==='F3') openMenu('options');
        else toggleNetwork();
      }
      return;
    }
    if (name==='keydown' && connection==='playing' && me?.alive && !session?.managing &&
        !event.metaKey && !event.altKey && !event.ctrlKey &&
        buyMenu.keydown(code==='KeyP' ? {code:'KeyB',repeat:event.repeat} : event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (buyMenu.open) {
      event.stopImmediatePropagation();
      return;
    }
    // Let the game's radar handle its own toggle, overview and drone keys.
    if (code==='AltLeft' || code==='AltRight') return;
    // Always release held controls, even when a modifier was pressed later.
    if ((event.metaKey || event.altKey) && name==='keydown') return;
    if ((code==='KeyM' || code==='KeyU') && active()) return;
    // Free flight belongs to the neutral observer and never sends inputs.
    if (viewer() && flyingKeys.has(code) && (name==='keyup' ||
        (connection==='playing' && window.__G.spectator.mode==='ghost' && !(event.target.closest?.('select') && code.startsWith('Arrow'))))) return;
    // Consume the remaining shortcuts before the offline observer sees them.
    event.stopImmediatePropagation();
    if (session?.role==='host' && connection==='playing' &&
        (code==='KeyI' || (code==='Escape' && session.managing))) {
      event.preventDefault();
      if (name==='keydown' && !event.repeat) session.toggle();
      return;
    }
    if (session?.managing || connection !== 'playing') return;
    if (name==='keydown' && active()) mouse.retryCapture(event);
    if (name==='keydown' && radio.keydown(event)) {
      if (code==='Escape') radioEscapeAt=performance.now();
      picker.hide();
      event.preventDefault();
      return;
    }
    if (code==='Escape') {
      event.preventDefault();
      if (name==='keydown' && !event.repeat) openMenu();
      return;
    }
    if (name==='keydown' && active() && board.hidden && picker.key(event)) {
      event.preventDefault();
      return;
    }
    if (code==='KeyG' && Object.values(prefs).includes(code)) return;
    if (!me?.alive && ['Space','KeyV','KeyH','KeyI'].includes(code)) {
      event.preventDefault();
      if (name==='keydown' && !event.repeat) spectatorKey(code,event.shiftKey);
      return;
    }
    if (event.target.closest?.('select') && code.startsWith('Arrow')) return;
    if (!actions.has(code)) return;
    event.preventDefault();
    const pressed = name === 'keydown';
    if (pressed && !event.repeat) window.__G?.audio?.resume?.();
    if (code === 'Tab') { tabHeld=pressed; showBoard(pressed || pinned); return; }
    if (code === 'F4') { showHelp(pressed); return; }
    if (!pressed) keys.delete(code);
    else if (active() && !event.repeat) {
      keys.add(code);
      taps.add(code);
    }
  },true);
}
// Keep aiming available during capture and when a browser denies it.
function useMouseFallback(aim) {
  if (aim && !locked() && active() && document.activeElement===root) {
    mouseFallback=true;
    root.classList.add('free-aim');
  }
}
function captureMouse(options={}) {
  root.focus({preventScroll:true});
  // A quick open/close can finish before the browser delivers the unlock.
  // Requesting too early would let that event cancel the new capture.
  if (menuUnlockPending) {
    resumeAfterUnlock=options;
    return;
  }
  if (locked()) return;
  mouse.request(options);
}
window.addEventListener('wheel',event=>{
  if (!active() || !board.hidden || !help.hidden || !picker.wheel(event)) return;
  radio.close();
  event.preventDefault();
  event.stopImmediatePropagation();
},{capture:true,passive:false});
window.addEventListener('mousedown',event=>{
  if (event.target.closest?.('button,input,a') || !active()) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  root.focus({preventScroll:true});
  if (radio.mousedown(event)) return;
  const confirm=event.button===0 && picker.confirm();
  if (!locked() && !mouseFallback) {
    if (event.button!==0 && event.button!==2) return;
    captureMouse({fromViewClick:true});
    if (event.button===0) return;
  }
  if (mouseFallback) mouse.retryCapture(event);
  if (confirm) return;
  const key='mouse'+event.button;
  keys.add(key);
  taps.add(key);
},true);
window.addEventListener('mouseup',event=>keys.delete('mouse'+event.button),true);
window.addEventListener('mousemove',event=>{
  if (!active() || !(locked() || mouseFallback)) return;
  event.stopImmediatePropagation();
  const delta=mouse.move(event);
  if (!delta) return;
  const {sensitivity,invertY}=matchMenu.options;
  const scale=.0021*view.weaponView.sensitivity*sensitivity;
  turn(delta.dx*scale,delta.dy*scale*(invertY?-1:1));
},true);
document.addEventListener('mouseleave',()=>{
  if (!locked()) { keys.delete('mouse0'); keys.delete('mouse2'); }
});
window.addEventListener('contextmenu',event=>event.preventDefault());
let unlockFrame=0,radioUnlock=false,radioEscapeAt=-Infinity;
function loseFocus() {
  cancelAnimationFrame(unlockFrame);
  unlockFrame=0;
  closeShop();
  release();
}
window.addEventListener('blur',loseFocus);
document.addEventListener('pointerlockchange',()=>{
  root.classList.toggle('mouse-locked',locked());
  if (!locked()) {
    if (menuUnlockPending) {
      menuUnlockPending=false;
      const resume=resumeAfterUnlock;
      resumeAfterUnlock=false;
      if (resume && active()) captureMouse(resume);
    } else if (me?.alive && !menuOpen() && connection==='playing') {
      // Some browsers consume Escape for pointer unlock. Defer the menu
      // one frame so a matching keydown can handle the gesture just once.
      radioUnlock=radio.open || performance.now()-radioEscapeAt<200;
      release();
      if (!document.hidden && document.hasFocus()) {
        unlockFrame=requestAnimationFrame(()=>{
          unlockFrame=0;
          if (!active() || !document.hasFocus()) return;
          if (radioUnlock) resume();
          else openMenu();
        });
      }
    }
    return;
  }
  const requested=mouse.pending;
  mouse.reset();
  if (menuOpen()) return releaseForMenu();
  if (!requested || !active()) {
    menuUnlockPending=true;
    return document.exitPointerLock();
  }
  mouseFallback=false;
  root.classList.remove('free-aim');
});
document.addEventListener('visibilitychange',()=>{
  frames=0; meterAt=performance.now();
  if (document.hidden) loseFocus();
  else socket?.wake?.();
});
if (sites) window.addEventListener('online',()=>socket?.wake?.());

function snapshot(packet) {
  // Setup edits can legitimately share tick zero. Once play starts, an
  // older packet must not revive a seat, rewind a pose or reopen a match.
  if (state && (packet.tick<state.tick || (state.status!=='waiting' && packet.status==='waiting') ||
      (state.status==='playing' && packet.status==='playing' && packet.tick===state.tick) ||
      (connection==='ended' && packet.status!=='ended'))) return;
  lastStateAt=performance.now();
  const wasAlive=!!me?.alive;
  const reset = !state || state.round !== packet.round || connection === 'reconnecting';
  state = packet;
  me = packet.players.find(p=>p.id===seat);
  if (viewer() ? seat!==null : !me) throw Error('Unexpected assigned seat');
  if (reset || wasAlive!==!!me?.alive) {
    closeShop();
    picker.reset();
    radio.reset();
    cancelOrders();
    clearInput();
    help.hidden=true;
    if (reset) feed.clear();
    if (wasAlive!==!!me?.alive) matchMenu.refreshControls();
    if (me?.alive) {
      look.yaw = me.yaw;
      look.pitch = me.pitch;
      turn(0,0); // A bot may return an equivalent yaw outside the input range.
      pinned=false;
      showBoard(tabHeld);
      if (!menuOpen() && !(roomUI && packet.status==='waiting')) root.focus({preventScroll:true});
    } else {
      mouseFallback=false;
      root.classList.remove('free-aim');
      if (locked()) document.exitPointerLock();
    }
    prediction.reset();
  }
  if (me?.alive) picker.sync();
  settleOrders(packet);
  buyMenu.update();
  if (document.hidden) prediction.reset();
  else if (me?.alive) prediction.reconcile(packet,me,sites);
  view.apply(packet,seat,reset);
  session?.state(packet);
  if (packet.status === 'waiting') {
    if (format) return announce('waiting',t('Waiting for players','En attente des joueurs'),
      (seat ? seat+' · ' : '')+'OPS '+format.ops+' / '+format.mrc+' MRC');
    if (viewer()) return announce('waiting',t('Waiting for players','En attente des joueurs'),
      t('The match starts when both players join.','La partie commence quand les deux joueurs sont là.'));
    announce('waiting',session?.role==='host' ? t('Invite a friend','Invitez un ami') :
      session ? t('Waiting for the host to reconnect','En attente de la reconnexion de l’hôte') :
      t('Waiting for player two','En attente du deuxième joueur'),
      seat+' · '+(mode==='coop' ? t('Co-op','Coopération') : t('Versus','Duel'))+' · '+t('8 bots','8 robots'));
  } else if (packet.status === 'ended') {
    if (!roomUI?.enabled) session?.finish();
    announce('ended',t('Match complete','Partie terminée'),'OPS '+packet.score.OPS+'  /  '+packet.score.MRC+' MRC');
  } else {
    if (connection !== 'playing') announce('playing');
    showHUD();
  }
}
function fail(message) {
  session?.finish();
  announce('error',t('Match unavailable','Partie indisponible'),message);
  socket?.close();
}
function mismatch() {
  // Keep any reserved seat in sessionStorage so a reload can recover it.
  announce('error',t('Game update required','Mise à jour requise'),
    t('Reload this tab to use the host’s game version.','Rechargez cet onglet pour utiliser la version de l’hôte.'));
  socket?.close();
}
function connect() {
  if (version && version!==protocol+'-'+window.CPGameplayBuild) return mismatch();
  const request=session ? session.request() : {type:'join',mode,token};
  if (!request) return fail(t('Use your invitation link to join.','Utilisez votre lien d’invitation.'));
  if (mapId!=='frontenac') request.mapId=mapId;
  if (rescue) request.variant=variant;
  // Phase 6 listeners still serve unmarked HTML during a running match.
  if (version) Object.assign(request,{protocol,build:window.CPGameplayBuild});
  if (roomUI && request.type==='create') Object.assign(request,{lobby:true,...roomUI.preferences()});
  const ws = createSocket();
  socket = ws;
  if(request.type==='create')roomUI?.hostDiscovery();
  ws.onopen = ()=>ws.send(JSON.stringify(request));
  ws.onmessage = event=>{
    if (ws!==socket || ws.readyState!==WebSocket.OPEN) return;
    try {
      const packet = JSON.parse(event.data);
      if (departing) {
        if (packet.type==='closed') finishExit();
        return;
      }
      if (packet.type === 'welcome') {
        if ((packet.mapId ?? 'frontenac')!==mapId || (packet.variant ?? 'defusal')!==variant || packet.mode!==mode)
          return fail(t('The invitation does not match this map or mode.','L’invitation ne correspond pas à cette carte ou à ce mode.'));
        state=me=boardKey=undefined;
        seat = packet.seat;
        slot=packet.slot;
        format=packet.format;
        customSeats=[];
        if (session) session.welcome(packet);
        else token = packet.token;
        roomUI?.welcome(packet);
        view.resetPreparation();
        if (seat!==null && packet.roundAssets===true) sendControl({type:'assets',revision:0});
        seq = retryAt = 0;
      } else if (roomUI && packet.type==='inputHealth') {
        roomUI.inputHealth(packet);
      } else if (roomUI && packet.type==='hostChecks') {
        roomUI.hostChecks(packet);
      } else if (roomUI && packet.type==='links') {
        roomUI.links(packet);
      } else if (roomUI && packet.type==='lobbyError') {
        roomUI.seatError();
      } else if (roomUI && packet.type==='lobby') {
        if (packet.format) {
          format=packet.format;
          customSeats=packet.players;
        }
        const assigned=roomUI.update(packet);
        if (assigned && assigned!==seat) {
          seat=assigned;
          release();
          state=me=undefined;
        }
        boardKey=undefined;
        if (packet.score && connection!=='ended') {
          release();
          announce('ended');
        } else roomUI.display(connection);
      } else if (roomUI && packet.type==='restart') {
        release();
        state=me=boardKey=undefined;
        seq=0;
        feed.clear();
      } else if (session && packet.type==='spectator') {
        session.updateSpectator(packet);
      } else if (session && packet.type==='invite') {
        if (packet.slot!==undefined) roomUI?.invite?.(packet);
        else session.updateLink(packet);
      } else if (session && packet.type==='closed') {
        if (!roomUI?.enabled && packet.reason==='ended' && connection==='ended') return;
        session.finish();
        announce('closed',packet.reason==='revoked' ? t('Spectator access ended','Accès spectateur révoqué') :
          packet.reason==='cancelled' ? t('Match cancelled','Partie annulée') :
          t('Match expired','Partie expirée'));
      } else if (packet.type==='assetTimeout') {
        view.resetPreparation();
        clearInput();
        state=me=undefined;
        announce('preparing',t('Equipment still loading','Chargement de l’équipement en cours'),
          t('A bot is covering this round. Your seat is saved. We’ll try again next round.',
            'Un bot vous remplace pour cette manche. Votre place est réservée. Nouvel essai à la prochaine manche.'));
      } else if (packet.type === 'state') {
        if (packet.probe) ws.send(JSON.stringify({type:'pong',id:packet.probe}));
        snapshot(packet);
      } else if (packet.type === 'error') {
        // The server closes rejected handshakes. Let onclose schedule a
        // bounded retry while the previous transport is still alive.
        if (packet.code==='versionMismatch') return mismatch();
        if (session && packet.code==='seatBusy') return;
        // A fresh invitation opened in the returning guest's original
        // tab may outlive the old mailbox. Try the new link once.
        if (session && (packet.code==='invalidToken' || (sites && packet.code==='hostGone')) &&
            session.retryInvite()) return;
        if (session && packet.code==='seatReserved') {
          if (packet.slot===undefined) session.updateLink({});
          return;
        }
        const errors = {
          hostGone:t('The host has left. Ask for a new invitation.','L’hôte a quitté la partie. Demandez une nouvelle invitation.'),
          workerFailed:t('Unable to start the match. Try reopening multiplayer.','Impossible de lancer la partie. Rouvrez le multijoueur.'),
          relayUnavailable:t('Unable to reach the room. Check the connection and retry.','Partie inaccessible. Vérifiez votre connexion et réessayez.'),
          invalidInvite:t('This invitation has expired or was already used. Ask the host for a new link.',
            'Cette invitation a expiré ou a déjà servi. Demandez un nouveau lien à l’hôte.'),
          capacity:t('All rooms are busy. Try again later.','Toutes les salles sont occupées. Réessayez plus tard.'),
          full:t('All seats are occupied or reserved.', 'Toutes les places sont occupées ou réservées.'),
          invalidToken:t('Seat reservation expired.', 'La réservation de votre place a expiré.'),
        };
        fail(errors[packet.code] || packet.code);
      }
    } catch (error) {
      console.error(error);
      fail(error.message);
    }
  };
  ws.onclose = ()=>{
    if (ws===socket) view.resetPreparation();
    if (departing && ws===socket) return finishExit();
    if (ws!==socket || ['error','closed'].includes(connection) || (connection==='ended' && !roomUI?.enabled)) return;
    release();
    if (!retryAt) retryAt = performance.now()+(sites ? 89000 : 29000);
    if (performance.now() >= retryAt) return fail(t('Connection lost','Connexion perdue'));
    announce('reconnecting',t('Reconnecting…','Reconnexion…'),seat || mapName);
    setTimeout(()=>{ if (ws===socket && connection === 'reconnecting') connect(); },650);
  };
}
// Decouple the input clock from the display refresh rate. The render pass
// also pumps due commands so a timer delay cannot add a full frame of lag.
const tickMs=1000/60;
let nextSample=0;
function pump() {
  const now=performance.now();
  if (!active() || now-nextSample>tickMs*5) nextSample=now;
  while (now>=nextSample) {
    nextSample+=tickMs;
    sample();
  }
}

function frame(now) {
  // Leave graphics time for map loading in a second tab while the
  // room is idle or the host is managing an open seat. The simulation
  // Worker and the active player's render loop keep their own clocks.
  const idleRoom=connection==='waiting' || connection==='ended' ||
    (session?.managing && state?.peerReserveMs!==null);
  if (sites && idleRoom && now-lastFrame<100) {
    requestAnimationFrame(frame);
    return;
  }
  const dt = Math.max(0,Math.min(.1,(now-lastFrame)/1000));
  lastFrame = now;
  if (state && !document.hidden) {
    if (active()) {
      const scale=dt*view.weaponView.sensitivity;
      turn((keys.has('ArrowRight')-keys.has('ArrowLeft'))*2.4*scale,
        (keys.has('ArrowDown')-keys.has('ArrowUp'))*1.2*scale);
    }
    pump();
    updateNetwork(now);
    view.render(dt,me?.alive ? look : undefined,me?.alive ? prediction.sample(dt) : undefined,
      active() && keys.has('mouse2') && !keys.has('KeyE') && !!me.ammo?.[me.weapon]);
  }
  requestAnimationFrame(frame);
}
// game-bridge.js reloads a restored renderer on persisted pageshow.
// Let the fresh page resume once. A second socket here could rotate its token.
window.addEventListener('pagehide',()=>{
  connection = 'closed';
  socket?.close();
});
const operator=sites ? (id,team)=>roomUI.operator(id,team) : undefined;
function localProgress({done,total}={}) {
  if (!localDownload) return;
  localDownload.textContent=total && done<total ?
    t('Preparing gear · ','Préparation de l’équipement · ')+Math.floor(100*done/total)+
    (navigator.connection?.saveData ? t('%',' %') : t('% · ~101 MB · Wi-Fi recommended',' % · ~101 Mo · Wi-Fi recommandé')) : '';
}
createView(playing,MATCH_ROUND_CONFIG,menuOpen,nickname,operator,sendControl,localProgress).then(async result=>{
  view = result;
  const {mapNames}=window.__CHOKEPOINT_MAP;
  mapName=t(mapNames.en,mapNames.fr);
  el('.local-notice small b').textContent=mapName.toUpperCase();
  matchMenu=createMatchMenu({t,root,mapName,getView:()=>view,role:()=>session?.role,
    controls:showControls,meter,toggleNetwork,resume,leave,
    manage() {returnToMenu=true; session.toggle(true);},
  });
  view.observer.stats.onclick=toggleStats;
  // Import after the game initializes the shared movement definitions.
  const {createMovementPrediction}=await import('/engine/simulation/prediction.js');
  prediction=createReconciliation(createMovementPrediction(window.__G.physics));
  if (sites) {
    roomUI=createRoomUI({notice,t,session,send:sendControl,
      roster:await VintageAssets.getRoster(),createOperatorPicker,prepareMatch:view.prepareMatch,
      network:()=>socket?.diagnostics?.(),inputReport:()=>socket?.inputReport?.(),transport:()=>socket});
    routeLabel=document.createElement('span');
    routeLabel.className='path';
    el('.local-label').append(routeLabel);
  }
  announce('connecting',t('Connecting…','Connexion…'));
  connect();
  setInterval(pump,8);
  requestAnimationFrame(frame);
}).catch(error=>{
  // A busy GPU can miss the optional offscreen warmup fence. Retry once
  // without that pass. Keep the same quality settings and map resources.
  if (sites && error.message.includes('Chokepoint resource warmup did not finish') &&
      session?.retryWarmup()) return;
  console.error(error);
  fail(error.message);
});
