// Real local browser clients. Only the WebSocket delivery times are changed.
// node tools/latency.mjs --rtt 50,100,200 --jitter 8 [--stall 100]
import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {mkdir, writeFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';

const {values}=parseArgs({options:{
  rtt:{type:'string',default:'50,100,200'},jitter:{type:'string',default:'8'},
  stall:{type:'string',default:'0'},
}});
const profiles=values.rtt.split(',').map(Number), jitter=Number(values.jitter);
assert.ok(profiles.every(n=>Number.isFinite(n) && n>0),'Expected positive round trips in ms');
assert.ok(jitter>=0 && jitter<=Math.min(...profiles)/2,'One-way jitter cannot exceed half the smallest RTT');
const stall=Number(values.stall);
assert.ok(Number.isFinite(stall) && stall>=0,'Expected a nonnegative release stall in ms');
let rtt=profiles[0];

// One FIFO per direction. A later packet must wait for earlier packets even
// when its sampled delay is smaller. A seed fixes the sequence of jitter.
function delay(from,to,seed,observe,extra=()=>0) {
  const queue=[];
  let timer,closed=false;
  function pump() {
    while (queue.length && queue[0].due<=performance.now()) {
      const {message,packet,at}=queue.shift();
      observe(packet,performance.now()-at);
      to.send(message);
    }
    if (queue.length) timer=setTimeout(pump,Math.ceil(queue[0].due-performance.now()));
  }
  from.onMessage(message=>{
    if (closed) return;
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const at=performance.now(), packet=JSON.parse(message);
    const due=at+rtt/2+jitter*(seed/0x80000000-1)+extra(packet);
    queue.push({message,packet,at,due});
    if (queue.length===1) pump();
  });
  return ()=>{closed=true; clearTimeout(timer); queue.length=0;};
}

// Register before the game's capture handlers. Observe the actual FPV camera
// on each animation frame and only read the public client diagnostics.
function instrument() {
  window.addEventListener('keydown',event=>{
    if (event.repeat || !['KeyW','KeyS','KeyA','KeyD'].includes(event.code)) return;
    const client=window.__localMatch, start=performance.now();
    const me=()=>client.state.players.find(p=>p.id===client.seat);
    const origin=me().position;
    const trace=window.latencyTrace={frames:[],base:client.prediction};
    const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
    const horizontal=(a,b)=>Math.hypot(a.x-b.x,a.z-b.z);
    let tick,actor;
    function sample() {
      const ms=performance.now()-start;
      if (window.latencyTrace!==trace || ms>5000) return;
      if (tick!==client.tick) { tick=client.tick; actor=me(); }
      const p=client.prediction, camera=window.__G.camera.position;
      trace.frames.push({
        ms,tick,seq:client.seq,ack:client.ack,pending:p.pending,
        displayed:horizontal(camera,origin),predicted:distance(p.position,origin),
        authoritative:distance(actor.position,origin),speed:actor.speed,
        cameraError:horizontal(camera,actor.position),positionError:distance(p.position,actor.position),
        correction:p.correction,snaps:p.snaps,reconciliations:p.reconciliations,replayed:p.replayed,
      });
      requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  },true);
}

async function open(browser,url,index,errors) {
  const page=await browser.newPage({viewport:{width:960,height:540}});
  page.setDefaultTimeout(75000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',m=>{ if (m.type()==='error') errors.push(m.text()); });
  const states=new Map(),inputs=[],up=[],down=[],dispose=[];
  // A stalled release makes the server hold the previous movement for a few
  // extra ticks while the client brakes. Keep every subsequent input in FIFO.
  let moving=false;
  function releaseDelay(packet) {
    if (packet.type!=='input') return 0;
    const wasMoving=moving;
    moving=!!(packet.input.forward || packet.input.right);
    return wasMoving && !moving ? stall : 0;
  }
  await page.addInitScript(instrument);
  await page.routeWebSocket('**/socket',client=>{
    const server=client.connectToServer();
    dispose.push(delay(client,server,123+index,(packet,ms)=>{
      up.push(ms);
      if (packet.type==='input') inputs.push(packet);
    },releaseDelay));
    dispose.push(delay(server,client,321+index,(packet,ms)=>{
      down.push(ms);
      if (packet.type==='state') states.set(packet.tick,packet);
    }));
  });
  page.on('close',()=>dispose.forEach(fn=>fn()));
  await page.goto(url+'/versus',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>!!window.__localMatch?.seat);
  const seat=await page.evaluate(()=>window.__localMatch.seat);
  assert.equal(seat,index?'MRC-1':'OPS-0');
  function reset() { states.clear(); inputs.length=up.length=down.length=0; }
  return {page,seat,states,inputs,up,down,reset};
}

const round=n=>Number(n.toFixed(2));
function percentile(values,q) {
  assert.ok(values.length>0 && values.every(Number.isFinite));
  return round(values.sort((a,b)=>a-b)[Math.ceil(q*values.length)-1]);
}

async function verify({page,seat,inputs,states,up,down}) {
  const after=await page.evaluate(()=>window.__localMatch.seq+1);
  await page.waitForFunction(seq=>{
    const f=window.latencyTrace?.frames.slice(-3) || [];
    return f.length===3 && f.every(s=>s.ack>=seq && s.speed===0 &&
      s.authoritative>.2 && s.cameraError<.02 && s.positionError<.02);
  },after,{timeout:4000});
  const {base,frames,target,errors}=await page.evaluate(()=>({
    ...window.latencyTrace,target:window.__G.spectator.target?.id,errors:Object.keys(window.__G.matchQA.errors),
  }));
  assert.equal(target,seat);
  assert.deepEqual(errors,[]);
  const move=inputs.find(p=>p.input.forward || p.input.right);
  assert.ok(move,seat+' must send a real movement command');
  const predicted=frames.find(f=>f.seq>=move.seq && f.ack<move.seq && f.pending>0 &&
    f.displayed>.003 && f.predicted>.003 && f.authoritative<.001);
  const ack=frames.find(f=>f.ack>=move.seq);
  assert.ok(predicted && ack && predicted.ms<ack.ms,seat+' must visibly move before acknowledgement at '+rtt+' ms');
  const last=frames.at(-1);
  assert.ok(last.reconciliations>base.reconciliations && last.replayed>base.replayed);
  const correction=Math.max(...frames.map(f=>f.correction));
  if (stall>=80) assert.ok(correction>.005,seat+' should reconcile a deliberately delayed release');
  const speed=Math.max(...frames.map(f=>f.speed));
  assert.ok(speed>6 && speed<=6.351,'Pistol run should approach 6.35 m/s');
  const snapshots=[...states.values()];
  const shots=snapshots.flatMap(s=>s.events.filter(e=>e.type==='shot' && e.player===seat)
    .map(e=>s.tick-e.rewindTick));
  assert.equal(shots.length,1,seat+' should fire once');
  assert.ok(shots[0]>0 && shots[0]<=18,'Shot history must stay within 15 ticks plus a snapshot interval');
  const frameTimes=frames.slice(1).map((f,i)=>f.ms-frames[i].ms);
  const latency=snapshots.at(-1).latencyMs;
  assert.ok(Number.isFinite(latency) && latency>0);
  return {seat,uploadMedianMs:percentile(up,.5),downloadMedianMs:percentile(down,.5),
    estimatedRttMs:round(latency),cameraMs:round(predicted.ms),ackMs:round(ack.ms),
    leadMs:round(ack.ms-predicted.ms),frames:frames.length,p95FrameMs:percentile(frameTimes,.95),
    maxSpeed:round(speed),maxPending:Math.max(...frames.map(f=>f.pending)),
    reconciliations:last.reconciliations-base.reconciliations,replayed:last.replayed-base.replayed,
    maxSampledCorrectionCm:round(100*correction),snaps:last.snaps-base.snaps,
    finalCameraErrorCm:round(100*last.cameraError),finalPredictionErrorCm:round(100*last.positionError),
    shotAgeAtSnapshotTicks:round(shots[0])};
}

async function exercise(pair,reverse) {
  // Allow the RTT probes and input stream to catch up after a profile change.
  await sleep(1500);
  const both=fn=>Promise.all(pair.map(fn));
  const keys=reverse ? ['s','a'] : ['w','d'];
  pair.forEach(c=>c.reset());
  await both(({page},i)=>page.keyboard.down(keys[i]));
  await sleep(170);
  await both(({page})=>page.keyboard.press('Enter'));
  await sleep(240);
  await both(({page},i)=>page.keyboard.up(keys[i]));
  const clients=await both(verify);
  const [a,b]=pair;
  const common=[...a.states.keys()].filter(tick=>b.states.has(tick));
  assert.ok(common.length>=5);
  for (const tick of common) {
    const pose=s=>s.players.map(p=>[p.id,p.team,p.human,p.position,p.yaw,p.alive]);
    const left=a.states.get(tick),right=b.states.get(tick);
    assert.equal(left.players.length,10);
    assert.equal(left.players.filter(p=>!p.human).length,8);
    assert.deepEqual(pose(left),pose(right));
    assert.deepEqual(left.score,right.score);
  }
  return {rttMs:rtt,oneWayJitterMs:jitter,releaseStallMs:stall,pairedSnapshots:common.length,clients};
}

const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
  {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'});
let server;
try {
  server=await startServer({port:0});
  const errors=[],results=[];
  const pair=[];
  for (let i=0;i<2;i++) pair.push(await open(browser,server.url,i,errors));
  await Promise.all(pair.map(c=>c.page.waitForFunction(()=>window.__localMatch.state?.phase==='live')));
  for (const [i,ms] of profiles.entries()) {
    rtt=ms;
    const result=await exercise(pair,i%2);
    assert.deepEqual(errors,[]);
    results.push(result);
    console.log(JSON.stringify(result));
  }
  const output=new URL('../output/',import.meta.url);
  await mkdir(output,{recursive:true});
  await writeFile(new URL(stall?'latency-stall.json':'latency.json',output),JSON.stringify({browser:browser.version(),results},null,2)+'\n');
} finally {
  await browser.close();
  await server?.close();
}
