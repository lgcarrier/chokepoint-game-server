const language = window.CZMapLanguage;
const query = new URLSearchParams(location.search).get('lang');
const toggle = document.getElementById('language');
const variant = document.getElementById('variant');
const available = {
  defusal:variant.dataset.defusal.split(' '),
  hostage:variant.dataset.rescue.split(' '),
};
const map = document.getElementById('map');
const create = document.getElementById('create-match');
const hint = document.getElementById('invite-hint');

if (document.querySelector('meta[name="chokepoint-invitations"]')) {
  hint.textContent = 'Internet match · Send the single-use link to one friend. Keep this computer awake while you play.';
  hint.dataset.fr = 'Partie en ligne · Envoyez le lien à un ami. Gardez votre ordinateur éveillé pendant la partie.';
} else if (['127.0.0.1','localhost','[::1]'].includes(location.hostname)) {
  hint.textContent = 'Your single-use invite link will only work on this device.';
  hint.dataset.fr = 'Le lien à usage unique fonctionnera seulement sur cet appareil.';
}
const labels = Array.from(document.querySelectorAll('[data-fr]'),
  node=>({node,en:node.textContent,fr:node.dataset.fr}));

function render() {
  const lang = language.language;
  document.documentElement.lang = lang==='fr' ? 'fr-CA' : 'en';
  document.title = (lang==='fr' ? 'Partie privée' : 'Private match')+' · Chokepoint';
  toggle.lang = lang==='fr' ? 'en' : 'fr-CA';
  toggle.querySelector('span').textContent = lang==='fr' ? 'English' : 'Français';
  for (const label of labels) label.node.textContent = label[lang];
  map.setAttribute('aria-label',lang==='fr' ? 'Carte' : 'Map');
  const choices=available[variant.value];
  for (const option of map.options) {
    option.disabled=option.hidden=!choices.includes(option.value);
  }
  if (!choices.includes(map.value)) map.value=choices[0];
  const poster=map.value==='frontenac' ? 'backgrounds/frimas.webp' : 'vintage-maps/'+map.value+'.jpg';
  const image=document.querySelector('.poster img');
  if (!image.src.endsWith('/'+poster)) image.src='/assets/launcher/'+poster;
  const mode = document.querySelector('input[name="mode"]:checked').value;
  const fair=document.getElementById('fair');
  const supported=mode==='versus' && !!document.querySelector('meta[name="chokepoint-network"]');
  fair.closest('label').hidden=!supported;
  create.href = '/private/'+mode+'?lang='+lang+(map.value==='frontenac' ? '' : '&map='+map.value)+
    (variant.value==='hostage' ? '&variant=hostage' : '')+(supported && fair.checked ? '&fair=1' : '');
}

if (query==='fr' || query==='en') language.choose(query);
toggle.addEventListener('click',()=>{
  const lang = language.language==='fr' ? 'en' : 'fr';
  language.choose(lang);
  const url = new URL(location.href);
  url.searchParams.set('lang',lang);
  history.replaceState(null,'',url);
});
window.addEventListener('maplanguagechange',render);
window.addEventListener('pageshow',render);
map.addEventListener('change',render);
variant.addEventListener('change',render);
document.querySelector('fieldset').addEventListener('change',render);
render();
