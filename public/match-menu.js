import {mountMatchOptions} from './match-options.js';

// The match clock belongs to the host. This modal controls only this tab,
// even if its player dies, respawns or is already watching the match.
export function createMatchMenu({t,root,mapName,getView,role,controls,meter,toggleNetwork,resume,manage,leave}) {
  const dialog=document.createElement('dialog');
  dialog.id='match-menu';
  dialog.dataset.spectatorWorld='';
  dialog.setAttribute('role','dialog');
  dialog.innerHTML=`
    <section class="m-card match-home">
      <div class="cz-brand"></div>
      <h2 id="match-heading" class="m-h">${t('Match menu','Menu de partie')}</h2>
      <p id="match-live" class="m-line">${t('The match is still running.','La partie continue.')}</p>
      <div class="m-actions col">
        <button class="btn primary" data-action="resume">${t('Back to match','Retour au jeu')}</button>
        <button class="btn" data-action="options">Options</button>
        <button class="btn" data-action="controls">${t('Controls','Commandes')}</button>
        <button class="btn" data-action="network">${t('Network stats','Statistiques réseau')}<span></span></button>
        <button class="btn" data-action="manage">${t('Manage match','Gérer la partie')}</button>
        <button class="btn cz-return" data-action="leave"></button>
      </div>
    </section>
    <section class="panel" hidden>
      <header class="panel-h">
        <div class="tabs" role="tablist" aria-label="${t('Match preferences','Préférences de jeu')}">
          <button class="tab" role="tab" id="match-options-tab" aria-controls="match-options" data-page="options">Options</button>
          <button class="tab" role="tab" id="match-controls-tab" aria-controls="match-controls" data-page="controls">${t('Controls','Commandes')}</button>
        </div>
        <button class="btn small" data-action="back">${t('Close','Fermer')}</button>
      </header>
      <section class="panel-b local-settings" role="tabpanel" id="match-options" aria-labelledby="match-options-tab" hidden></section>
      <section class="panel-b match-controls" role="tabpanel" id="match-controls" aria-labelledby="match-controls-tab" tabindex="0" hidden></section>
    </section>
    <section class="cz-exit-dialog" hidden>
      <h2 id="match-question"></h2>
      <p id="match-consequence"></p>
      <div class="cz-dialog-actions">
        <button class="btn primary" data-action="stay">${t('Stay','Rester')}</button>
        <button class="btn" data-action="confirm"></button>
      </div>
    </section>`;
  document.body.append(dialog);
  const find=selector=>dialog.querySelector(selector);
  find('.cz-brand').textContent='CHOKEPOINT · '+mapName.toUpperCase();
  const button=action=>find('[data-action="'+action+'"]');
  const home=find('.match-home'), panel=find('.panel'), confirm=find('.cz-exit-dialog');
  const tabs=[...find('.tabs').children];
  const options=mountMatchOptions(find('.local-settings'),{t,getView,root});
  let shortcut=false,previous;
  function networkLabel() {
    button('network').setAttribute('aria-pressed',String(!meter.hidden));
    button('network').querySelector('span').textContent=meter.hidden?t('Off','Non'):t('On','Oui');
  }
  function describe(title,description) {
    dialog.setAttribute('aria-labelledby',title);
    dialog.setAttribute('aria-describedby',description);
  }
  function main(action='resume') {
    shortcut=false;
    panel.hidden=confirm.hidden=true;
    home.hidden=false;
    home.inert=false;
    button('manage').hidden=role()!=='host';
    button('leave').textContent=role()==='host' ? t('End match','Terminer la partie') :
      role()==='spectator' ? t('Stop watching','Quitter le mode spectateur') : t('Leave match','Quitter la partie');
    networkLabel();
    describe('match-heading','match-live');
    button(action).focus();
  }
  function showPanel(action) {
    home.inert=true;
    panel.hidden=false;
    for (const tab of tabs) {
      const selected=tab.dataset.page===action;
      tab.setAttribute('aria-selected',String(selected));
      tab.tabIndex=selected?0:-1;
      const section=find('#'+tab.getAttribute('aria-controls'));
      section.hidden=!selected;
      if (selected) {
        if (action==='options') options.refresh();
        else controls(section);
        section.scrollTop=0;
        describe(tab.id,'match-live');
        tab.focus();
      }
    }
  }
  function question() {
    const host=role()==='host', viewer=role()==='spectator';
    home.hidden=true;
    confirm.hidden=false;
    find('#match-question').textContent=host ? t('End the match for everyone?','Terminer la partie pour tout le monde?') :
      viewer ? t('Stop watching?','Quitter le mode spectateur?') : t('Leave the match?','Quitter la partie?');
    find('#match-consequence').textContent=host ?
      t('All players and spectators will be disconnected. This match cannot be resumed.',
        'Tous les joueurs et spectateurs seront déconnectés. La partie ne pourra pas reprendre.') :
      viewer ? t('The match will continue. You’ll need a new invitation to watch again.',
        'La partie continuera. Il vous faudra une nouvelle invitation pour la regarder de nouveau.') :
      !role() ? t('A bot will take your place.','Un bot prendra votre place.') :
      t('A bot will take your place. You’ll need a new invitation to rejoin this private match.',
        'Un bot prendra votre place. Il vous faudra une nouvelle invitation pour revenir dans cette partie privée.');
    button('confirm').textContent=button('leave').textContent;
    describe('match-question','match-consequence');
    button('stay').focus();
  }
  function refreshControls() {
    const section=find('.match-controls');
    if (dialog.open && !panel.hidden && !section.hidden) controls(section);
  }
  function open(action='resume') {
    if (dialog.open) return;
    main(action==='manage'?'manage':'resume');
    dialog.showModal();
    if (action==='options') {
      shortcut=true;
      showPanel('options');
    } else button(action).focus();
  }
  function back() {
    if (!confirm.hidden) return main('leave');
    if (!panel.hidden && !shortcut) return main(previous);
    dialog.close();
    resume();
  }
  function key(event) {
    const {code}=event;
    const tab=event.target.closest?.('[role="tab"]');
    if (code==='Escape' || (code==='F3' && confirm.hidden)) {
      event.preventDefault();
      if (event.type!=='keydown' || event.repeat) return;
      if (code==='F3' && find('.local-settings').hidden) {
        previous='options';
        showPanel('options');
      } else back();
    } else if (!home.hidden && panel.hidden && ['ArrowUp','ArrowDown','Home','End'].includes(code)) {
      event.preventDefault();
      if (event.type!=='keydown') return;
      const choices=[...home.querySelectorAll('button:not([hidden])')];
      const index=choices.indexOf(document.activeElement);
      const next=code==='Home'?0:code==='End'?choices.length-1:index+(code==='ArrowUp'?-1:1);
      choices[(next+choices.length)%choices.length].focus();
    } else if (tab && ['ArrowLeft','ArrowRight','Home','End'].includes(code)) {
      event.preventDefault();
      if (event.type==='keydown') showPanel(code==='Home' || (code!=='End' && tab===tabs[1])?'options':'controls');
    }
  }
  dialog.addEventListener('cancel',event=>{event.preventDefault();back();});
  dialog.addEventListener('click',event=>{
    const target=event.target.closest('button');
    const action=target?.dataset.action || target?.dataset.page;
    switch (action) {
      case 'resume': case 'stay': case 'back': back();break;
      case 'options': case 'controls':
        if (panel.hidden) previous=action;
        showPanel(action);
        break;
      case 'network': toggleNetwork();networkLabel();break;
      case 'manage': dialog.close();manage();break;
      case 'leave': question();break;
      case 'confirm': dialog.close();leave();break;
    }
  });
  return {open,key,options,refreshControls,get visible(){return dialog.open;},close(){dialog.close();}};
}
