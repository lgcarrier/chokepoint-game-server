import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {dist, MULTIPLAYER_MAPS} from '../src/game.mjs';
import {isFrimasAsset} from '../src/frimas-assets.mjs';

test('Multiplayer guest can load the built page and its transitive browser modules',async()=>{
  // Catch new boot dependencies in the sibling build without granting them
  // access automatically. The private browser checks cover runtime requests.
  const base='https://frimas.test';
  const page=await readFile(join(dist,'chokepoint.html'),'utf8');
  const paths=new Set([
    '/local/client.js','/local/client.css','/local/private.css',
    ...MULTIPLAYER_MAPS.map(id=>'/maps/official/'+id+'/scene.js'),'/registry.json',
  ]);
  for (const [,url] of page.matchAll(/(?:src|href)="([^"]+)"/g)) {
    if (!url.startsWith('data:')) paths.add(new URL(url,base).pathname);
  }
  for (const path of paths) {
    assert.ok(isFrimasAsset(path),path);
    if (!path.endsWith('.js') && !path.endsWith('.css')) continue;
    const file=path.startsWith('/local/') ? new URL('../public/'+path.slice(7),import.meta.url) : join(dist,path);
    const source=await readFile(file,'utf8');
    if (path.endsWith('.css')) {
      for (const [,url] of source.matchAll(/@import\s+(?:url\(\s*)?['"]([^'"]+\.css)['"]/g))
        paths.add(new URL(url,base+path).pathname);
      continue;
    }
    for (const [,url] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([./][^'"]+\.js)['"]/g)) {
      // start.js can optionally enter other missions. These branches never
      // run with the required multiplayer parameters.
      if (path==='/engine/start.js' && url.startsWith('../maps/community/')) continue;
      if (path==='/engine/runtime.js' && ['./practice/index.js','./solo.js'].includes(url)) continue;
      paths.add(new URL(url,base+path).pathname);
    }
  }
});

test('Multiplayer guest can stream equipment, movement, loading art and both audio languages',()=>{
  for (const path of [
    '/chokepoint.html','/assets/launcher/loading/c_squadron.webp','/assets/launcher/loading/free_rifles-c4.webp',
    '/assets/launcher/loading/gi_7.webp','/assets/launcher/loading/navtac.webp','/assets/launcher/loading/rain.webp',
    ...['red_cell','jackal_crew','free_rifles','janitor','brother_matteo','quebec_guide','field_biologist','cold_front','cold_front-c4','dr_nakamura','marina','caldera-sails']
      .map(id=>'/assets/launcher/loading/'+id+'.webp'),
    '/assets/launcher/loading/red_cell-c4.webp','/assets/launcher/loading/jackal_crew-c4.webp',
    ...MULTIPLAYER_MAPS.map(id=>'/assets/launcher/vintage-maps/'+id+'.jpg'),
    '/assets/launcher/loading/posters/frontenac-day.webp',
    ...['bayou','canopy','kowloon','marquee','sandstone','tarmac','whiteout']
      .map(id=>'/assets/launcher/backgrounds/'+id+'.webp'),
    ...['basilique','bastion','chasm','cloister','dry-dock','isotope','nightshift','nocturne','rig09','switchback']
      .map(id=>'/assets/launcher/loading/posters/'+id+'.webp'),
    ...['bayou','kowloon','sandstone','magician','professor_hawthorne','sleep_deprived_technician',
      'tourist_handbag','vera_vesper','whiskers'].map(id=>'/assets/launcher/loading/'+id+'.webp'),
    ...['basilique','bastion','canopy','chasm','dry-dock','marquee','nocturne','tarmac','whiteout']
      .map(id=>'/assets/launcher/loading/decks/'+id+'.webp'),
    ...['beton','ruelle','sugar-shack','gorge','spillway','line42','ferry'].map(id=>'/assets/launcher/loading/decks/'+id+'.webp'),
    '/assets/launcher/loading/embers.webp','/assets/launcher/loading/snow.webp','/assets/launcher/loading/bubbles.webp',
    ...['','-day','-heat','-overcast','-storm','-twilight'].map(suffix=>'/assets/launcher/loading/posters/aurora'+suffix+'.webp'),
    ...['','-heat','-rain','-night','-twilight'].map(suffix=>'/assets/launcher/loading/posters/caldera'+suffix+'.webp'),
    '/assets/launcher/loading/medina-lantern.webp','/assets/launcher/loading/sonder_9.webp',
    ...['medina','medina-riad'].flatMap(scene=>['','-heat','-rain','-night','-twilight']
      .map(suffix=>'/assets/launcher/loading/posters/'+scene+suffix+'.webp')),
    '/assets/launcher/loading/monsoon-details.webp',
    ...['','-day','-heat','-night','-rain','-twilight'].map(suffix=>'/assets/launcher/loading/posters/monsoon'+suffix+'.webp'),
    ...['abyss','aurora','caldera','cloister','isotope','medina','monsoon','nightshift','rig09','switchback','yokocho'].map(id=>'/assets/launcher/loading/decks/'+id+'.webp'),
    '/assets/hud/items/killfeed_atlas@2x_hl.png','/assets/vintage/ui/c4-overlay-led.png','/assets/vintage/ui/operator-lineup.png',
    '/assets/vintage/roster/gi_7-rh_45_covert_suppressed.webp','/assets/vintage/roster/mr_whiskers.json',
    '/assets/vintage/roster/navtac-stun_grenade.motion.json','/assets/vintage/equipment/red_cell/c4.webp',
    '/assets/vintage/equipment/c_squadron/defuse-c4.json','/assets/vintage/weapons/arden_r90.webp',
    '/engine/rules/hostage-fear.js','/assets/vintage/roster/hostage.webp','/assets/vintage/roster/hostage.json',
    '/assets/audio/proving/arsenal/rh_45_covert.wav','/assets/audio/footsteps/snow/r3.wav',
    '/assets/radio/OPS/defused.wav','/assets/radio/fr-CA/MRC/planted.wav',
  ]) assert.ok(isFrimasAsset(path),path);
});

test('every selectable operator has a whole-body base, action and both elevation pages for each loadout',async()=>{
  const root='/assets/vintage/';
  const roster=JSON.parse(await readFile(join(dist,root,'roster.json'),'utf8'));
  assert.equal(roster.artRevision,'whole-v2');
  for (const skin of [...roster.OPS,...roster.MRC]) {
    assert.ok(isFrimasAsset(root+'uniforms/'+skin+'.png'),skin);
    assert.equal(roster.aliases[skin],'roster/'+skin+'-unarmed');
    const loadouts=[...roster.heldItems[skin],...roster.shieldCompanions[skin].map(id=>'ballistic_shield_'+id)];
    assert.equal(new Set(loadouts).size,40);
    for (const item of loadouts) {
      const key='roster/'+skin+'-'+item;
      for (const path of [key,key+'.motion',key+'.top',key+'.bottom']) {
        for (const extension of ['.json','.webp']) {
          assert.ok(isFrimasAsset(root+path+extension),path+extension);
        }
      }
    }
  }
});

test('guest asset paths exclude lobby, training, other missions and arbitrary files',()=>{
  for (const path of [
    '/', '/index.html','/launcher.js','/private','/local/lobby.html','/local/lobby.js','/local/lobby.css',
    '/private/coop','/socket','/src/server.mjs','/.env','/.git/config','/engine/new.js',
    '/engine/simulation/frimas.js','/engine/simulation/interactive-worlds.js',
    '/engine/simulation/layered-level.js','/engine/solo.js','/assets/ml/model.bin','/assets/ml/policy.json',
    '/assets/launcher/loading/posters/medina-gallery.webp','/assets/launcher/loading/posters/medina-roofs.webp',
    '/maps/official/frontenac/test.cpmap','/maps/official/proving-grounds/scene.js','/maps/community/scene.js',
    '/maps/official/rig09/secret.js','/maps/official/dry-dock/secret.js','/maps/official/ferry/secret.js',
    '/maps/community/v2/secret.js','/assets/vintage/roster/hostage-secret.webp','/assets/vintage/props/secret.webp',
    '/assets/vintage/locomotion/gi_7.webp','/assets/vintage/locomotion/upper/navtac-stun_grenade.json',
    '/assets/vintage/roster/navtac.webp','/assets/vintage/roster/gi_7-ballistic_shield_unknown.motion.json',
    '/assets/vintage/roster/gi_7-kestrel_m4.debug.webp','/engine/sprites/inspector-operator.js',
    '/assets/audio/footsteps/snow/secret.wav','/assets/radio/OPS/.hidden.wav','/local/../local/client.js',
    'engine/match.js','/engine//match.js','/engine/match.js?x=1','/local/client.js\n',null,undefined,
  ]) assert.equal(isFrimasAsset(path),false,String(path));
});
