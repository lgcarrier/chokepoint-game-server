// Run before parsing the page. The invitation never goes in a URL sent
// to the server, the DOM or web storage. Link previews cannot redeem it.
(() => {
  const path=/^\/(invite|watch)\/(coop|versus)\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(location.pathname);
  const [,access,mode,room]=path || [];
  const spectator=access==='watch';
  const variant=new URLSearchParams(location.search).get('variant') ?? 'defusal';
  const mapId=new URLSearchParams(location.search).get('map') ?? 'frontenac';
  function takeInvite() {
    const secret=location.hash.slice(1);
    history.replaceState(null,'',location.pathname+location.search);
    return path && location.protocol==='https:' && /^[\w-]{43}$/.test(secret) ? secret : '';
  }
  let invite=takeInvite();
  let fr=/^fr(?:-|$)/i.test(navigator.language);
  const languageKey='chokepoint.map-language.v1';
  try {
    const saved=localStorage.getItem(languageKey);
    if (saved==='en' || saved==='fr') fr=saved==='fr';
  } catch {}
  let state=invite ? 'ready' : 'missing';
  const t=(en,french)=>fr ? french : en;

  document.addEventListener('DOMContentLoaded',()=>{
    const byId=id=>document.getElementById(id);
    const language=byId('language'), join=byId('join-match');

    function render() {
      document.documentElement.lang=fr ? 'fr-CA' : 'en';
      const label=spectator ? t('Spectator invitation','Invitation à regarder la partie') :
        t('Private invitation','Invitation privée');
      document.title=label+' · Chokepoint';
      language.lang=fr ? 'en' : 'fr-CA';
      byId('toggle').textContent=t('Français','English');
      byId('invitation').textContent=label;
      byId('map').textContent=({frontenac:'Frimas',gorge:'Gorge',
        line42:t('Line 42','Ligne 42'),spillway:t('Spillway','Déversoir'),
        ruelle:'Ruelle',ferry:'Ferry',beton:'Béton','sugar-shack':t('Sugar Shack','Cabane à sucre'),
        abyss:'Abyss',yokocho:'Yokocho'})[mapId];
      byId('mission').textContent=variant==='hostage' ? t('Hostage Rescue','Sauvetage d’otages') : t('Bomb defusal','Désamorçage');
      byId('teams').textContent=t('5v5','5 contre 5');
      byId('mode').textContent=!mode ? '' : mode==='coop' ?
        t('Co-op','En coopération') : t('Versus','Face à face');
      const [action,detail]={
        ready:spectator ? [t('Watch match','Regarder la partie'),
          t('Fly the camera freely and watch both teams without taking a player’s seat.',
            'Suivez les deux équipes en caméra libre sans prendre la place d’un joueur.')] :
          [t('Join match','Joindre la partie'), mode==='coop' ?
          t('Play on the same team as your host against five bots.','Jouez avec votre hôte contre cinq bots.') :
          t('Face your host with four bots on each team.','Affrontez votre hôte avec quatre bots par équipe.')],
        joining:[t('Joining…','Connexion…'),t('Checking your invitation…','Vérification de votre invitation…')],
        retry:[t('Try again','Réessayer'),t('Couldn’t reach the match. Check your connection and try again.',
          'Connexion impossible. Vérifiez votre connexion et réessayez.')],
        busy:[t('Already connected','Session en cours'),
          t('A match is already open in this browser. Open the original link in a separate browser profile to keep both sessions.',
            'Une partie est déjà ouverte dans ce navigateur. Ouvrez le lien original dans un autre profil pour garder les deux sessions.')],
        expired:[t('Invitation unavailable','Invitation indisponible'),t('This link expired or was already used. Ask your host for a new one.',
          'Ce lien a expiré ou a déjà servi. Demandez un nouveau lien à votre hôte.')],
        missing:[t('Incomplete invitation','Invitation incomplète'),t('Reopen the full link your host sent you. Refreshing this page clears the invitation.',
          'Rouvrez le lien complet de votre hôte. Actualiser cette page efface l’invitation.')],
      }[state];
      byId('detail').textContent=detail;
      byId('action').textContent=action;
      join.disabled=!invite || state==='joining';
      byId('hint').textContent=invite ? t('This invitation works once.','Cette invitation est à usage unique.') : '';
    }

    // A renewed link for the same room can change just the fragment.
    window.addEventListener('hashchange',()=>{
      const next=takeInvite();
      if (state==='joining') return;
      invite=next;
      state=invite ? 'ready' : 'missing';
      render();
    });
    language.addEventListener('click',()=>{
      fr=!fr;
      try { localStorage.setItem(languageKey,fr ? 'fr' : 'en'); } catch {}
      render();
    });
    join.addEventListener('click',async()=>{
      if (!invite || state==='joining') return;
      state='joining';
      render();
      try {
        const response=await fetch('/admit',{
          method:'POST',mode:'same-origin',credentials:'same-origin',redirect:'error',
          cache:'no-store',referrerPolicy:'same-origin',signal:AbortSignal.timeout(15000),
          headers:{'Content-Type':'application/json'},body:JSON.stringify({room,mode,mapId,variant,invite,...(spectator && {spectator:true})}),
        });
        if (response.status===200) {
          const {location:target}=await response.json();
          if (typeof target==='string' && target.startsWith('/chokepoint.html?') && !target.includes('#')) {
            invite='';
            location.replace(target);
            return;
          }
        }
        if ([400,401,403,404,409,410].includes(response.status)) {
          state=response.status===409 ? 'busy' : 'expired';
          invite='';
        } else state='retry';
      } catch {
        state='retry';
      }
      render();
    });
    render();
  });
})();
