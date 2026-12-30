import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import {dist,createFrimasSimulation} from '../src/game.mjs';
import {createJournal,snapshot} from '../src/snapshots.mjs';
import {frimasAssets,isFrimasAsset} from '../src/frimas-assets.mjs';
import {createProjectileView,reconcileDrops} from '../public/view.js';
import {packStates,unpackStates} from '../sites-browser/codec.js';

const serialized=value=>JSON.parse(JSON.stringify(value));
const seat='OPS-0', other='MRC-0';
function fixture(grenade) {
  const journal=createJournal();
  const game=createFrimasSimulation({teamSizes:{OPS:1,MRC:1},humans:[seat,other],onEquipment:journal.onEquipment});
  const player=game.state.players.find(p=>p.id===seat);
  player.money=16000;
  game.step({[seat]:{buy:'kestrel_m4'}});
  if (grenade) game.step({[seat]:{buy:grenade}});
  for (let i=0;i<500 && game.state.phase!=='live';i++) game.step();
  assert.equal(game.state.phase,'live');
  player.ammo.kestrel_m4.silenced=player.ammo.rh_45_covert.silenced=true;
  const read=(id,restricted=false)=>serialized(snapshot(game,'playing',id,1,journal.restore(game,60),restricted));
  const advance=i=>game.step({[seat]:{pitch:-1.5,yaw:0,...(i<30 && {grenade})}});
  return {game,player,read,advance};
}

test('every ground texture in the build is explicitly allowed for guests and Sites',async()=>{
  const dir='/assets/vintage/ground/';
  const manifest=JSON.parse(await readFile(join(dist,dir,'profiles.json'),'utf8'));
  const files=Object.keys(manifest).map(name=>dir+name+'.webp');
  assert.equal(files.length,33);
  assert.deepEqual([...frimasAssets()].filter(path=>path.startsWith(dir)).sort(),[...files,dir+'profiles.json'].sort());
  for (const path of files) assert.equal((await readFile(join(dist,path))).toString('ascii',8,12),'WEBP',path);
  for (const name of ['ground-weapons','ground-placement','grenade-flight']) {
    const path='/engine/sprites/'+name+'.js';
    assert.ok(isFrimasAsset(path));
    await readFile(join(dist,path));
  }
  for (const path of ['unknown.webp','profiles.debug.json','../props/kz_47.webp','kz_47.webp?bypass'])
    assert.equal(isFrimasAsset(dir+path),false);
});

test('a manual drop shows the suppressor to admitted viewers without exposing magazine contents',()=>{
  const {game,player,read}=fixture();
  game.step({[seat]:{drop:'weapon'}});
  const batch=[[1,'local',read(seat,true)],[2,'remote',read(other,true)]];
  const received=unpackStates(serialized(packStates(batch)));
  assert.deepEqual(received,batch);
  const drops=received[0][2].drops;
  assert.equal(drops.length,1);
  assert.equal(drops[0].item,'kestrel_m4');
  assert.equal(drops[0].owner,seat);
  assert.deepEqual(drops[0].ammo,{silenced:true});
  assert.deepEqual(read(other,true).drops,[]);
  assert.deepEqual(read(other).drops,drops);
  assert.deepEqual(read(null).drops,drops);
  for (let i=0;i<80;i++) game.step({[seat]:{interact:true}});
  assert.deepEqual(read(null).drops,[]);
  assert.equal(player.ammo.kestrel_m4.ammo,30);
  assert.equal(player.ammo.kestrel_m4.silenced,true);
});

test('duplicate drops at one position keep distinct, stable roots across snapshots',()=>{
  const a={item:'kestrel_m4',position:{x:2,y:1,z:4}};
  const b=serialized(a), suppressed={...a,ammo:{silenced:true}};
  const first=reconcileDrops([],[a,b,suppressed]);
  const next=reconcileDrops(first,serialized([suppressed,a,b]));
  assert.equal(next[0],suppressed);
  assert.equal(next[1],a);
  assert.equal(next[2],b);
  assert.equal(new Set(next).size,3);
  assert.deepEqual(first,[a,b,suppressed]);
  const masked={...a,owner:null};
  assert.equal(reconcileDrops([{...a,owner:seat}],[masked])[0],masked,'discard a redacted owner');
});

test('thrown grenades survive reconnect, relay encoding and bounces without leaking a hidden launch',()=>{
  for (const type of ['frag_grenade','smoke_grenade','stun_grenade']) {
    const {game,player,read,advance}=fixture(type);
    if (type==='frag_grenade') player.health=1;
    for (let i=0;i<63;i++) advance(i);
    const packet=read(seat,true), [p]=packet.projectiles;
    assert.equal(p.type,type);
    assert.deepEqual(Object.keys(p).sort(),['bounces','id','position','type','velocity']);
    assert.deepEqual(packet.equipment,[],'reconnect has no launch cue');
    assert.deepEqual(read(null).projectiles,[p]);
    assert.deepEqual(read(other,true).projectiles,[]);
    game.canSeePoint=(_,point)=>point.x===p.position.x && point.y===p.position.y;
    const reveal=read(other,true);
    assert.deepEqual(reveal.projectiles,[p]);
    assert.ok(reveal.players.find(row=>row.id===seat).hidden);
    const batch=[[1,'remote',reveal]];
    assert.deepEqual(unpackStates(serialized(packStates(batch))),batch);
    const saved=game.projectileSnapshot()[0];
    let bounced=false;
    for (let i=63;i<300;i++) {
      advance(i);
      const [current]=game.projectileSnapshot();
      if (!current) break;
      if (current.bounces>0) bounced=true;
    }
    assert.equal(bounced,true);
    assert.deepEqual(serialized(saved),p,'previous pose must not change with the host');
    const ended=read(null);
    assert.deepEqual(ended.projectiles,[]);
    if (type==='frag_grenade') {
      assert.equal(player.alive,false);
      assert.deepEqual(ended.drops.map(d=>[d.item,d.owner,d.ammo]),[
        ['kestrel_m4',null,{silenced:true}],['rh_45_covert',null,{silenced:true}]]);
    }
    if (type==='smoke_grenade') assert.ok(ended.equipment.some(e=>e.name==='detonate' && e.id===p.id));
  }
});

test('the guest renders an incoming grenade without a throw cue and keeps settled smoke until expiry',async()=>{
  const THREE=await import(pathToFileURL(join(dist,'vendor/three/three.module.min.js')));
  const scene=new THREE.Scene();
  const draws=[],disposed=[];
  const groundWeapons={createProjectile(type) {
    const root=new THREE.Group();
    return {root,ready:Promise.resolve(),updateFlight(p,dt) {
      root.position.copy(p.position);
      draws.push([type,p.bounces,dt]);
    },dispose(){disposed.push(type);}};
  }};
  const view=createProjectileView({THREE,scene,vintageAssets:{groundWeapons}},(p,dt)=>{
    assert.equal(p.id,undefined);
    p.position.addScaledVector(p.velocity,dt);
  });
  const pose={id:4,type:'smoke_grenade',position:{x:1,y:2,z:0},velocity:{x:6,y:0,z:0},bounces:0};
  view.sync([pose],1);
  const [root]=scene.children;
  view.advance(1+2/60);
  assert.equal(draws.length,3);
  assert.ok(Math.abs(root.position.x-1.2)<1e-8);
  assert.equal(pose.position.x,1);
  view.sync([{...pose,bounces:2}],1.05);
  assert.equal(draws.at(-1)[1],2);
  assert.equal(scene.children[0],root);
  view.settle(4,{x:2,y:0,z:0},1.1);
  view.sync([],1.2);
  view.advance(1.25);
  assert.deepEqual(root.position.toArray(),[2,0,0]);
  assert.equal(scene.children.length,1);
  view.remove(4);
  assert.equal(scene.children.length,0);
  view.sync([pose],2);
  view.sync([],2.1);
  assert.equal(scene.children.length,0,'a hidden projectile must leave the scene');
  view.settle(4,pose.position,3);
  view.reset();
  assert.equal(scene.children.length,0);
  assert.deepEqual(disposed,['smoke_grenade','smoke_grenade','smoke_grenade']);
  view.legacyCue({...pose,name:'throw',ownerId:seat,type:'stun_grenade'},4);
  view.legacyCue({name:'bounce',id:4,position:{x:4,y:0,z:0}},4.01);
  view.advance(4.02);
  assert.ok(scene.children[0].position.x>4);
  view.legacyCue({name:'detonate',ownerId:seat,type:'stun_grenade'},4.1);
  assert.equal(scene.children.length,0);
});
