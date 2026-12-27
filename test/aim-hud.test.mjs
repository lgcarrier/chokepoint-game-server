import assert from 'node:assert/strict';
import test from 'node:test';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createFrimasSimulation,dist} from '../src/game.mjs';
import {snapshot} from '../src/snapshots.mjs';
import {createSnapshotRoster,createRemoteMotion,createWeaponView} from '../public/view.js';
import {packStates,unpackStates} from '../sites-browser/codec.js';

const rules=await import(pathToFileURL(join(dist,'engine/combat/firearms.js')));
const close=(n,target)=>assert.ok(Math.abs(n-target)<1e-9,`${n} vs ${target}`);

test('A KZ spray and its recovery reach only the owner and permitted observers',()=>{
  const shooter='MRC-0',ally='MRC-1',enemy='OPS-0';
  const game=createFrimasSimulation({seed:18,humans:[shooter,ally,enemy],teamSizes:{OPS:1,MRC:2}});
  const actor=id=>game.state.players.find(p=>p.id===id);
  const packet=(seat,fairPlay=false)=>snapshot(game,'playing',seat,1,{events:[],equipment:[]},fairPlay);
  const row=packet=>packet.players.find(p=>p.id===shooter);
  const step=input=>game.step({[shooter]:input});
  actor(shooter).money=6000;
  step({buy:'kz_47',weapon:'kz_47'});
  while (game.state.phase==='freeze') step({});
  close(row(packet(shooter)).crosshairSpread,.0055);
  for (let tick=0;tick<75;tick++) step({fire:true});
  const original=structuredClone(actor(shooter).accuracy);
  const own=packet(shooter,true);
  close(row(own).crosshairSpread,.034375);
  assert.equal(rules.crosshairGap(row(own).crosshairSpread,74,1080),28.5);
  assert.ok(!('accuracy' in row(own)));
  for (const seat of [ally,enemy]) for (const restricted of [false,true]) {
    const other=row(packet(seat,restricted));
    assert.ok(!('crosshairSpread' in other || 'accuracy' in other || 'observation' in other));
  }
  actor(ally).alive=false;
  actor(enemy).alive=false;
  assert.ok(!row(packet(enemy)).observation);
  for (const observed of [packet(ally,true),packet(null)]) {
    const wire=JSON.parse(JSON.stringify(packStates([[1,'viewer',observed]])));
    const entry=row(unpackStates(wire)[0][2]);
    close(entry.observation.crosshairSpread,.034375);
    assert.ok(!('crosshairSpread' in entry || 'accuracy' in entry.observation));
  }
  assert.deepEqual(actor(shooter).accuracy,original);
  actor(ally).alive=actor(enemy).alive=true;
  for (let tick=0;tick<55;tick++) step({});
  close(row(packet(shooter)).crosshairSpread,.0055);
  step({weapon:'combat_knife'});
  assert.ok(!('crosshairSpread' in row(packet(shooter))));
});

test('Observers see a bot priming a grenade without receiving its target or timer',()=>{
  const ally='OPS-0', bot='OPS-1', enemy='MRC-0';
  const game=createFrimasSimulation({seed:18,humans:[ally,enemy],teamSizes:{OPS:2,MRC:1}});
  const actor=id=>game.state.players.find(p=>p.id===id);
  const read=(seat,fairPlay=false)=>{
    const packet=snapshot(game,'playing',seat,1,{events:[],equipment:[]},fairPlay);
    const wire=JSON.parse(JSON.stringify(packStates([[1,'viewer',packet]])));
    return unpackStates(wire)[0][2].players.find(p=>p.id===bot);
  };
  actor(bot).primedGrenade={type:'smoke_grenade',position:{x:9,y:3,z:7},remaining:.56};
  assert.equal(read(ally).observation,undefined);
  actor(ally).alive=actor(enemy).alive=false;
  assert.equal(read(enemy).observation,undefined);
  for (const p of [read(ally,true),read(null)]) {
    assert.equal(p.observation.heldGrenade,'smoke_grenade');
    assert.ok(!('heldGrenade' in p || 'primedGrenade' in p || 'primedGrenade' in p.observation));
    assert.equal(p.weapon,actor(bot).weapon);
  }
  actor(bot).primedGrenade=null;
  assert.ok(!('heldGrenade' in read(null).observation));
});

test('A reused observer pose drops stale previews as equipment or permissions change',()=>{
  const actor={id:'OPS-1'};
  const state={players:[actor]};
  const {sync}=createSnapshotRoster(state,createRemoteMotion(.5));
  let tick=0;
  const update=fields=>sync({tick:++tick,players:[{id:actor.id,team:'OPS',weapon:'kz_47',alive:true,
    position:{x:0,y:0,z:0},...fields}]},null,tick*16,true);
  update({observation:{crosshairSpread:.031,heldGrenade:'smoke_grenade'}});
  assert.deepEqual(actor.primedGrenade,{type:'smoke_grenade'});
  close(actor.crosshairSpread,.031);
  update({weapon:'combat_knife'});
  assert.equal(actor.primedGrenade,null);
  assert.equal(actor.crosshairSpread,undefined);
  update({crosshairSpread:0});
  assert.equal(actor.crosshairSpread,0);
  update({movement:{heldGrenade:'stun_grenade'}});
  assert.deepEqual(actor.primedGrenade,{type:'stun_grenade'});
  update({hidden:true});
  assert.equal(actor.primedGrenade,null);
  assert.equal(actor.crosshairSpread,undefined);
});

function fixture(t) {
  const scope={dataset:{},toggleAttribute(){},append(child){this.child=child;}},canvas={style:{}};
  const label={writes:0,set textContent(s){this.value=s; this.writes++;},get textContent(){return this.value;}};
  const original=globalThis.document;
  globalThis.document={body:{append(){}},createElement:tag=>tag==='span' ? label : scope,querySelector:()=>canvas};
  t.after(()=>{if (original) globalThis.document=original; else delete globalThis.document;});
  const camera={fov:74,updateProjectionMatrix(){}};
  let draw;
  const game={camera,game:{menus:{settings:{fov:74}}},render:{post:{},addPrePass(fn){ draw=fn; }}};
  const view=createWeaponView(game,rules);
  const state={phase:'live',elapsed:3,objective:{}};
  const actor={id:'MRC-1',alive:true,aiming:false,ammo:{apex_338:{},bauer_a77:{},kron_552:{}}};
  const input=(right,mode)=>{
    const command={};
    view.intent(command,actor,state,right,mode);
    return command;
  };
  function render(held,dt=.2) {
    view.update(actor,state,dt,state.elapsed,held);
    draw();
  }
  return {view,camera,canvas,scope,actor,state,input,render,draw,settings:game.game.menus.settings};
}

test('T cannot stab with the knife, while right-click still stabs and rifle optics require ADS',t=>{
  const {actor,input,render}=fixture(t);
  actor.weapon='combat_knife';
  assert.deepEqual(input(false,true),{secondary:false,ads:false});
  assert.deepEqual(input(true,false),{secondary:true,ads:false});
  actor.weapon='bauer_a77';
  assert.deepEqual(input(true,true),{secondary:false,ads:true});
  render(true);
  assert.deepEqual(input(true,true),{secondary:true,ads:true});
  assert.deepEqual(input(false,true),{secondary:false,ads:false});
  actor.weapon='apex_338';
  assert.deepEqual(input(false,true),{secondary:true,ads:false});
  assert.deepEqual(input(true,false),{secondary:true,ads:false});
});

test('Rifle optics slow the look speed from ADS and use the same camera and HUD state',t=>{
  const {actor,view,render,scope,camera,canvas}=fixture(t);
  for (const weapon of ['bauer_a77','kron_552']) {
    Object.assign(actor,{weapon,scopeLevel:0});
    render(false);
    assert.ok(view.showCrosshair);
    close(view.sensitivity,1);
    render(true,.1);
    assert.ok(view.showCrosshair);
    render(true,.01);
    assert.ok(!view.showCrosshair);
    render(true);
    close(view.sensitivity,.6);
    actor.scopeLevel=1;
    render(true);
    close(view.sensitivity,.6*Math.tan(55*Math.PI/360)*.75/Math.tan(52*Math.PI/360));
    assert.ok(!scope.hidden && !view.showCrosshair);
    assert.equal(scope.dataset.kind,'rifle');
    assert.equal(scope.child.textContent,'1.93×');
    assert.equal(canvas.style.display,'');
    close(camera.fov,360/Math.PI*Math.atan(.75*Math.tan(55*Math.PI/360)));
  }
});

test('A sniper view clears zoom on reload, draw, equipment and camera changes',t=>{
  const {actor,state,view,scope,camera,canvas,render,draw,settings}=fixture(t);
  Object.assign(actor,{weapon:'apex_338',scoped:true,scopeLevel:2});
  render(false);
  assert.ok(!scope.hidden && !view.showCrosshair);
  assert.equal(canvas.style.display,'none');
  assert.equal(scope.child.textContent,'11.48×');
  draw();
  assert.equal(scope.child.writes,1);
  close(view.sensitivity,10/90*1.2);
  for (const [key,value] of [['reload',{}],['drawUntil',4],['networkEquipment',{item:'frag_grenade'}],
      ['primedGrenade',{type:'smoke_grenade'}]]) {
    actor[key]=value;
    render(false);
    assert.ok(scope.hidden && view.showCrosshair);
    assert.equal(canvas.style.display,'');
    close(camera.fov,74);
    close(view.sensitivity,1);
    delete actor[key];
    render(false);
    assert.ok(!scope.hidden);
  }
  // Tactical bots have the scoped flag but no human zoom selector.
  delete actor.scopeLevel;
  render(false);
  close(view.sensitivity,40/90*1.2);
  assert.equal(scope.child.textContent,'2.76×');
  settings.fov=91;
  draw();
  assert.equal(scope.child.textContent,'3.73×');
  view.update(null,state,.01,state.elapsed);
  draw();
  assert.ok(scope.hidden);
  assert.equal(canvas.style.display,'');
  close(camera.fov,91);
  close(view.sensitivity,1);
});
