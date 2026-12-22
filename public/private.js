// A link authorizes a single admission. Only the per-seat token can resume.
// Keep it in the current tab and never put it in a URL or diagnostics.
export function privateMatch({mode,root,notice,t,release,send}) {
  const url=new URL(location.href);
  const access=url.searchParams.get('private');
  if (!access) return;
  let room=url.searchParams.get('room');
  let ticket=access==='join' ? url.hash.slice(1) : '';
  url.hash='';
  history.replaceState(null,'',url);
  const local=location.hostname==='127.0.0.1';
  const storageKey=()=>'chokepoint.seat.'+room;
  let token,role,expiry=0,peer,connection,managing=false;
  let copyTimer,confirmUntil=0,peerDeadline=0;
  // Opening one's own link in the same tab must not consume the guest
  // invitation or overwrite the host's existing seat.
  if ((access==='play' || access==='join') && room) {
    try { token=sessionStorage.getItem(storageKey()); } catch {}
  }

  function retryInvite() {
    if (!token || !ticket) return false;
    token=undefined;
    return !!request();
  }

  function request() {
    if (token) return {type:'resume',room,token};
    if (access==='host' && !room) return {type:'create',mode};
    if (access==='join' && room && /^[\w-]{43}$/.test(ticket)) return {type:'join',room,invite:ticket};
  }

  function welcome(packet) {
    ticket='';
    mode=packet.mode;
    room=packet.room;
    token=packet.token;
    role=packet.role;
    try { sessionStorage.setItem(storageKey(),token); } catch {}
    url.searchParams.set('room',room);
    url.searchParams.set('private','play');
    history.replaceState(null,'',url);
    updateLink(packet);
  }

  function finish() {
    if (room && token) {
      try {
        if (sessionStorage.getItem(storageKey())===token) sessionStorage.removeItem(storageKey());
      } catch {}
    }
    ticket=token=undefined;
    updateLink({});
    dismiss();
  }

  root.classList.add('private-match');
  // These labels are fixed translations. All credentials go into properties.
  const panel=document.createElement('div');
  panel.id='private-panel';
  panel.hidden=true;
  panel.innerHTML=`
    <section id="private-invite" hidden>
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
  root.append(menu);
  const back=document.createElement('a');
  back.href='/';
  back.textContent=t('Private matches','Parties privées');
  back.hidden=true;
  notice.append(back);
  const copyLabel=t('Copy link','Copier le lien');
  field.addEventListener('focus',()=>field.select());
  copy.onclick=async()=>{
    if (!field.value) return;
    try {
      await navigator.clipboard.writeText(field.value);
      copy.textContent=t('Copied','Lien copié');
    } catch {
      field.focus();
      field.select();
      copy.textContent=t('Copy manually','Copie manuelle');
    }
    clearTimeout(copyTimer);
    copyTimer=setTimeout(()=>{copy.textContent=copyLabel;},2400);
  };
  byId('renew-invite').onclick=()=>send({type:'invite'});
  byId('dismiss-private').onclick=dismiss;
  cancel.onclick=()=>{
    if (connection==='playing' && performance.now()>confirmUntil) {
      confirmUntil=performance.now()+4000;
      refresh();
    } else send({type:'cancel'});
  };
  function updateLink(packet) {
    clearTimeout(copyTimer);
    copy.textContent=copyLabel;
    field.value=packet.invite ? location.origin+'/invite/'+mode+'/'+room+'#'+packet.invite : '';
    expiry=packet.invite ? performance.now()+packet.expiresInMs : 0;
    if (local && field.value) guest.href=field.value;
    else guest.removeAttribute('href');
    refresh();
  }
  function refresh() {
    if (field.value && performance.now()>=expiry) return updateLink({});
    if (panel.hidden) return;
    const left=Math.ceil((expiry-performance.now())/1000);
    const time=Math.floor(left/60)+':'+String(left%60).padStart(2,'0');
    copy.disabled=!field.value;
    field.parentElement.hidden=copy.disabled;
    guest.hidden=!local || copy.disabled;
    const reserved=connection==='waiting' && peerDeadline>performance.now();
    byId('renew-invite').disabled=reserved;
    status.textContent=reserved ?
      t('Guest reconnecting','Reconnexion de l’invité')+' · '+Math.ceil((peerDeadline-performance.now())/1000)+' s' :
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
  function toggle() {
    if (role!=='host' || connection!=='playing') return;
    release();
    if (managing) return dismiss();
    managing=true;
    if (document.pointerLockElement) document.exitPointerLock();
    notice.hidden=false;
    panel.hidden=false;
    if (peer===0 && !field.value) send({type:'invite'});
    controls();
  }
  menu.onclick=toggle;
  function controls() {
    if (role!=='host' || connection!=='playing') return;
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
    const changed=peer!==packet.peerReserveMs;
    peer=packet.peerReserveMs;
    peerDeadline=performance.now()+(peer || 0);
    if (packet.status==='playing' && peer===null && field.value) {
      updateLink({});
      if (managing) dismiss();
    }
    if (changed) controls();
  }
  function announce(next) {
    dismiss();
    connection=next;
    const host=role==='host';
    menu.hidden=!host || next!=='playing';
    panel.hidden=!host || next!=='waiting';
    invite.hidden=panel.hidden;
    byId('dismiss-private').hidden=next!=='playing';
    back.hidden=!['ended','error','closed'].includes(next);
    if (next==='playing') controls();
    refresh();
  }
  return {request,retryInvite,welcome,finish,updateLink,announce,toggle,state,
    get room(){return room;},get role(){return role;},get managing(){return managing;}};
}
