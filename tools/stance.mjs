import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';

// Each client watches the other co-op player through the regular game camera.
const output=new URL('../output/',import.meta.url);
await mkdir(output,{recursive:true});
const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
  {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'});
let server,stage='open',errors=0;
const pages=await Promise.all(['en-US','fr-CA'].map(locale=>
  browser.newPage({viewport:{width:1120,height:630},locale})));
const [host,guest]=pages;
const options={waitUntil:'domcontentloaded',timeout:75000};
async function open() {
  for (const page of pages) {
    page.on('pageerror',()=>errors++);
    page.on('console',m=>{if(m.type()==='error') errors++;});
    page.setDefaultTimeout(5000);
  }
  await host.goto(server.url+'/private/coop',options);
  const field=host.locator('#invite-link');
  await field.waitFor({timeout:75000});
  const link=await field.inputValue();
  assert.ok(link.startsWith(server.url+'/invite/coop/'));
  await guest.goto(link,options);
  await Promise.all(pages.map(page=>page.waitForFunction(()=>window.__localMatch?.connection==='playing' &&
    window.__localMatch.state.phase==='live' && window.__G.spectator.target?.id===window.__localMatch.seat,
    null,{timeout:75000})));
}

async function face(page,target) {
  // Use the regular look controls, without overriding any player positions or poses.
  const {yaw,pitch}=await page.evaluate(id=>{
    const {state,seat}=window.__localMatch;
    const me=state.players.find(p=>p.id===seat), other=state.players.find(p=>p.id===id);
    const dx=other.position.x-me.position.x, dz=other.position.z-me.position.z;
    const delta=Math.atan2(dx,dz)-me.yaw;
    return {yaw:Math.atan2(Math.sin(delta),Math.cos(delta)),pitch:-.095-me.pitch};
  },target);
  await page.mouse.click(560,315);
  await page.waitForFunction(()=>document.pointerLockElement);
  await page.evaluate(({yaw,pitch})=>{
    const count=Math.ceil(Math.max(Math.abs(yaw),Math.abs(pitch))/.55);
    for(let i=0;i<count;i++) window.dispatchEvent(new MouseEvent('mousemove',{
      movementX:Math.round(-yaw/.0021/count),movementY:Math.round(-pitch/.0021/count),
    }));
  },{yaw,pitch});
}

function observe(id) {
  const g=window.__G;
  const pose=g.matchRounds.diagnostics().actors.poses[id];
  const mesh=g.scene.getObjectByName('Vintage operator · '+id);
  // Each operator's contact shadow is the plane immediately before its mesh.
  const shadow=mesh.parent.children[mesh.parent.children.indexOf(mesh)-1];
  const samples=window.stanceSamples=[];
  function record() {
    const {state}=window.__localMatch;
    const actor=state.players.find(p=>p.id===id);
    const pos=mesh.geometry.attributes.position;
    const height=(pos.getY(0)-pos.getY(2))*mesh.scale.y;
    const bottom=mesh.position.y+pos.getY(2)*mesh.scale.y;
    samples.push({tick:state.tick,ground:actor.onGround,crouch:actor.crouching,
      stance:pose.stance,visible:mesh.visible,height,bottom,y:actor.position.y,shadow:shadow.position.y});
    requestAnimationFrame(record);
  }
  requestAnimationFrame(record);
}

async function setup() {
  await open();
  stage='face teammate';
  await Promise.all([face(host,'OPS-1'),face(guest,'OPS-0')]);
  await host.waitForFunction(()=>{
    const [a,b]=window.__localMatch.state.players.filter(p=>p.human);
    return Math.abs(Math.cos(a.yaw-b.yaw)+1)<.01;
  });
  await host.keyboard.down('s');
  await host.waitForFunction(()=>{
    const [a,b]=window.__localMatch.state.players.filter(p=>p.human);
    return Math.hypot(a.position.x-b.position.x,a.position.z-b.position.z)>4.4;
  });
  await host.keyboard.up('s');
  await Promise.all([host.evaluate(observe,'OPS-1'),guest.evaluate(observe,'OPS-0')]);
  await host.waitForTimeout(500);
}

async function check(player,watcher,id,key) {
  const latest=()=>watcher.evaluate(()=>window.stanceSamples.at(-1));
  const photo=label=>watcher.screenshot({path:output.pathname+'stance-'+id+'-'+label+'.png'});
  const start=await latest();
  const floor=start.y;
  async function pose(ground,crouch) {
    stage=id+' '+(ground?'ground':'air')+' '+(crouch?'crouched':'standing');
    await watcher.waitForFunction(([ground,crouch])=>{
      const frame=window.stanceSamples.at(-1);
      return frame.ground===ground && frame.crouch===crouch &&
        frame.stance===(crouch?'kneeling':'standing') && frame.visible &&
        (crouch ? frame.height<1.5 : frame.height>1.65);
    },[ground,crouch],{timeout:2400});
    return latest();
  }
  await pose(true,false);
  await player.keyboard.down(key);
  const low=await pose(true,true);
  await photo('crouch');
  await player.keyboard.up(key);
  const up=await pose(true,false);
  await photo('stand');
  assert.ok(Math.abs(up.bottom-floor)<.05);
  console.log(id,key,'crouch and release',low.height.toFixed(2),'to',up.height.toFixed(2),'m');
  for (const release of [false,true]) {
    const before=await latest();
    await player.keyboard.press('Space');
    await pose(false,false);
    await player.keyboard.down(key);
    await pose(false,true);
    if (release) {
      await player.waitForTimeout(90);
      await player.keyboard.up(key);
      await pose(false,false);
    }
    await photo(release?'air-standing':'air-crouched');
    await pose(true,!release);
    await watcher.waitForTimeout(225);
    const landed=await latest();
    stage=id+' '+(release?'standing':'crouched')+' landing';
    const samples=await watcher.evaluate(tick=>window.stanceSamples.filter(s=>s.tick>tick),before.tick);
    const air=samples.filter(s=>!s.ground);
    const last=air.at(-1);
    const contact=samples.find(s=>s.tick>last.tick && s.ground);
    assert.ok(contact && contact.crouch===!release && contact.stance===(release?'standing':'kneeling'));
    assert.ok(air.some(s=>s.crouch && s.bottom>floor+.65 && s.height<1.5));
    assert.ok(air.every(s=>s.visible && (s.crouch ? s.height<1.5 : s.height>1.65)));
    assert.ok(samples.every(s=>Math.abs(s.shadow-floor)<.05));
    assert.ok(Math.abs(landed.bottom-floor)<.05 && landed.crouch===!release);
    assert.ok(release ? landed.height>1.65 : landed.height<1.5);
    console.log(id,'jump, tuck,',release?'stand in air,':'hold,','land',contact.stance,
      'peak',Math.max(...air.map(s=>s.bottom-floor)).toFixed(2),'m');
    await photo(release?'land-standing':'land-crouched');
    if (!release) {
      await player.keyboard.up(key);
      await pose(true,false);
    }
    await player.waitForTimeout(300);
  }
}
try {
  server=await startServer({port:0});
  await setup();
  await check(guest,host,'OPS-1','ControlRight');
  await check(host,guest,'OPS-0','ControlLeft');
  assert.equal(errors,0);
} catch(error) {
  // Never include a private URL in test output.
  const line=error.stack?.match(/:\d+:\d+\)?$/gm)?.join(', ') || 'browser';
  throw Error('Stance check failed during '+stage+' ('+error.name+', '+line+')');
} finally {
  await browser.close();
  await server?.close();
}
