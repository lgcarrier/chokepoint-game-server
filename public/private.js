// A link authorizes a single admission. Only the per-seat token can resume.
// Keep it in the current tab and never put it in a URL or diagnostics.
export function privateMatch({mode,root,notice,t,release,send,onDismiss,sites=false}) {
  const url=new URL(location.href);
  const access=url.searchParams.get('private');
  if (!access) return;
  let room=url.searchParams.get('room');
  const watching=access==='watch' || access==='viewer';
  // Custom seat numbers are public routing hints. Only the invitation
  // secret or an existing seat token can authorize the selected player.
  const seatNumber=sites && !watching ? url.searchParams.get('slot') : null;
  const slot=seatNumber===null ? undefined : Number(seatNumber);
  const route=slot===undefined ? {} : {slot};
  let format,players=[];
  const tickets=new Map();
  let ticket=(access==='join' || access==='watch') ? url.hash.slice(1) : '';
  url.hash='';
  history.replaceState(null,'',url);
  const remoteGuest=access==='guest' || access==='viewer';
  const internet=document.querySelector('meta[name="chokepoint-invitations"]')?.content;
  const local=!internet && location.hostname==='127.0.0.1';
  const storageKey=()=>(watching?'chokepoint.watch.':'chokepoint.seat.')+room+(slot===undefined?'':'.'+slot);
  let token,role,expiry=0,peer,connection,managing=false;
  let loading=false,linkFailed=false,confirmUntil=0,peerDeadline=0;
  // Opening one's own link in the same tab must not consume the guest
  // invitation or overwrite the host's existing seat.
  if ((access==='play' || access==='join' || access==='watch') && room) {
    try { token=sessionStorage.getItem(storageKey()); } catch {}
  }

  // The startup screen removed the fragment before loading the map. Restore
  // it only for the replacement navigation, before attempting admission.
  function retryWarmup() {
    if (role || url.searchParams.get('prewarm')==='0') return false;
    const retry=new URL(url);
    retry.searchParams.set('prewarm','0');
    if (ticket) retry.hash=ticket;
    location.replace(retry);
    return true;
  }

  function retryInvite() {
    if (!token || !ticket) return false;
    token=undefined;
    return !!request();
  }

  function request() {
    if (remoteGuest) return {type:'guest',room};
    if (seatNumber!==null && !/^[1-9]$/.test(seatNumber))return;
    if (token) return {type:'resume',room,token,...route};
    if (access==='host' && !room) {
      const fair=mode==='versus' && url.searchParams.get('fair')==='1';
      return fair ? {type:'create',mode,fairPlay:true} : {type:'create',mode};
    }
    if ((access==='join' || access==='watch') && room && /^[\w-]{43}$/.test(ticket))
      return {type:watching?'watch':'join',room,invite:ticket,...route};
  }

  function welcome(packet) {
    ticket='';
    mode=packet.mode;
    room=packet.room;
    token=packet.token;
    role=packet.role;
    format=packet.format;
    if (format && role==='guest' && packet.slot!==slot)throw Error('Unexpected player slot');
    if (format && role==='host'){
      tickets.clear();
      for(const item of packet.invites)remember(item);
    }
    if (watching!==(role==='spectator')) throw Error('Unexpected invitation role');
    if (remoteGuest) return;
    if (role==='host') updateSpectator(packet.spectator);
    try { sessionStorage.setItem(storageKey(),token); } catch {}
    url.searchParams.set('room',room);
    url.searchParams.set('private',watching?'watch':'play');
    // A tab reload now has a reserved seat and a 90-second return window.
    // Skip only the optional offscreen pass on that next navigation.
    if (sites && role!=='host') url.searchParams.set('prewarm','0');
    history.replaceState(null,'',url);
    updateLink(packet);
  }

  function finish() {
    if (room && token) {
      try {
        if (sessionStorage.getItem(storageKey())===token) sessionStorage.removeItem(storageKey());
      } catch {}
    }
    tickets.clear();
    ticket=token=undefined;
    updateLink({});
    updateSpectator();
    dismiss();
  }

  root.classList.add('private-match');
  // These labels are fixed translations. All credentials go into properties.
  const panel=document.createElement('div');
  panel.id='private-panel';
  panel.hidden=true;
  panel.innerHTML=`
    <section id="private-invite" hidden>
      <div id="slot-picker" hidden>
        <label for="invite-slot">${t('Open seat','Place libre')}</label>
        <button type="button" id="next-invite" hidden>${t('Next seat','Place suivante')}</button>
        <select id="invite-slot"></select>
      </div>
      <div class="invitation-row">
        <input id="invite-link" readonly spellcheck="false" aria-label="${t('Single-use invitation','Invitation à usage unique')}">
        <button id="copy-invite" type="button">${t('Copy link','Copier le lien')}</button>
      </div>
      <div id="invite-status"></div>
      <div class="invitation-actions">
        <button id="renew-invite" type="button">${t('New link','Nouveau lien')}</button>
        <a id="invite-window" target="_blank" rel="noopener noreferrer" hidden>${t('Open guest window','Ouvrir une fenêtre pour l’invité')} ↗</a>
      </div>
    </section>
    <section id="spectator-invite" hidden>
      <strong>${t('Spectator','Spectateur')}</strong>
      <p>${t('Watch both teams and fly freely. No player controls.','Voir les deux équipes et voler librement, sans contrôler de joueur.')}</p>
      <div id="spectator-share">
        <figure id="spectator-qr" hidden>
          <canvas role="img" aria-label="${t('Scan to watch this match','Balayer pour regarder la partie')}"></canvas>
          <figcaption>
            <b>${t('Scan to watch','Balayer pour regarder')}</b>
            <span>${t('Open your phone’s camera, scan the code and tap Watch match.',
              'Avec la caméra de votre téléphone, balayez le code et touchez Regarder la partie.')}</span>
          </figcaption>
        </figure>
        <div id="spectator-row" class="invitation-row" hidden>
          <input id="spectator-link" readonly spellcheck="false" aria-label="${t('Single-use spectator link','Lien spectateur à usage unique')}">
          <button id="copy-spectator" type="button" aria-label="${t('Copy spectator link','Copier le lien spectateur')}">${t('Copy link','Copier le lien')}</button>
        </div>
      </div>
      <div class="invitation-actions">
        <button id="invite-spectator" type="button">${t('Create spectator link','Créer un lien spectateur')}</button>
        <span id="spectator-status" role="status"></span>
        <button id="revoke-spectator" type="button" hidden>${t('Revoke access','Révoquer l’accès')}</button>
      </div>
    </section>
    <div class="invitation-actions">
      <button id="cancel-private" type="button"></button>
      <button id="dismiss-private" type="button">${t('Back to match','Retour au jeu')}</button>
    </div>`;
  notice.append(panel);
  const byId=id=>panel.querySelector('#'+id);
  const field=byId('invite-link'),copy=byId('copy-invite'),guest=byId('invite-window');
  const status=byId('invite-status'),invite=byId('private-invite'),cancel=byId('cancel-private');
  const menu=document.createElement('button');
  menu.id='private-menu';
  menu.hidden=true;
  root.querySelector('.match-navigation').append(menu);
  const back=document.createElement('a');
  back.href='/';
  back.textContent=t('Private matches','Parties privées');
  back.hidden=true;
  notice.append(back);
  const picker=byId('invite-slot');
  picker.onchange=selectPlayer;
  const nextInvite=byId('next-invite');
  function copied(num){
    const ticket=tickets.get(num);
    return ticket?.copied && performance.now()<ticket.until;
  }
  function updatePicker(){
    if(!format || role!=='host')return;
    for(const option of picker.options){
      const label=option.dataset.seat+(copied(Number(option.value))?t(' · Link copied',' · Lien copié'):'');
      if(option.text!==label)option.text=label;
    }
    nextInvite.hidden=picker.length<2;
  }
  nextInvite.onclick=()=>{
    // Prefer an uncopied link without changing the selection on copy.
    for(let offset=1;offset<picker.length;offset++){
      const index=(picker.selectedIndex+offset)%picker.length;
      if(!copied(Number(picker.options[index].value))){
        picker.selectedIndex=index;
        return selectPlayer();
      }
    }
    picker.selectedIndex=(picker.selectedIndex+1)%picker.length;
    selectPlayer();
  };
  const copyLabel=t('Copy link','Copier le lien');
  function copyControl(button,input) {
    let timer;
    function reset() {
      clearTimeout(timer);
      button.textContent=copyLabel;
    }
    input.addEventListener('focus',()=>input.select());
    button.onclick=async()=>{
      if (!input.value) return;
      reset();
      const text=input.value;
      const ticket=format && input===field ? tickets.get(Number(picker.value)) : null;
      try {
        await navigator.clipboard.writeText(text);
        if(ticket){
          ticket.copied=true;
          updatePicker();
        }
        if(input.value!==text)return;
        button.textContent=t('Copied','Lien copié');
      } catch {
        if(input.value!==text)return;
        input.focus();
        input.select();
        button.textContent=t('Copy manually','Copie manuelle');
      }
      timer=setTimeout(reset,2400);
    };
    return reset;
  }
  const resetCopy=copyControl(copy,field);
  const watchField=byId('spectator-link');
  const resetWatchCopy=copyControl(byId('copy-spectator'),watchField);
  function makeLink(path,secret,number) {
    const link=new URL('/'+path+'/'+mode+'/'+room,internet || location.origin);
    const mapId=url.searchParams.get('map');
    if (mapId && mapId!=='frontenac') link.searchParams.set('map',mapId);
    if (url.searchParams.get('variant')==='hostage') link.searchParams.set('variant','hostage');
    if (number!==undefined) link.searchParams.set('slot',number);
    link.hash=secret;
    return link.href;
  }
  const qr=byId('spectator-qr');
  const image=qr.querySelector('canvas');
  function showWatchCode(link) {
    // Render only the already-authorized spectator link. Do not fetch or
    // embed the credential in the DOM as an image URL or metadata.
    qr.hidden=true;
    image.width=image.height=0;
    if (role!=='host' || !link || !link.startsWith('https://') ||
        ['localhost','127.0.0.1','[::1]'].includes(new URL(link).hostname)) return;
    try {
      const {size,data}=spectatorQR.encode(link,{ecc:'M',border:4});
      const scale=Math.max(3,Math.floor(256/size));
      image.width=image.height=size*scale;
      const ctx=image.getContext('2d',{alpha:false});
      ctx.fillStyle='#fff';
      ctx.fillRect(0,0,image.width,image.height);
      ctx.fillStyle='#000';
      for (let y=0;y<size;y++) for (let x=0;x<size;x++) {
        if (data[y][x]) ctx.fillRect(x*scale,y*scale,scale,scale);
      }
      qr.hidden=false;
    } catch {
      // Copy link remains available if canvas support is disabled.
      image.width=image.height=0;
    }
  }
  let watchStatus,watchUntil,watchFailed;
  byId('invite-spectator').onclick=()=>send({type:'inviteSpectator'});
  byId('revoke-spectator').onclick=()=>send({type:'revokeSpectator'});
  function updateSpectator(info) {
    resetWatchCopy();
    watchStatus=info?.status;
    watchFailed=!!info?.failed;
    watchUntil=performance.now()+(info?.expiresInMs || 0);
    watchField.value=info?.invite ? makeLink('watch',info.invite) : '';
    showWatchCode(watchField.value);
    byId('spectator-invite').hidden=!watchStatus;
    byId('spectator-row').hidden=!watchField.value;
    byId('invite-spectator').hidden=watchStatus!=='off';
    byId('revoke-spectator').hidden=watchStatus==='off';
    watchLabel();
  }
  const countdown=seconds=>Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
  function watchLabel() {
    if (!watchStatus) return;
    const label={
      off:watchFailed ? t('Link unavailable. Try again.','Lien indisponible. Réessayez.') : '', invited:t('Single use','Usage unique'), loading:t('Connecting','Connexion'),
      connected:t('Watching live','En direct'), reserved:t('Reconnecting','Reconnexion')
    }[watchStatus];
    const seconds=Math.max(0,Math.ceil((watchUntil-performance.now())/1000));
    byId('spectator-status').textContent=label+(watchStatus==='connected' || watchStatus==='off' ? '' :
      ' · '+(watchStatus==='invited' ? t('Expires in ','Expire dans ') : '')+countdown(seconds));
  }
  // Use one selector and one copy action for the current open seat.
  // Never reconstruct other players' links from a public lobby message.
  function remember(item) {
    tickets.set(item.slot,{...item,until:performance.now()+item.expiresInMs});
  }
  function newInvite(item) {
    if(!format || role!=='host' || !players.some(p=>p.slot===item.slot && !p.connected && !p.reserveMs))return;
    remember(item);
    updatePicker();
    if(Number(picker.value)===item.slot)selectPlayer();
  }
  function selectPlayer(){
    const entry=tickets.get(Number(picker.value));
    const left=entry?.until-performance.now();
    updateLink(left>0?{...entry,expiresInMs:left}:{failed:entry?.failed});
  }
  function roster(packet){
    if(!format || role!=='host')return;
    // When a player takes an open seat, that channel's old secret no
    // longer represents the displayed team. Clear it before the new offer.
    const previous=picker.value;
    const moved=new Set(packet.players.filter(p=>players.some(q=>q.slot===p.slot && q.seat!==p.seat)).map(p=>p.slot));
    players=packet.players;
    const open=players.filter(p=>p.slot && !p.connected && !p.reserveMs);
    for(const p of players)if(p.connected || p.reserveMs || moved.has(p.slot))tickets.delete(p.slot);
    picker.replaceChildren(...open.map(p=>{
      const label=p.team+' · '+t('Seat ','Place ')+(1+Number(p.seat.slice(4)));
      const option=new Option(label,String(p.slot));
      option.dataset.seat=label;
      return option;
    }));
    if(open.some(p=>String(p.slot)===previous))picker.value=previous;
    byId('slot-picker').hidden=false;
    updatePicker();
    invite.hidden=!open.length;
    if(picker.value!==previous || moved.has(Number(previous)) || !field.value)selectPlayer();
    controls();
  }
  byId('renew-invite').onclick=()=>{
    if(!format)return send({type:'invite'});
    if(picker.value){
      tickets.delete(Number(picker.value));
      updateLink({loading:true});
      send({type:'invite',slot:Number(picker.value)});
    }
  };
  byId('dismiss-private').onclick=()=>toggle();
  cancel.onclick=()=>{
    if (connection==='playing' && performance.now()>confirmUntil) {
      confirmUntil=performance.now()+4000;
      refresh();
    } else send({type:'cancel'});
  };
  function updateLink(packet) {
    resetCopy();
    loading=!!packet.loading;
    linkFailed=!!packet.failed;
    field.value=packet.invite ? makeLink('invite',packet.invite,packet.slot) : '';
    expiry=packet.invite ? performance.now()+packet.expiresInMs : 0;
    if (local && field.value) guest.href=field.value;
    else guest.removeAttribute('href');
    refresh();
  }
  function refresh() {
    if (watchStatus==='invited' && performance.now()>=watchUntil) updateSpectator({status:'off'});
    if (field.value && performance.now()>=expiry) return updateLink({});
    if (panel.hidden) return;
    watchLabel();
    updatePicker();
    const left=Math.ceil((expiry-performance.now())/1000);
    const time=countdown(left);
    copy.disabled=!field.value;
    field.parentElement.hidden=copy.disabled;
    guest.hidden=!local || copy.disabled;
    const reserved=connection==='waiting' && peerDeadline>performance.now();
    byId('renew-invite').disabled=reserved || (format && loading);
    status.textContent=reserved ?
      t('Guest reconnecting','Reconnexion de l’invité')+' · '+Math.ceil((peerDeadline-performance.now())/1000)+' s' :
      format && loading ? t('Creating link…','Création du lien…') :
      loading ? t('Guest loading the map…','Chargement de la carte chez l’invité…') :
      linkFailed ? t('Link unavailable. Try again.','Lien indisponible. Réessayez.') :
      copy.disabled ? t('Generate a fresh invitation.','Créez une nouvelle invitation.') :
      (local ? t('This device only','Cet appareil seulement') : t('Single use','Usage unique'))+' · '+
      t('Expires in ','Expire dans ')+time;
    cancel.textContent=connection==='waiting' ? t('Cancel match','Annuler la partie') :
      performance.now()<confirmUntil ? t('Confirm end for everyone','Confirmer la fin pour tous') : t('End match','Terminer la partie');
  }
  setInterval(refresh,1000);

  function dismiss() {
    confirmUntil=0;
    managing=false;
    panel.hidden=true;
    if (connection==='playing') notice.hidden=true;
  }
  function toggle(fromMenu=false) {
    if (role!=='host' || connection!=='playing') return;
    release();
    if (managing) {dismiss();onDismiss();return;}
    managing=true;
    byId('dismiss-private').textContent=fromMenu ?
      t('Back to menu','Retour au menu') : t('Back to match','Retour au jeu');
    if (document.pointerLockElement) document.exitPointerLock();
    notice.hidden=false;
    panel.hidden=false;
    if (!format && peer===0 && !field.value && !loading) send({type:'invite'});
    controls();
  }
  menu.onclick=()=>toggle();
  function controls() {
    if (role!=='host' || connection!=='playing') return;
    if(format){
      const count=players.filter(p=>p.connected).length;
      const reconnecting=players.filter(p=>p.reserveMs>0).length;
      const title=t('Private match','Partie privée');
      menu.textContent='I · '+title;
      if(!managing)return;
      notice.querySelector('strong').textContent=title;
      notice.querySelector('span').textContent=count+'/'+players.length+' '+t('connected','en ligne')+
        (reconnecting?' · '+reconnecting+' '+t('reconnecting','en reconnexion'):'');
      invite.hidden=!picker.value;
      refresh();
      return;
    }
    const available=peer===0;
    const title=available ? t('Invite a replacement','Inviter un remplaçant') : t('Private match','Partie privée');
    menu.textContent='I · '+title;
    if (!managing) return;
    notice.querySelector('strong').textContent=title;
    notice.querySelector('span').textContent=available ? t('A bot covers the open seat.','Un bot occupe la place libre.') :
      peer ? t('Guest reconnecting','Reconnexion de l’invité')+' · '+Math.ceil(peer/1000)+' s' :
      t('Both players connected','Les deux joueurs sont connectés');
    invite.hidden=!available;
    refresh();
  }
  function state(packet) {
    if(format)return;
    const changed=peer!==packet.peerReserveMs;
    peer=packet.peerReserveMs;
    peerDeadline=performance.now()+(peer || 0);
    if (packet.status==='playing' && peer===null && (field.value || loading)) {
      updateLink({});
      if (managing) {dismiss();onDismiss();}
    }
    if (changed) controls();
  }
  function announce(next) {
    dismiss();
    connection=next;
    if (next==='reconnecting') updateSpectator();
    const host=role==='host';
    menu.hidden=!host || next!=='playing';
    panel.hidden=!host || next!=='waiting';
    invite.hidden=panel.hidden || (format && !picker.value);
    byId('dismiss-private').hidden=next!=='playing';
    back.hidden=remoteGuest || !['ended','error','closed'].includes(next);
    if (next==='playing') controls();
    refresh();
  }
  return {request,retryInvite,retryWarmup,welcome,finish,updateLink,newInvite,roster,updateSpectator,announce,toggle,state,
    get room(){return room;},get role(){return role;},get managing(){return managing;}};
}

// Generated by npm run vendor:qr
/*!
MIT License

Copyright (c) Project Nayuki
Copyright (c) 2023 Anthony Fu <https://github.com/antfu>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
var spectatorQR=(()=>{var b=Object.defineProperty;var H=Object.getOwnPropertyDescriptor;var K=Object.getOwnPropertyNames;var W=Object.prototype.hasOwnProperty;var V=(s,t)=>{for(var e in t)b(s,e,{get:t[e],enumerable:!0})},Y=(s,t,e,n)=>{if(t&&typeof t=="object"||typeof t=="function")for(let o of K(t))!W.call(s,o)&&o!==e&&b(s,o,{get:()=>t[o],enumerable:!(n=H(t,o))||n.enumerable});return s};var j=s=>Y(b({},"__esModule",{value:!0}),s);var dt={};V(dt,{encode:()=>U});var g=(s=>(s[s.Border=-1]="Border",s[s.Data=0]="Data",s[s.Function=1]="Function",s[s.Position=2]="Position",s[s.Timing=3]="Timing",s[s.Alignment=4]="Alignment",s))(g||{}),x=Object.defineProperty,G=(s,t,e)=>t in s?x(s,t,{enumerable:!0,configurable:!0,writable:!0,value:e}):s[t]=e,M=(s,t,e)=>(G(s,typeof t!="symbol"?t+"":t,e),e),X=[0,1],F=[1,0],N=[2,3],L=[3,2],q={L:X,M:F,Q:N,H:L},Z=/^[0-9]*$/,J=/^[A-Z0-9 $%*+.\/:-]*$/,z="0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:",y=1,I=40,R=3,Q=3,p=40,tt=10,v=[[-1,7,10,15,20,26,18,20,24,30,18,20,24,26,30,22,24,28,30,28,28,28,28,30,30,26,28,30,30,30,30,30,30,30,30,30,30,30,30,30,30],[-1,10,16,26,18,24,16,18,22,22,26,30,22,22,24,24,28,28,26,26,26,26,28,28,28,28,28,28,28,28,28,28,28,28,28,28,28,28,28,28,28],[-1,13,22,18,26,18,24,18,22,20,24,28,26,24,20,30,24,28,28,26,30,28,30,30,30,30,28,30,30,30,30,30,30,30,30,30,30,30,30,30,30],[-1,17,28,22,16,22,28,26,26,24,28,24,28,22,24,24,30,28,28,26,28,30,24,30,30,30,30,30,30,30,30,30,30,30,30,30,30,30,30,30,30]],k=[[-1,1,1,1,1,1,2,2,2,2,4,4,4,4,4,6,6,6,6,7,8,8,9,9,10,12,12,12,13,14,15,16,17,18,19,19,20,21,22,24,25],[-1,1,1,1,2,2,4,4,4,5,5,5,8,9,9,10,10,11,13,14,16,17,17,18,20,21,23,25,26,28,29,31,33,35,37,38,40,43,45,47,49],[-1,1,1,2,2,4,4,6,6,8,8,8,10,12,16,12,17,16,18,21,20,23,23,25,27,29,34,34,35,38,40,43,45,48,51,53,56,59,62,65,68],[-1,1,1,2,4,4,4,5,6,8,8,11,11,16,16,18,16,19,21,25,25,25,34,30,32,35,37,40,42,45,48,51,54,57,60,63,66,70,74,77,81]],C=class{constructor(t,e,n,o){if(this.version=t,this.ecc=e,M(this,"size"),M(this,"mask"),M(this,"modules",[]),M(this,"types",[]),t<y||t>I)throw new RangeError("Version value out of range");if(o<-1||o>7)throw new RangeError("Mask value out of range");this.size=t*4+17;let i=Array.from({length:this.size},()=>!1);for(let l=0;l<this.size;l++)this.modules.push(i.slice()),this.types.push(i.map(()=>0));this.drawFunctionPatterns();let r=this.addEccAndInterleave(n);if(this.drawCodewords(r),o===-1){let l=1e9;for(let a=0;a<8;a++){this.applyMask(a),this.drawFormatBits(a);let c=this.getPenaltyScore();c<l&&(o=a,l=c),this.applyMask(a)}}this.mask=o,this.applyMask(o),this.drawFormatBits(o)}getModule(t,e){return t>=0&&t<this.size&&e>=0&&e<this.size&&this.modules[e][t]}drawFunctionPatterns(){for(let n=0;n<this.size;n++)this.setFunctionModule(6,n,n%2===0,g.Timing),this.setFunctionModule(n,6,n%2===0,g.Timing);this.drawFinderPattern(3,3),this.drawFinderPattern(this.size-4,3),this.drawFinderPattern(3,this.size-4);let t=this.getAlignmentPatternPositions(),e=t.length;for(let n=0;n<e;n++)for(let o=0;o<e;o++)n===0&&o===0||n===0&&o===e-1||n===e-1&&o===0||this.drawAlignmentPattern(t[n],t[o]);this.drawFormatBits(0),this.drawVersion()}drawFormatBits(t){let e=this.ecc[1]<<3|t,n=e;for(let i=0;i<10;i++)n=n<<1^(n>>>9)*1335;let o=(e<<10|n)^21522;for(let i=0;i<=5;i++)this.setFunctionModule(8,i,d(o,i));this.setFunctionModule(8,7,d(o,6)),this.setFunctionModule(8,8,d(o,7)),this.setFunctionModule(7,8,d(o,8));for(let i=9;i<15;i++)this.setFunctionModule(14-i,8,d(o,i));for(let i=0;i<8;i++)this.setFunctionModule(this.size-1-i,8,d(o,i));for(let i=8;i<15;i++)this.setFunctionModule(8,this.size-15+i,d(o,i));this.setFunctionModule(8,this.size-8,!0)}drawVersion(){if(this.version<7)return;let t=this.version;for(let n=0;n<12;n++)t=t<<1^(t>>>11)*7973;let e=this.version<<12|t;for(let n=0;n<18;n++){let o=d(e,n),i=this.size-11+n%3,r=Math.floor(n/3);this.setFunctionModule(i,r,o),this.setFunctionModule(r,i,o)}}drawFinderPattern(t,e){for(let n=-4;n<=4;n++)for(let o=-4;o<=4;o++){let i=Math.max(Math.abs(o),Math.abs(n)),r=t+o,l=e+n;r>=0&&r<this.size&&l>=0&&l<this.size&&this.setFunctionModule(r,l,i!==2&&i!==4,g.Position)}}drawAlignmentPattern(t,e){for(let n=-2;n<=2;n++)for(let o=-2;o<=2;o++)this.setFunctionModule(t+o,e+n,Math.max(Math.abs(o),Math.abs(n))!==1,g.Alignment)}setFunctionModule(t,e,n,o=g.Function){this.modules[e][t]=n,this.types[e][t]=o}addEccAndInterleave(t){let e=this.version,n=this.ecc;if(t.length!==P(e,n))throw new RangeError("Invalid argument");let o=k[n[0]][e],i=v[n[0]][e],r=Math.floor(B(e)/8),l=o-r%o,a=Math.floor(r/o),c=[],u=ct(i);for(let f=0,A=0;f<o;f++){let w=t.slice(A,A+a-i+(f<l?0:1));A+=w.length;let D=ht(w,u);f<l&&w.push(0),c.push(w.concat(D))}let h=[];for(let f=0;f<c[0].length;f++)c.forEach((A,w)=>{(f!==a-i||w>=l)&&h.push(A[f])});return h}drawCodewords(t){if(t.length!==Math.floor(B(this.version)/8))throw new RangeError("Invalid argument");let e=0;for(let n=this.size-1;n>=1;n-=2){n===6&&(n=5);for(let o=0;o<this.size;o++)for(let i=0;i<2;i++){let r=n-i,a=(n+1&2)===0?this.size-1-o:o;!this.types[a][r]&&e<t.length*8&&(this.modules[a][r]=d(t[e>>>3],7-(e&7)),e++)}}}applyMask(t){if(t<0||t>7)throw new RangeError("Mask value out of range");for(let e=0;e<this.size;e++)for(let n=0;n<this.size;n++){let o;switch(t){case 0:o=(n+e)%2===0;break;case 1:o=e%2===0;break;case 2:o=n%3===0;break;case 3:o=(n+e)%3===0;break;case 4:o=(Math.floor(n/3)+Math.floor(e/2))%2===0;break;case 5:o=n*e%2+n*e%3===0;break;case 6:o=(n*e%2+n*e%3)%2===0;break;case 7:o=((n+e)%2+n*e%3)%2===0;break;default:throw new Error("Unreachable")}!this.types[e][n]&&o&&(this.modules[e][n]=!this.modules[e][n])}}getPenaltyScore(){let t=0;for(let i=0;i<this.size;i++){let r=!1,l=0,a=[0,0,0,0,0,0,0];for(let c=0;c<this.size;c++)this.modules[i][c]===r?(l++,l===5?t+=R:l>5&&t++):(this.finderPenaltyAddHistory(l,a),r||(t+=this.finderPenaltyCountPatterns(a)*p),r=this.modules[i][c],l=1);t+=this.finderPenaltyTerminateAndCount(r,l,a)*p}for(let i=0;i<this.size;i++){let r=!1,l=0,a=[0,0,0,0,0,0,0];for(let c=0;c<this.size;c++)this.modules[c][i]===r?(l++,l===5?t+=R:l>5&&t++):(this.finderPenaltyAddHistory(l,a),r||(t+=this.finderPenaltyCountPatterns(a)*p),r=this.modules[c][i],l=1);t+=this.finderPenaltyTerminateAndCount(r,l,a)*p}for(let i=0;i<this.size-1;i++)for(let r=0;r<this.size-1;r++){let l=this.modules[i][r];l===this.modules[i][r+1]&&l===this.modules[i+1][r]&&l===this.modules[i+1][r+1]&&(t+=Q)}let e=0;for(let i of this.modules)e=i.reduce((r,l)=>r+(l?1:0),e);let n=this.size*this.size,o=Math.ceil(Math.abs(e*20-n*10)/n)-1;return t+=o*tt,t}getAlignmentPatternPositions(){if(this.version===1)return[];{let t=Math.floor(this.version/7)+2,e=this.version===32?26:Math.ceil((this.version*4+4)/(t*2-2))*2,n=[6];for(let o=this.size-7;n.length<t;o-=e)n.splice(1,0,o);return n}}finderPenaltyCountPatterns(t){let e=t[1],n=e>0&&t[2]===e&&t[3]===e*3&&t[4]===e&&t[5]===e;return(n&&t[0]>=e*4&&t[6]>=e?1:0)+(n&&t[6]>=e*4&&t[0]>=e?1:0)}finderPenaltyTerminateAndCount(t,e,n){return t&&(this.finderPenaltyAddHistory(e,n),e=0),e+=this.size,this.finderPenaltyAddHistory(e,n),this.finderPenaltyCountPatterns(n)}finderPenaltyAddHistory(t,e){e[0]===0&&(t+=this.size),e.pop(),e.unshift(t)}};function m(s,t,e){if(t<0||t>31||s>>>t)throw new RangeError("Value out of range");for(let n=t-1;n>=0;n--)e.push(s>>>n&1)}function d(s,t){return(s>>>t&1)!==0}var E=class{constructor(t,e,n){if(this.mode=t,this.numChars=e,this.bitData=n,e<0)throw new RangeError("Invalid argument");this.bitData=n.slice()}getData(){return this.bitData.slice()}},et=[1,10,12,14],nt=[2,9,11,13],st=[4,8,16,16];function S(s,t){return s[Math.floor((t+7)/17)+1]}function O(s){let t=[];for(let e of s)m(e,8,t);return new E(st,s.length,t)}function ot(s){if(!$(s))throw new RangeError("String contains non-numeric characters");let t=[];for(let e=0;e<s.length;){let n=Math.min(s.length-e,3);m(Number.parseInt(s.substring(e,e+n),10),n*3+1,t),e+=n}return new E(et,s.length,t)}function it(s){if(!T(s))throw new RangeError("String contains unencodable characters in alphanumeric mode");let t=[],e;for(e=0;e+2<=s.length;e+=2){let n=z.indexOf(s.charAt(e))*45;n+=z.indexOf(s.charAt(e+1)),m(n,11,t)}return e<s.length&&m(z.indexOf(s.charAt(e)),6,t),new E(nt,s.length,t)}function rt(s){return s===""?[]:$(s)?[ot(s)]:T(s)?[it(s)]:[O(at(s))]}function $(s){return Z.test(s)}function T(s){return J.test(s)}function lt(s,t){let e=0;for(let n of s){let o=S(n.mode,t);if(n.numChars>=1<<o)return Number.POSITIVE_INFINITY;e+=4+o+n.bitData.length}return e}function at(s){s=encodeURI(s);let t=[];for(let e=0;e<s.length;e++)s.charAt(e)!=="%"?t.push(s.charCodeAt(e)):(t.push(Number.parseInt(s.substring(e+1,e+3),16)),e+=2);return t}function B(s){if(s<y||s>I)throw new RangeError("Version number out of range");let t=(16*s+128)*s+64;if(s>=2){let e=Math.floor(s/7)+2;t-=(25*e-10)*e-55,s>=7&&(t-=36)}return t}function P(s,t){return Math.floor(B(s)/8)-v[t[0]][s]*k[t[0]][s]}function ct(s){if(s<1||s>255)throw new RangeError("Degree out of range");let t=[];for(let n=0;n<s-1;n++)t.push(0);t.push(1);let e=1;for(let n=0;n<s;n++){for(let o=0;o<t.length;o++)t[o]=_(t[o],e),o+1<t.length&&(t[o]^=t[o+1]);e=_(e,2)}return t}function ht(s,t){let e=t.map(n=>0);for(let n of s){let o=n^e.shift();e.push(0),t.forEach((i,r)=>e[r]^=_(i,o))}return e}function _(s,t){if(s>>>8||t>>>8)throw new RangeError("Byte out of range");let e=0;for(let n=7;n>=0;n--)e=e<<1^(e>>>7)*285,e^=(t>>>n&1)*s;return e}function ft(s,t,e=1,n=40,o=-1,i=!0){if(!(y<=e&&e<=n&&n<=I)||o<-1||o>7)throw new RangeError("Invalid value");let r,l;for(r=e;;r++){let h=P(r,t)*8,f=lt(s,r);if(f<=h){l=f;break}if(r>=n)throw new RangeError("Data too long")}for(let h of[F,N,L])i&&l<=P(r,h)*8&&(t=h);let a=[];for(let h of s){m(h.mode[0],4,a),m(h.numChars,S(h.mode,r),a);for(let f of h.getData())a.push(f)}let c=P(r,t)*8;m(0,Math.min(4,c-a.length),a),m(0,(8-a.length%8)%8,a);for(let h=236;a.length<c;h^=253)m(h,8,a);let u=Array.from({length:Math.ceil(a.length/8)},()=>0);return a.forEach((h,f)=>u[f>>>3]|=h<<7-(f&7)),new C(r,t,u,o)}function U(s,t){let{ecc:e="L",boostEcc:n=!1,minVersion:o=1,maxVersion:i=40,maskPattern:r=-1,border:l=1}=t||{},a=typeof s=="string"?rt(s):Array.isArray(s)?[O(s)]:void 0;if(!a)throw new Error(`uqr only supports encoding string and binary data, but got: ${typeof s}`);let c=ft(a,q[e],o,i,r,n),u=ut({version:c.version,maskPattern:c.mask,size:c.size,data:c.modules,types:c.types},l);return t?.invert&&(u.data=u.data.map(h=>h.map(f=>!f))),t?.onEncoded?.(u),u}function ut(s,t=1){if(!t)return s;let{size:e}=s,n=e+t*2;s.size=n,s.data.forEach(i=>{for(let r=0;r<t;r++)i.unshift(!1),i.push(!1)});for(let i=0;i<t;i++)s.data.unshift(Array.from({length:n},r=>!1)),s.data.push(Array.from({length:n},r=>!1));let o=g.Border;s.types.forEach(i=>{for(let r=0;r<t;r++)i.unshift(o),i.push(o)});for(let i=0;i<t;i++)s.types.unshift(Array.from({length:n},r=>o)),s.types.push(Array.from({length:n},r=>o));return s}return j(dt);})();
