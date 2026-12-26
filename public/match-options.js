import {mountSwitchSettings} from '/engine/combat/slots.js';

// Reuse the engine's validated preferences and live audio/render controls.
// Its own pause screen cannot be shown over a running network match.
export function mountMatchOptions(container,{t,getView,root}) {
  const view=getView();
  const {settings,applySettings}=view.menus;
  const doc=root.ownerDocument;
  const quality=[
    ['low',t('Low','Faible')],['medium',t('Medium','Moyenne')],
    ['high',t('High','Élevée')],['ultra','Ultra'],
  ];
  function slider(id,title,min,max,step) {
    return `<div class="row">
      <label for="local-${id}">${title}</label>
      <div class="slider">
        <input type="range" id="local-${id}" min="${min}" max="${max}" step="${step}">
        <output for="local-${id}"></output>
      </div>
    </div>`;
  }
  container.innerHTML=`
    <div class="row">
      <label id="local-quality">${t('Graphics quality','Qualité graphique')}</label>
      <div class="seg" role="group" aria-labelledby="local-quality">
        ${quality.map(([key,title])=>`<button type="button" data-q="${key}">${title}</button>`).join('')}
      </div>
    </div>
    ${slider('sens',t('Mouse sensitivity','Sensibilité de la souris'),.2,3,.05)}
    <div class="row">
      <label for="local-invert">${t('Invert Y','Inverser l’axe vertical')}</label>
      <button type="button" id="local-invert" class="toggle" data-act="invert"><i></i><span></span></button>
    </div>
    ${slider('vol',t('Master volume','Volume général'),0,100,1)}
    ${slider('fov',t('Field of view','Champ de vision'),60,95,1)}
    <div class="row">
      <label id="local-display" for="local-fullscreen">${t('Display','Affichage')}</label>
      <button type="button" id="local-fullscreen" class="btn small" data-act="fullscreen"
        aria-labelledby="local-display local-screen-mode"><span id="local-screen-mode"></span></button>
    </div>
    <p class="panel-note">${t('The game may lower graphics quality to keep the match running smoothly.',
      'Le jeu peut réduire la qualité graphique pour maintenir la fluidité de la partie.')}</p>`;
  mountSwitchSettings(container);

  const find=id=>container.querySelector('#local-'+id);
  const sens=find('sens'),volume=find('vol'),fov=find('fov'),invert=find('invert');
  const presets=container.querySelectorAll('[data-q]');
  function change(key,value) {
    settings[key]=value;
    applySettings(key);
    try { localStorage.setItem('chokepoint.settings.v1',JSON.stringify(settings)); } catch {}
    refresh();
  }
  for (const button of presets) button.onclick=()=>change('quality',button.dataset.q);
  sens.oninput=()=>change('sens',sens.valueAsNumber);
  volume.oninput=()=>change('volume',volume.valueAsNumber/100);
  fov.oninput=()=>change('fov',fov.valueAsNumber);
  invert.onclick=()=>change('invertY',!settings.invertY);

  // The game canvas and multiplayer interface are siblings. Fullscreen
  // their common document so both remain visible and interactive.
  const screen=find('fullscreen'),mode=find('screen-mode'),surface=doc.documentElement;
  const enter=surface.requestFullscreen || surface.webkitRequestFullscreen;
  const exit=doc.exitFullscreen || doc.webkitExitFullscreen;
  const full=()=>doc.fullscreenElement || doc.webkitFullscreenElement;
  screen.parentElement.hidden=!enter || !exit || doc.fullscreenEnabled===false || doc.webkitFullscreenEnabled===false;
  function display() {
    mode.textContent=full() ? t('Exit fullscreen','Quitter le plein écran') : t('Enter fullscreen','Passer en plein écran');
  }
  screen.onclick=async()=>{
    try {
      if (full()) await exit.call(doc);
      else await enter.call(surface);
    } catch {
      mode.textContent=t('Fullscreen unavailable','Plein écran indisponible');
    }
  };
  doc.addEventListener('fullscreenchange',display);
  doc.addEventListener('webkitfullscreenchange',display);

  function refresh() {
    for (const button of presets) button.setAttribute('aria-pressed',String(button.dataset.q===view.quality));
    sens.value=settings.sens;
    sens.nextElementSibling.value=settings.sens.toFixed(2).replace('.',t('.',','))+'×';
    volume.value=Math.round(settings.volume*100);
    volume.nextElementSibling.value=volume.value+t('%',' %');
    fov.value=settings.fov;
    fov.nextElementSibling.value=fov.value+'°';
    invert.setAttribute('aria-pressed',String(settings.invertY));
    invert.querySelector('span').textContent=settings.invertY ? t('On','Oui') : t('Off','Non');
    display();
  }
  refresh();
  return {refresh,get sensitivity(){return settings.sens;},get invertY(){return settings.invertY;}};
}
