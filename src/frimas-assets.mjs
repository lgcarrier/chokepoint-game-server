// Exact paths for the authenticated multiplayer guest. Adding a file to dist or
// public must never make it remotely readable by default. The gateway checks
// the session, canonical path, query and resolved file before serving it.
import {existsSync, lstatSync, readFileSync, readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {operatorRoster} from './operators.mjs';
const files=new Set();
const words=text=>text.trim().split(/\s+/);
function allow(directory,names,extension='') {
  for (const name of words(names)) files.add(directory+'/'+name+extension);
}
const scripts=(directory,names)=>allow(directory,names,'.js');

allow('',`
  analytics.js chokepoint.html crossing.css crossing.js game-bridge.css game-bridge.js gameplay-format.js
  gameplay-store.js map-language.js match-rules.js mods.js registry.json
`);
allow('/engine',`
  analytics.js audio.js buy-menu.js defusal.js effects.js game.css gameplay.js identity.js interface.js match.js mouse-look.js performance.js
  physics.js player.js radar.js radio.js radio-ui.js runtime.js shadows.js spectator.js start.js synthesis.js
  weapon-overlays.css world.js
`);
scripts('/engine/audio','banks emitters packs scene sound');
scripts('/engine/bots','combat decisions defusal escort navigation policy rescue tactics');
scripts('/engine/combat','arsenal equipment firearms flashbang inventory knife slots timing');
scripts('/engine/practice','format');
scripts('/engine/props',`
  build catalog interior-catalog interior-dispatch interior-model-kit interior-modern
  interior-traditional landscape-catalog landscape-models yard-catalog yard-models
`);
scripts('/engine/rules','buy config demolition hostage-fear simulation vip');
scripts('/engine/simulation',`
  clearance collision defusal equipment flashbang hearing hit-volumes hostage-frames human-movement multiplayer-maps prediction radio
  operator-data operator-frames operator-shapes operator-state round-bots round sounds
`);
scripts('/engine/sprites','actors atlas c4 carrier controller gear gear-preload gear-renderer match-preload network-gear opening-sheets operator operator-pages operator-picker operator-pose view-cache visitor');
allow('/local','client.css client.js connection.js match-menu.js match-options.js private.css private.js reconciliation.js view.js observer.js');

// The standard boot imports mods.js and its shared kit definitions. Several
// renderer modules reuse art helpers housed under other official maps.
// Serve just the supported scenes and their explicit dependencies.
scripts('/maps/community/v2',`
  alloy alpine-sky arid-weather art canyon-terrain ceramic clay-weather connector desert-terrain
  district-format district dune factory-terrain format freight harbor-apron harbor-format harbor-port kit
  ladders landscape loft-rounds loft-terrain loft-weather mill mineral mission-terrain oasis-terrain
  ochre overcast-sky presentation quay-terrain rail-weather robots routes rural-terrain rural-weather
  sand sheltered studio terminal-weather terminal terrain weather
`);

scripts('/maps/official',`
  bastion/bastion-layout bayou/bayou-finishes bayou/bayou-materials bayou/bayou-wetlands
  cloister/cloister-ornaments isotope/isotope-finishes nightshift/nightshift-surfaces whiteout/whiteout-rock
  basilique/basilique-architecture basilique/basilique-landscape nightshift/nightshift-atrium
  nightshift/nightshift-offices nightshift/nightshift-operations nocturne/nocturne-houses
  nocturne/nocturne-interiors nocturne/nocturne-ornaments nocturne/nocturne-surroundings
  dry-dock/drydock-placements rig09/rig09-detail rig09/rig09-materials
  switchback/switchback-layout switchback/switchback-manor worlds
`);
scripts('/maps/official/abyss',`
  art exhibits forest gallery gameplay interiors layout lighting machinery mosaic ocean pipework
  plant polyps scene
`);
scripts('/maps/official/beton',`
  aggregate art audio borders court duplex finishes gallery gameplay garden habitat horizon
  layout parking props riverboat rounds scene signs skylights
`);
scripts('/maps/official/ferry',`
  art environment finishes gameplay garage hull layout livery lounge-finish lounge machinery
  outfit promenade river-banks scene superstructure vehicles
`);
scripts('/maps/official/frontenac',`
  frontenac-art frontenac-chateau frontenac-details frontenac-environment frontenac-festival
  frontenac-finishes frontenac-gameplay frontenac-interiors frontenac-landscape frontenac-layout
  frontenac-level frontenac-round-map scene
`);
scripts('/maps/official/gorge',`
  art ceramics crossings environment finishes gameplay landscape layout masonry municipal props
  river rounds scene village
`);
scripts('/maps/official/kowloon',`
  kowloon-art kowloon-buildings kowloon-district kowloon-environment kowloon-interiors
  kowloon-materials kowloon-neon kowloon-props
`);
scripts('/maps/official/line42',`
  art audio concourse finishes gameplay graphics layout platform rounds scene street wayfinding
`);
scripts('/maps/official/marquee','marquee-decor');
scripts('/maps/official/ruelle',`
  art depanneur finishes foliage gameplay interiors joinery layout lighting murals plateau
  rounds scene street-print street
`);
scripts('/maps/official/spillway',`
  architecture civil daylight environment finish gameplay hoists landscape layout machinery powerhouse-finish
  powerhouse roadworks rounds scene service-routes station water woodland
`);
scripts('/maps/official/sugar-shack',`
  art boilers cellar deposits dining environment finishes fleet gameplay landscape layout props
  scene sugar-prints thaw timber-graphics timber-roofs timber vehicles woodland
`);
scripts('/maps/official/yokocho',`
  district festival fixtures gameplay layout rounds scene shopfronts shrine street-print streets
  transit venue-graphics venue-surfaces venues wayfinding
`);
scripts('/maps/shared',`
  bastion-sea chasm-environment common sandstone-palms
  basilique-art basilique-atelier basilique-environment basilique-finishes basilique-layout
  basilique-ornaments basilique-winter chasm-art cloister-masonry desert-daylight drydock-finishes industrial-materials
  isotope-storm map-weather-effects marquee-exterior masonry-finishes nightshift-art nocturne-art
  nocturne-materials switchback-landscape terracotta-materials village-detail-recipes
  village-procedural-finishes
`);
scripts('/rendering',`
  CombatEffects EnvironmentManager FoliageSystem ImpactSurfaces LightingManager PostProcessingManager
  ProceduralMaterials QualityPresets ReflectionManager RenderPipeline RenderProfiles SMAA ShadowManager
  ViewmodelLighting VintageFinish
`);
allow('/rendering/smaa','area.png search.png shaders.js');
scripts('/vendor/three','three.core.min three.module.min');

allow('/assets/launcher',`
  reticle.svg backgrounds/frimas.webp vintage-maps/frontenac.jpg loading/frimas.webp loading/snow.webp
  vintage-maps/gorge.jpg vintage-maps/line42.jpg vintage-maps/spillway.jpg
  vintage-maps/beton.jpg vintage-maps/ferry.jpg vintage-maps/ruelle.jpg vintage-maps/sugar-shack.jpg
  vintage-maps/abyss.jpg vintage-maps/yokocho.jpg loading/decks/abyss.webp loading/decks/yokocho.webp
  loading/field_biologist.webp loading/dr_nakamura.webp loading/bubbles.webp
  loading/decks/rig09.webp loading/decks/switchback.webp loading/embers.webp
  loading/decks/cloister.webp loading/decks/nightshift.webp loading/decks/isotope.webp loading/rain.webp
  loading/c_squadron.webp loading/free_rifles-c4.webp loading/gi_7.webp loading/navtac.webp
  loading/red_cell-c4.webp loading/jackal_crew-c4.webp
  loading/red_cell.webp loading/jackal_crew.webp loading/free_rifles.webp
  loading/janitor.webp loading/brother_matteo.webp loading/quebec_guide.webp
`);
allow('/assets/hud','symbols.svg');
allow('/assets/hud/items',`
  index.js interface.js interface.css buy_atlas.png buy_atlas_dim.png
  killfeed_atlas.png killfeed_atlas@2x.png killfeed_atlas_hl.png killfeed_atlas@2x_hl.png
  killfeed_atlas_outline.png killfeed_atlas@2x_outline.png
  stats_atlas.png stats_atlas@2x.png stats_atlas_mono.png stats_atlas@2x_mono.png
`);

const gameRoot=process.env.CHOKEPOINT_GAME_DIR || fileURLToPath(new URL('../../chokepoint-game',import.meta.url));
// Only newer Frontenac and Sugar Shack builds share a civilian cast module.
const castModule='/maps/shared/quebec-hostages.js';
if (lstatSync(join(gameRoot,'dist',castModule),{throwIfNoEntry:false})?.isFile()) files.add(castModule);

// Audio packs are optional and generated at build time. Only expose verified
// release names, never an arbitrary file added to the pack directory.
const packDir=join(gameRoot,'dist/assets/audio/packs');
if (existsSync(packDir)) for(const entry of readdirSync(packDir,{withFileTypes:true})) {
  const match=/^(?:arsenal|effects|steps|radio-en|radio-fr)-([a-f0-9]{16})\.json$/.exec(entry.name);
  if (!match || !entry.isFile()) continue;
  const data=readFileSync(join(packDir,entry.name));
  if (data.length>1024*1024 || createHash('sha256').update(data).digest('hex').slice(0,16)!==match[1])
    throw Error('Unexpected sound pack '+entry.name);
  files.add('/assets/audio/packs/'+entry.name);
}

// These banks are loaded by the shared combat audio engine, including both
// teams' radio clips in the guest's preferred language.
allow('/assets/audio/footsteps','manifest.json');
for (const surface of words('asphalt concrete dirt glass grate gravel ladder metal sand snow stone vent water water_deep wood')) {
  allow('/assets/audio/footsteps/'+surface,'l1 l2 l3 l4 r1 r2 r3 r4','.wav');
}
allow('/assets/audio/handling','handling.json handling.wav');
allow('/assets/audio/proving','arsenal.json impacts.json impacts.wav weapons.json weapons.wav');
allow('/assets/audio/proving/arsenal',`
  arden_57 arden_r90 arden_saw249 bauer_recon bauer_s9 kestrel_m4 kron_550_dmr kron_552 kron_p28
  m10_micro moretti_auto12 moretti_twin_40 rh_308_auto rh_45_covert rh_sub5 rh_u45 sentinel_556 volk_9x19
`,'.wav');
for (const team of ['OPS','MRC','fr-CA/OPS','fr-CA/MRC']) {
  allow('/assets/radio/'+team,`
    affirmative coverme defused draw enemydown enemyspot fallback followme getinpos getout go grenade
    holdpos hostagedown inposition lockload moveout mrcwin needbackup negative okaygo opswin planted
    regroup report reportingin rescued roger sectorclear sticktog stormfront takepoint takingfire
  `,'.wav');
}

// Equipment picked up later in the match streams on demand. Keep both the
// first-person layers and the other operators' third-person animation sheets.
const vintage='/assets/vintage/';
const operators=[...operatorRoster.OPS,...operatorRoster.MRC].join(' ');
const pistols='arden_57 falcon_50 kron_p28 moretti_twin_40 rh_45_covert volk_9x19';
const shortGuns='arden_r90 bauer_s9 m10_micro moretti_12g moretti_auto12 rh_sub5 rh_u45';
const rifles='apex_338 arden_saw249 bauer_a77 bauer_recon kestrel_m4 kron_550_dmr kron_552 kz_47 rafale_556 rh_308_auto sentinel_556';
const equipment='combat_knife frag_grenade smoke_grenade stun_grenade';
const gear=[pistols,shortGuns,rifles,equipment,'c4'].join(' ');
const companions=words('volk_9x19 rh_45_covert rh_45_covert_suppressed falcon_50 arden_57 combat_knife');
const held=words(gear+' defusal_kit unarmed kestrel_m4_suppressed rh_45_covert_suppressed ballistic_shield')
  .concat(companions.map(id=>'ballistic_shield_'+id));
function atlas(directory,names) {
  allow(vintage+directory,names,'.json');
  allow(vintage+directory,names,'.webp');
}
allow('/assets/vintage','roster.json');
allow(vintage+'ui',`
  apex_338-scope.png rifle-scope.png portraits.png operator-lineup.png c4-overlay.json c4-overlay-glyphs.png c4-overlay-led.png
`);
// The native arm painter initializes cloth for the entire uniform palette.
allow(vintage+'uniforms',operators+' vip','.png');
allow(vintage+'weapons',gear+' defuse-c4','.webp');
allow(vintage+'props',gear+' defusal_kit ballistic_vest vest_helmet nvg kestrel_m4-suppressed rh_45_covert-suppressed','.webp');
atlas('c4-brick','world');
// Whole-body aliases point at the unarmed atlas. Other item pages are
// requested only for the current loadout, action and camera elevation.
allow(vintage+'roster',operators,'.json');
// Rescue rounds rotate the civilian cast. Pin the approved atlas names here
// so editing roster.json cannot expose additional files.
atlas('roster',`
  hostageA hostageB hostageC hostageD hostage scientist athlete
  miss_petals mr_whiskers silver_fox vera_vesper sea_captain field_biologist dr_nakamura farid
  victoria_sterling jessica old_joe nonna_rosa sleep_deprived_technician heidi bubba luna walter
  hank sofia big_hank hockey_player diane ginette fiddler carnavalier maple_producer quebec_guide
  jean_guy lifeguard groom retired_wrestler chef yoga_instructor rockstar runaway_bride foil_hat
  librarian surfer butcher cowboy courier tourist_handbag mime sunburned_tourist magician janitor
  disco_dave professor_hawthorne brother_matteo leila priest monsieur_laurent marina
`);
for (const skin of words(operators)) {
  for (const item of held) {
    const key=skin+'-'+item;
    atlas('roster',[key,key+'.motion',key+'.top',key+'.bottom'].join(' '));
  }
  atlas(skin,rifles);
  atlas('equipment/'+skin,equipment+(operatorRoster.OPS.includes(skin) ? ' defuse-c4' : ' c4'));
}
for (const outfit of ['original','A','B','C','navtac','sonder_9','cold_front','red_cell']) {
  atlas('pistols/'+outfit,pistols);
  atlas('smg-shotguns/'+outfit,shortGuns);
}

export function isFrimasAsset(path) {
  return files.has(path);
}

// Expose paths for packaging without giving callers a mutable allowlist.
export function frimasAssets() {
  return files.values();
}
