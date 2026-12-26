// Two independent browser contexts, real key events, ordinary WebSockets.
// No game-state writes, test teleportation, canned outcomes or local ticks.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';

const output=new URL('../output/',import.meta.url);
await mkdir(output,{recursive:true});
const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
  {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'});
const server=await startServer({port:0});
const errors=[];
async function open(mode,index) {
  const page=await browser.newPage({viewport:{width:1280,height:720}});
  page.setDefaultTimeout(75000);
  const states=new Map(), equipment=[];
  page.on('pageerror',e=>{console.error(e);errors.push(e.message);});
  page.on('console',msg=>{if (msg.type()==='error') {console.error(msg.text());errors.push(msg.text());}});
  page.on('websocket',ws=>ws.on('framereceived',({payload})=>{
    const state=JSON.parse(payload);
    if (state.type==='state') {
      states.set(state.tick,state);
      equipment.push(...state.equipment);
      if (states.size>100) states.delete(states.keys().next().value);
    }
  }));
  // Disconnect the upstream leg, without altering any commands or exposing
  // client credentials. The page itself must perform the new handshake.
  let disconnect;
  if (mode==='versus' && index===2 && process.argv.includes('--reconnect')) {
    await page.routeWebSocket('**/socket',route=>{
      const upstream=route.connectToServer();
      let closing=false;
      // Stop forwarding at the instant the simulated connection breaks.
      // Otherwise the proxy tries to forward into a closing upstream socket
      // before the browser receives its close frame.
      route.onMessage(message=>{ if (!closing) upstream.send(message); });
      disconnect=()=>{
        closing=true;
        return upstream.close({code:1000,reason:'Connection interruption test'});
      };
    });
  }
  await page.goto(server.url+'/'+mode,{waitUntil:'domcontentloaded'});
  async function screenshot(name) {
    await page.screenshot({path:output.pathname+mode+'-'+index+'-'+name+'.png',timeout:12000});
  }
  async function wait(predicate,timeout=15000) {
    try {
      await page.waitForFunction(predicate,undefined,{timeout});
    } catch (error) {
      console.error(await page.evaluate(()=>({ready:window.__ready,connection:window.__localMatch?.connection,
        tick:window.__localMatch?.tick,fatal:window.__fatal,status:document.body.innerText.slice(0,500)})));
      await screenshot('failure');
      throw error;
    }
  }
  await wait(()=>!!window.__localMatch?.seat,75000);
  const seat=await page.evaluate(()=>window.__localMatch.seat);
  const read=()=>page.evaluate(()=>{
    const {state,seat}=window.__localMatch;
    const me=state.players.find(p=>p.id===seat);
    const g=window.__G;
    return {tick:state.tick,seat,ack:state.ack,phase:state.phase,connected:window.__localMatch.connection,
      position:me.position,ammo:me.ammo[me.weapon]?.ammo,money:me.money,yaw:me.yaw,
      camera:g.spectator.target?.id,mode:g.spectator.mode,localTicks:window.__spectator.state().tick,
      gunVisible:!document.querySelector('canvas.spectator-weapon').hidden,
      cameraYaw:window.__spectator.state().pose.yaw-Math.PI,
      bots:state.players.filter(p=>!p.human).length,
      visible:!document.hidden,errors:Object.keys(g.matchQA.errors)};
  });
  console.log(mode,seat,'connected');
  return {page,states,equipment,seat,wait,screenshot,read,disconnect};
}

async function play(mode) {
  const a=await open(mode,1);
  assert.equal(a.seat,'OPS-0');
  await a.wait(()=>window.__localMatch.connection==='waiting');
  await a.screenshot('waiting');
  const b=await open(mode,2);
  assert.equal(b.seat,mode==='coop'?'OPS-1':'MRC-1');
  const pair=[a,b];
  const both=fn=>Promise.all(pair.map(fn));
  await both(client=>client.wait(()=>window.__localMatch.connection==='playing'));
  await a.page.keyboard.press('0');
  await b.page.keyboard.press('9');
  await both(client=>client.wait(()=>{
    const {state,seat}=window.__localMatch;
    return state.players.find(p=>p.id===seat).money<800;
  }));
  await both(client=>client.wait(()=>window.__localMatch.state.phase==='live'));
  const before=await both(c=>c.read());
  console.log('Live',before);
  await both(async (client,i)=>{
    const key=i?'d':'w';
    await client.page.keyboard.down(key);
    await client.page.keyboard.down('Enter');
    await client.page.keyboard.down(i?'ArrowLeft':'ArrowRight');
    await client.page.waitForTimeout(300);
    await client.page.keyboard.up('Enter');
    await client.page.keyboard.up(i?'ArrowLeft':'ArrowRight');
    await client.page.keyboard.up(key);
  });
  await both(c=>c.screenshot('live'));
  await both(async (client,i)=>{
    const after=await client.read(), prev=before[i];
    console.log('Played',after);
    assert.equal(after.connected,'playing');
    assert.equal(after.camera,client.seat);
    assert.equal(after.mode,'fpv');
    assert.equal(after.gunVisible,true);
    assert.equal(after.localTicks,0);
    assert.ok(Math.cos(after.yaw-after.cameraYaw)>.99,'Camera must follow the controlled aim');
    assert.equal(after.bots,8);
    assert.ok(after.ack>prev.ack && after.tick>prev.tick);
    assert.notDeepEqual(after.position,prev.position);
    assert.notEqual(after.yaw,prev.yaw);
    assert.ok(after.ammo<prev.ammo);
    assert.deepEqual(after.errors,[]);
  });
  const common=[...a.states.keys()].filter(k=>b.states.has(k) && k>before[0].tick);
  assert.ok(common.length>2);
  for (const tick of common) {
    const pose=s=>s.players.map(p=>[p.id,p.team,p.human,p.position,p.yaw,p.alive]);
    assert.deepEqual(pose(a.states.get(tick)),pose(b.states.get(tick)));
  }
  if (mode==='coop' && process.argv.includes('--round')) {
    await b.page.keyboard.press('4');
    await b.wait(()=>{
      const {seat,state}=window.__localMatch;
      const player=state.players.find(p=>p.id===seat);
      return player.weapon==='smoke_grenade' && state.elapsed>=player.drawUntil;
    });
    await b.page.keyboard.press('Enter');
    await b.wait(()=>{
      const {seat,state}=window.__localMatch;
      return state.players.find(p=>p.id===seat).grenades.smoke_grenade===0;
    });
    await both(c=>c.wait(()=>window.__localMatch.state.round===2,165000));
    await both(c=>c.screenshot('round2'));
    for (const client of pair) {
      const {state,errors}=await client.page.evaluate(()=>({state:window.__localMatch.state,errors:Object.keys(window.__G.matchQA.errors)}));
      assert.deepEqual(errors,[]);
      assert.equal(state.score.OPS+state.score.MRC,1);
      assert.ok(state.players.find(p=>p.id===client.seat).alive);
      for (const name of ['throw','detonate']) {
        assert.ok(client.equipment.some(e=>e.name===name && e.type==='smoke_grenade' && e.ownerId===b.seat));
      }
      console.log(client.seat,'smoke and round transition passed',state.score,state.tick);
    }
  }
  if (b.disconnect) {
    const old=await b.read();
    await b.disconnect();
    await a.wait(()=>window.__localMatch.state.players.filter(p=>p.human).length===1);
    await a.wait(()=>window.__localMatch.state.players.filter(p=>p.human).length===2);
    await b.wait(()=>window.__localMatch.connection==='playing' && window.__localMatch.ack>0);
    const resumed=await b.read();
    assert.equal(resumed.seat,old.seat);
    assert.equal(resumed.camera,old.seat);
    assert.ok(resumed.tick>old.tick);
    console.log('Browser reclaimed',resumed.seat,'at tick',resumed.tick);
  }
  await b.page.close();
  await a.wait(()=>window.__localMatch.state.players.filter(p=>!p.human).length===9);
  console.log(mode,common.length,'paired snapshots matched and scripted bot took over');
  await a.page.close();
  assert.deepEqual(errors,[]);
}

try {
  if (!process.argv.includes('--versus-only')) await play('coop');
  await play('versus');
} finally {
  await browser.close();
  await server.close();
}
