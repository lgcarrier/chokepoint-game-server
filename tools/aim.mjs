import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';

const output=new URL('../output/',import.meta.url);
await mkdir(output,{recursive:true});
const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
  {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'});
let server, errors=0;

function measure() {
  const {seat,state,ack}=window.__localMatch;
  const me=state.players.find(p=>p.id===seat), magazine=me.ammo[me.weapon];
  const gun=document.querySelector('.spectator-weapon');
  const {width,height}=gun;
  // Measure the horizontal centroid of painted pixels, independent of HUD flags.
  if (!gun.checkVisibility({opacityProperty:true,visibilityProperty:true})) throw Error('Hidden weapon');
  const pixels=gun.getContext('2d').getImageData(0,0,width,height).data;
  let sumX=0,count=0;
  for (let i=3;i<pixels.length;i+=4) if (pixels[i]>128) {
    sumX+=(i>>2)%width;
    count++;
  }
  return {seat,weapon:me.weapon,alive:me.alive,tick:state.tick,ack,aiming:me.aiming,switching:!!me.silencerUntil,
    suppressed:!!magazine?.silenced,ammo:magazine?.ammo,fov:window.__G.camera.fov,
    clip:gun.dataset.frame,center:sumX/count/width,coverage:count/(width*height),
    locked:!!document.pointerLockElement,aimed:gun.hasAttribute('data-aimed'),
    cross:document.querySelector('#cp-local .h-cross .c-dot').checkVisibility({opacityProperty:true,visibilityProperty:true})};
}

// Observe the actual server snapshots, including every suppressor transition.
function track(page,seat) {
  const changes=[],shots=[];
  page.on('websocket',socket=>socket.on('framereceived',({payload})=>{
    const packet=JSON.parse(payload);
    if (packet.type!=='state' || packet.phase!=='live') return;
    const me=packet.players.find(p=>p.id===seat);
    const value=!!me.ammo[me.weapon]?.silenced;
    if (changes.at(-1)!==value) changes.push(value);
    for (const e of packet.events) if (e.type==='shot' && e.player===seat) shots.push(e.silenced);
  }));
  return {changes,shots};
}

// Screenshots can stall a busy renderer past the server's input expiry.
// Allow a bounded wait for the next acknowledged input to restore the hold.
async function settled(page,aiming,fov) {
  const deadline=performance.now()+900;
  do {
    const pose=await page.evaluate(measure);
    if (pose.aiming===aiming && pose.aimed===aiming && Math.abs(pose.fov-fov)<.8) return pose;
    await page.waitForTimeout(50);
  } while (performance.now()<deadline);
  throw Error('Weapon pose did not settle');
}

function aimed(hip,pose) {
  assert.equal(pose.clip.split('/')[0],hip.suppressed?'aimSuppressed':'aim');
  assert.ok(!pose.switching && !pose.cross && pose.alive && pose.ack>hip.ack);
  assert.ok(pose.coverage>.01 && Math.abs(pose.center-.5)<.1 && pose.center<hip.center-.12);
  assert.equal(pose.suppressed,hip.suppressed);
}

async function exercise(page,index,log) {
  const shot=label=>page.screenshot({path:output.pathname+'aim-'+index+'-'+label+'.png'});
  const frames=await page.evaluateHandle(()=>{
    const gun=document.querySelector('.spectator-weapon');
    const clips=[],sleeves={attach:[],detach:[]};
    new MutationObserver(()=>{
      const frame=gun.dataset.frame;
      if (clips.at(-1)===frame) return;
      clips.push(frame);
      // Both .45 strips show the off hand in frames 2–6. Test the canvas
      // itself, excluding the opening and closing frames with no sleeve.
      const [action,index]=frame.split('/');
      if (!sleeves[action] || index<2 || index>6) return;
      const edge=gun.getContext('2d').getImageData(0,0,1,gun.height).data;
      let run=0,longest=0;
      for (let i=3;i<edge.length;i+=4) {
        run=edge[i]>128 ? run+1 : 0;
        longest=Math.max(run,longest);
      }
      sleeves[action].push(longest/gun.height);
    }).observe(gun,{attributes:true,attributeFilter:['data-frame']});
    return {clips,sleeves};
  });
  await page.mouse.click(640,360);
  await page.waitForFunction(locked=>locked ? document.pointerLockElement :
    document.querySelector('#cp-local.free-aim'),index===0);
  for (const suppressed of [false,true]) {
    const hip=await page.evaluate(measure);
    assert.equal(hip.seat,'OPS-'+index);
    assert.equal(hip.weapon,'rh_45_covert');
    assert.equal(hip.locked,index===0);
    assert.ok(hip.alive && hip.cross && !hip.aimed && hip.fov>65 && hip.center>.65);
    assert.equal(hip.suppressed,suppressed);
    if (!suppressed) await shot('hip');

    await page.mouse.down({button:'right'});
    const start=await page.evaluate(()=>window.__localMatch.tick);
    await page.waitForTimeout(800);
    const pose=await settled(page,true,52);
    aimed(hip,pose);
    await shot(suppressed?'aim-suppressed':'aim');
    await page.mouse.down({button:'left'});
    await page.mouse.up({button:'left'});
    // A right-click previously started an invisible three-second mode change.
    await page.waitForFunction(tick=>window.__localMatch.tick>tick+190,start);
    const held=await settled(page,true,52);
    aimed(hip,held);
    assert.equal(held.ammo,hip.ammo-1);
    const fire=suppressed?'aimFireSuppressed':'aimFire';
    assert.ok(await frames.evaluate(({clips},fire)=>clips.some(frame=>frame.startsWith(fire+'/')),fire));
    await page.mouse.up({button:'right'});
    await page.waitForTimeout(800);
    const released=await settled(page,false,hip.fov);
    assert.ok(released.cross && Math.abs(released.center-hip.center)<.03);
    assert.equal(released.suppressed,suppressed);

    const action=suppressed?'detach':'attach';
    await page.keyboard.down('t');
    await page.waitForFunction(action=>document.querySelector('.spectator-weapon').dataset.frame.startsWith(action+'/'),action);
    await page.waitForTimeout(900);
    const switching=await page.evaluate(measure);
    assert.ok(switching.switching && !switching.aimed && switching.coverage>.01);
    assert.equal(switching.suppressed,suppressed);
    await shot(action);
    await page.waitForFunction(tick=>window.__localMatch.tick>tick+210,released.tick);
    await page.keyboard.up('t');
    const after=await page.evaluate(measure);
    assert.equal(after.suppressed,!suppressed);
    assert.equal(after.clip.split('/')[0],suppressed?'idle':'idleSuppressed');
    const {motion,edge}=await frames.evaluate(({clips,sleeves},action)=>({
      motion:clips.filter(c=>c.startsWith(action+'/')),edge:sleeves[action],
    }),action);
    assert.ok(edge.length>=3 && Math.min(...edge)>.15);
    const indices=motion.map(frame=>Number(frame.split('/')[1]));
    assert.ok(indices.length>=3 && indices.every((frame,i)=>!i || frame>indices[i-1]));
    console.log(hip.seat,hip.locked?'pointer lock':'fallback',pose.clip,'FOV',pose.fov.toFixed(1),
      'weapon center',pose.center.toFixed(3),action,motion.length,'frames, min sleeve edge',Math.round(Math.min(...edge)*100)+'%');
  }
  assert.deepEqual(log.changes,[false,true,false]);
  assert.deepEqual(log.shots,[false,true]);
}

try {
  server=await startServer({port:0});
  const host=await browser.newPage({viewport:{width:1280,height:720},locale:'en-US'});
  const guest=await browser.newPage({viewport:{width:1280,height:720},locale:'fr-CA'});
  await guest.addInitScript(()=>{Element.prototype.requestPointerLock=undefined;});
  const pages=[host,guest];
  const logs=pages.map((page,i)=>track(page,'OPS-'+i));
  for (const page of pages) {
    page.on('pageerror',()=>errors++);
    page.on('console',m=>{if(m.type()==='error') errors++;});
    page.setDefaultTimeout(5000);
  }
  const options={waitUntil:'domcontentloaded',timeout:75000};
  await host.goto(server.url+'/private/coop',options);
  const field=host.locator('#invite-link');
  await field.waitFor({timeout:75000});
  const link=await field.inputValue();
  assert.ok(link.startsWith(server.url+'/invite/coop/'));
  await guest.goto(link,options);
  await Promise.all(pages.map(page=>page.waitForFunction(()=>window.__localMatch?.connection==='playing' &&
    window.__localMatch.state.phase==='live' && window.__G.spectator.target?.id===window.__localMatch.seat &&
    document.querySelector('.spectator-weapon:not([hidden])')?.dataset.weapon==='rh_45_covert',
    null,{timeout:75000})));
  await Promise.all(pages.map((page,i)=>exercise(page,i,logs[i])));
  assert.equal(errors,0);
} catch (error) {
  // Navigation exceptions can contain the single-use invitation.
  const line=error.stack?.match(/aim\.mjs:\d+:\d+/g)?.join(', ') || 'browser';
  throw Error('Private aim test failed ('+error.name+', '+line+')');
} finally {
  await browser.close();
  await server?.close();
}
