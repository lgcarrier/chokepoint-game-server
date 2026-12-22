// This entry point is injected only by the local match server. It owns the
// controls before spectator.js registers its shortcuts in the capture phase.
import { MATCH_ROUND_CONFIG } from '/engine/rules/config.js';
import { privateMatch } from './private.js';
import { createView } from './view.js';
import { createReconciliation } from './reconciliation.js';

const mode = new URLSearchParams(location.search).get('localMatch');
const { t, itemName, putIcon, killFeed } = window.CPCombatUI;
const root = document.createElement('section');
root.id = 'cp-local';
root.className = 'cp-round-ui';
root.dataset.spectatorWorld = '';
root.innerHTML = `
  <section class="local-notice" role="status" hidden>
    <small>FRIMAS &nbsp; / &nbsp; ${t('BOMB DEFUSAL', 'DÉSAMORÇAGE')}</small>
    <strong></strong><span></span>
    <a target="_blank" rel="noopener" hidden>${t('Open second client', 'Ouvrir le deuxième client')} ↗</a>
  </section>
  <div class="local-playing" hidden>
    <div class="cp-match-score">
      <span class="match-team-score"></span><strong class="match-clock"></strong><span class="match-team-score"></span>
    </div>
    <p class="cp-match-status"></p>
    <div class="local-label"><b></b> <span></span></div>
    <div class="cp-match-corner"></div>
    <div class="match-player-info">
      <div class="local-money"></div>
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
    <div class="local-cross"></div>
    <div class="cp-match-prompt" hidden><span></span><progress max="1"></progress></div>
    <div class="local-help" hidden></div>
    <span class="local-mouse"></span>
  </div>`;

document.body.append(root);
const el = selector => root.querySelector(selector);
const notice = el('.local-notice'), playing = el('.local-playing');
const feed = killFeed(el('.cp-match-corner'), player => player.id);
const help = el('.local-help');
const look = {yaw:0,pitch:0};
let view, prediction, socket, token, seat, state, me, seq = 0, retryAt = 0, connection = 'loading';
let lastFrame = performance.now(), mouseFallback = false;
const locked = () => document.pointerLockElement === root;
const session=privateMatch({mode,root,notice,t,release,send:packet=>{
  if (socket?.readyState===WebSocket.OPEN) socket.send(JSON.stringify(packet));
}});
const active = () => connection === 'playing' && me?.alive && !document.hidden && !session?.managing;
const grenades = ['frag_grenade','stun_grenade','smoke_grenade'];
const buys = {
  KeyB:'autobuy', KeyN:'rebuy', Digit7:grenades[0], Digit8:grenades[1], Digit9:grenades[2],
  Digit0:'defusal_kit', Comma:'primammo', Period:'secammo',
};

for (const [keys,hint] of [
  ['WASD',t('Move','Se déplacer')], [t('Shift','Maj'),t('Walk','Marcher')],
  ['C / Ctrl',t('Crouch','S’accroupir')], [t('Space','Espace'),t('Jump','Sauter')],
  ['← ↑ ↓ →',t('Aim','Viser')], [t('LMB / Enter','Clic G / Entrée'),t('Fire','Tirer')],
  [t('RMB / T','Clic D / T'),t('Weapon mode','Mode de tir')], ['R',t('Reload','Recharger')],
  ['E',t('Use · Plant · Defuse','Utiliser · Poser · Désamorcer')],
  ['G / H',t('Drop weapon / C4','Lâcher arme / C4')],
  ['1 / 2 / 3',t('Primary / Pistol / Knife','Principale / Pistolet / Couteau')],
  ['4 / 5 / 6',t('Hold frag / flash / smoke, release to throw','Tenir frag / flash / fumée, relâcher pour lancer')],
  ['B / N',t('Auto-buy / Re-buy','Achat auto / Racheter')],
  ['7 / 8 / 9',t('Buy frag / flash / smoke','Acheter frag / flash / fumée')],
  ['0',t('Buy defusal kit','Acheter une trousse')], [', / .',t('Buy primary / pistol ammo','Acheter munitions / pistolet')],
]) {
  const key = document.createElement('kbd');
  key.textContent = keys;
  const text = document.createElement('span');
  text.textContent = hint;
  help.append(key,text);
}

// Read-only QA diagnostics. Never publish the reconnect credential or socket.
Object.defineProperty(window, '__localMatch', {value:Object.freeze({
  get room(){return session?.room;}, get role(){return session?.role;},
  get seat(){return seat;}, get tick(){return state?.tick;}, get ack(){return state?.ack;},
  get seq(){return seq;}, get status(){return state?.status;}, get connection(){return connection;},
  get state(){return structuredClone(state);},
  get prediction(){return prediction?.diagnostics();},
})});

function write(node, text) {
  if (node.textContent !== String(text)) node.textContent = text;
}
function announce(next, headline='', detail='') {
  connection = next;
  root.dataset.connection = next;
  session?.announce(next);
  playing.hidden = next !== 'playing';
  notice.hidden = !playing.hidden;
  if (notice.hidden) return;
  if (locked()) document.exitPointerLock();
  write(el('.local-notice strong'),headline);
  write(el('.local-notice span'),detail);
  const link = el('.local-notice a');
  link.hidden = !!session || next !== 'waiting';
  if (!link.hidden) link.href = location.href;
}
function showHUD() {
  const {phase,remaining,freezeRemaining,score,round,objective} = state;
  const freeze = phase === 'freeze', planted = phase === 'planted';
  const seconds = Math.ceil(Math.max(0,freeze ? freezeRemaining : remaining));
  const time = Math.floor(seconds/60)+'∶'+String(seconds%60).padStart(2,'0');
  const mag = me.ammo?.[me.weapon];
  const held = grenades.find((_,i)=>keys.has('Digit'+(4+i)) && me.grenades?.[grenades[i]]);
  root.dataset.team = me.team;
  write(el('.local-label b'),seat);
  const replacement = state.players.filter(p=>p.human).length === 1;
  const grace = state.peerReserveMs>0 ? ' '+Math.ceil(state.peerReserveMs/1000)+' s' : '';
  write(el('.local-label span'),me.team+' · '+t('Round ','Manche ')+round +
    (replacement ? t(' · Bot substitute',' · Robot remplaçant')+grace : ''));
  write(el('.match-team-score'),'OPS '+score.OPS);
  write(el('.match-team-score:last-child'),score.MRC+' MRC');
  write(el('.match-clock'),(planted ? 'C4 ' : '')+time);
  el('.match-clock').classList.toggle('urgent',planted);
  const phaseLabel = phase === 'roundEnd' ? (state.winner === 'draw' ? t('Draw','Nulle') :
    state.winner+' · '+t('Round won','Manche gagnée')) : !me.alive ? t('Eliminated','Éliminé') :
    freeze ? t('Get ready · B to auto-buy','Préparez-vous · B pour achat auto') : '';
  write(el('.cp-match-status'),phaseLabel);
  el('.cp-match-status').hidden = !phaseLabel;
  write(el('.match-vital b'),Math.max(0,Math.ceil(me.health)));
  el('.match-vital').classList.toggle('critical',me.health < 30);
  write(el('.match-vital:nth-child(2) b'),Math.ceil(me.armor));
  write(el('.match-kit'),objective.carrier === seat ? 'C4' : me.hasDefusalKit ? t('Kit','Trousse') : '');
  write(el('.local-money'),'$'+me.money);
  const reload = me.reload && t('Reloading','Recharge');
  write(el('.match-ammo-cue'),held ? t('Release to throw','Relâcher pour lancer') : reload || (mag?.burst ? t('Burst','Rafale') : ''));
  putIcon(el('.cp-held i'),held || me.weapon,'stats',{suppressed:mag?.silenced});
  write(el('.match-weapon-name'),itemName(held || me.weapon,true));
  write(el('.match-ammo-row b'),held ? me.grenades[held] : mag?.ammo ?? '');
  write(el('.match-ammo-row span'),!held && mag ? '/ '+mag.reserve : '');
  el('.match-ammo').hidden = !me.alive;
  el('.local-cross').hidden = !me.alive || me.scopeLevel > 0 || phase === 'roundEnd';
  el('.cp-match-prompt').hidden = objective.actor !== seat || !objective.required;
  if (objective.actor === seat && objective.required) {
    write(el('.cp-match-prompt span'),objective.action === 'plant' ? t('Planting','Pose') : t('Defusing','Désamorçage'));
    el('progress').value = objective.progress/objective.required;
  }
  write(el('.local-mouse'),mouseFallback ? t('Arrows to aim · Enter to fire','Flèches pour viser · Entrée pour tirer') :
    t('Click to aim · Tab for controls','Cliquer pour viser · Tab pour les commandes'));
  el('.local-mouse').hidden = locked() || !help.hidden || !me.alive;
  for (const event of state.events) {
    if (event.type === 'death') feed.death(event,state.players,seat);
  }
}

const keys = new Set(), taps = new Set();
const down = key => keys.has(key) || taps.has(key);
const actions = new Set([
  'KeyW','KeyS','KeyA','KeyD','KeyE','KeyR','KeyT','KeyG','KeyH','KeyC',
  'ArrowLeft','ArrowRight','ArrowUp','ArrowDown','ControlLeft','ControlRight',
  'ShiftLeft','ShiftRight','Space','Enter','NumpadEnter','Tab',
  'Digit1','Digit2','Digit3','Digit4','Digit5','Digit6',...Object.keys(buys),
]);
function clearInput() {
  keys.clear();
  taps.clear();
  help.hidden = true;
}
function send(input) {
  if (connection === 'playing' && socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < 16384) {
    socket.send(JSON.stringify({type:'input',seq:++seq,input,viewTick:view.viewTick}));
    prediction.predict(seq,input);
  }
}
function release() {
  clearInput();
  send({});
  prediction?.reset();
}
function turn(dx,dy) {
  const angle = look.yaw-dx;
  look.yaw = Math.atan2(Math.sin(angle),Math.cos(angle));
  look.pitch = Math.max(-Math.PI/2,Math.min(Math.PI/2,look.pitch-dy));
}

function sample() {
  if (!active()) return;
  const input = {
    ...look,
    forward:Number(down('KeyW'))-Number(down('KeyS')),
    right:Number(down('KeyD'))-Number(down('KeyA')),
    walk:down('ShiftLeft') || down('ShiftRight'),
    crouch:down('KeyC') || down('ControlLeft') || down('ControlRight'),
    jump:down('Space'), reload:down('KeyR'), interact:down('KeyE'),
    fire:down('mouse0') || down('Enter') || down('NumpadEnter'),
    secondary:down('mouse2') || down('KeyT'),
  };
  // Send edges for purchases and slot changes, held state for everything else.
  // A short tap between two samples must still reach the host once.
  for (const key of taps) {
    if (buys[key]) input.buy = buys[key];
    if (key === 'KeyG' || key === 'KeyH') input.drop = key === 'KeyG' ? 'weapon' : 'bomb';
    if (key === 'Digit1' || key === 'Digit2') {
      const slot = key === 'Digit1' ? 'primary' : 'secondary';
      input.weapon = me.inventory.find(id=>MATCH_ROUND_CONFIG.items[id]?.slot === slot);
    }
    if (key === 'Digit3') input.weapon = 'combat_knife';
  }
  input.grenade = grenades.find((id,i)=>down('Digit'+(4+i)) && me.grenades?.[id]);
  send(input);
  taps.clear();
}
for (const name of ['keydown','keyup']) {
  window.addEventListener(name, event=>{
    if (event.metaKey || event.altKey) return;
    const code = event.code;
    // The underlying offline game must never process spectator hotkeys.
    event.stopImmediatePropagation();
    if (session?.role==='host' && connection==='playing' &&
        (code==='KeyI' || (code==='Escape' && session.managing))) {
      event.preventDefault();
      if (name==='keydown' && !event.repeat) session.toggle();
      return;
    }
    if (session?.managing || !actions.has(code) || connection !== 'playing') return;
    event.preventDefault();
    const pressed = name === 'keydown';
    if (pressed && !event.repeat) window.__G?.audio?.resume?.();
    if (code === 'Tab') { help.hidden = !pressed; return; }
    if (!pressed) keys.delete(code);
    else if (active() && !event.repeat) {
      keys.add(code);
      taps.add(code);
    }
  },true);
}
window.addEventListener('mousedown',event=>{
  if (event.target.closest?.('#private-menu') || !active()) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (!locked()) {
    if (event.button !== 0) return;
    try { root.requestPointerLock()?.catch(()=>{ mouseFallback = true; }); }
    catch { mouseFallback = true; }
    return;
  }
  const key = 'mouse'+event.button;
  keys.add(key);
  taps.add(key);
},true);
window.addEventListener('mouseup',event=>keys.delete('mouse'+event.button),true);
window.addEventListener('mousemove',event=>{
  if (!active() || !locked()) return;
  event.stopImmediatePropagation();
  if (Math.abs(event.movementX)>400 || Math.abs(event.movementY)>400) return;
  turn(event.movementX*.0021,event.movementY*.0021);
},true);
window.addEventListener('contextmenu',event=>event.preventDefault());
window.addEventListener('blur',release);
document.addEventListener('pointerlockchange',()=>{ if (!locked()) release(); else mouseFallback = false; });
document.addEventListener('visibilitychange',()=>{ if (document.hidden) release(); });

function snapshot(packet) {
  const reset = !state || state.round !== packet.round || connection === 'reconnecting';
  state = packet;
  me = packet.players.find(p=>p.id===seat);
  if (!me) throw Error('Missing assigned seat');
  if (reset) {
    clearInput();
    feed.clear();
    look.yaw = me.yaw;
    look.pitch = me.pitch;
    turn(0,0); // A bot may return an equivalent yaw outside the input range.
  }
  if (!me.alive) clearInput();
  if (reset || document.hidden) prediction.reset();
  if (!document.hidden) prediction.reconcile(packet,me);
  view.apply(packet,seat);
  session?.state(packet);
  if (packet.status === 'waiting') {
    announce('waiting',session?.role==='host' ? t('Invite a friend','Invitez un ami') :
      session ? t('Waiting for the host to reconnect','En attente de la reconnexion de l’hôte') :
      t('Waiting for player two','En attente du deuxième joueur'),
      seat+' · '+(mode==='coop' ? t('Co-op','Coopération') : t('Versus','Duel'))+' · '+t('8 bots','8 robots'));
  } else if (packet.status === 'ended') {
    session?.finish();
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
function connect() {
  const request=session ? session.request() : {type:'join',mode,token};
  if (!request) return fail(t('Use your invitation link to join.','Utilisez votre lien d’invitation.'));
  const ws = new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/socket');
  socket = ws;
  ws.onopen = ()=>ws.send(JSON.stringify(request));
  ws.onmessage = event=>{
    if (ws!==socket || ws.readyState!==WebSocket.OPEN) return;
    try {
      const packet = JSON.parse(event.data);
      if (packet.type === 'welcome') {
        seat = packet.seat;
        if (session) session.welcome(packet);
        else token = packet.token;
        seq = retryAt = 0;
      } else if (session && packet.type==='invite') {
        session.updateLink(packet);
      } else if (session && packet.type==='closed') {
        if (packet.reason==='ended' && connection==='ended') return;
        session.finish();
        announce('closed',packet.reason==='cancelled' ? t('Match cancelled','Partie annulée') :
          t('Match expired','Partie expirée'));
      } else if (packet.type === 'state') {
        if (packet.probe) ws.send(JSON.stringify({type:'pong',id:packet.probe}));
        snapshot(packet);
      } else if (packet.type === 'error') {
        // The server closes rejected handshakes. Let onclose schedule a
        // bounded retry while the previous transport is still alive.
        if (session && packet.code==='seatBusy') return;
        if (session && packet.code==='invalidToken' && session.retryInvite()) return;
        if (session && packet.code==='seatReserved') return session.updateLink({});
        const errors = {
          invalidInvite:t('This invitation has expired or was already used. Ask the host for a new link.',
            'Cette invitation a expiré ou a déjà servi. Demandez un nouveau lien à l’hôte.'),
          capacity:t('All rooms are busy. Try again later.','Toutes les salles sont occupées. Réessayez plus tard.'),
          full:t('Both seats are occupied or reserved.', 'Les deux places sont occupées ou réservées.'),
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
    if (ws!==socket || ['ended','error','closed'].includes(connection)) return;
    clearInput();
    prediction.reset();
    if (!retryAt) retryAt = performance.now()+29000;
    if (performance.now() >= retryAt) return fail(t('Connection lost','Connexion perdue'));
    announce('reconnecting',t('Reconnecting…','Reconnexion…'),seat || 'Frimas');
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
  const dt = Math.max(0,Math.min(.1,(now-lastFrame)/1000));
  lastFrame = now;
  if (state && !document.hidden) {
    if (active()) {
      turn((keys.has('ArrowRight')-keys.has('ArrowLeft'))*2.4*dt,
        (keys.has('ArrowDown')-keys.has('ArrowUp'))*1.2*dt);
    }
    pump();
    view.render(dt,me.alive ? look : undefined,prediction.sample(dt));
  }
  requestAnimationFrame(frame);
}
// game-bridge.js reloads a restored renderer on persisted pageshow.
// Let the fresh page resume once. A second socket here could rotate its token.
window.addEventListener('pagehide',()=>{
  connection = 'closed';
  socket?.close();
});
createView().then(async result=>{
  view = result;
  // Import after the game initializes the shared movement definitions.
  const {createMovementPrediction}=await import('/engine/simulation/prediction.js');
  prediction=createReconciliation(createMovementPrediction(window.__G.physics));
  announce('connecting',t('Connecting…','Connexion…'));
  connect();
  setInterval(pump,8);
  requestAnimationFrame(frame);
}).catch(error=>{ console.error(error); fail(error.message); });
