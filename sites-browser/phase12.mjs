// CHOKEPOINT_PREVIEW_PORT=19787 node sites-browser/phase12.mjs
// CHOKEPOINT_SOAK_SECONDS=1800 adds a half-hour mixed-path endurance run.
// Loopback only. Seeded propagation and stalls exercise the production
// Workers and WebRTC. This cannot predict NAT traversal or rendering FPS.
import {ok as check} from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {runScale} from './phase11.mjs';

function option(key,fallback,max) {
  const value=Number(process.env['CHOKEPOINT_'+key]??fallback);
  check(Number.isInteger(value) && value>=0 && value<=max,'Invalid '+key);
  return value;
}
const delay=option('ONE_WAY_MS',40,150),jitter=option('JITTER_MS',Math.min(10,delay),delay);
const seed=option('SEED',12,0xffffffff);
const soakSeconds=option('SOAK_SECONDS',0,1800);
const relayOnly=process.env.CHOKEPOINT_RELAY_ONLY==='1';
// Hybrid starts with four relay guests. A fifth joins them after resuming.
// Independent delay applies on every leg. Only the settled portion injects
// HTTP 503s, so admission and intentional Direct failures are reproducible.
const relaySlots=process.env.CHOKEPOINT_HYBRID==='1'?[1,2,4,6]:[];
const faults=option('FAILURE_PERCENT',0,8);
check(!(relayOnly && relaySlots.length) && (!faults || delay>0));
const baseline=process.env.CHOKEPOINT_BASELINE==='1';
const pattern=process.env.CHOKEPOINT_PATTERN??'move';
check(['move','still','aim','mixed'].includes(pattern));

async function initPage(page,role,slot) {
  if(relayOnly || relaySlots.includes(slot)) return page.addInitScript(()=>{window.RTCPeerConnection=undefined});
  await page.addInitScript(({delay,jitter,seed})=>{
    let pc,game,stalled;
    const Base=RTCPeerConnection,send=RTCDataChannel.prototype.send;
    window.RTCPeerConnection=class extends Base {
      constructor(...args){super(...args);pc=this}
    };
    const deadlines=new WeakMap();
    RTCDataChannel.prototype.send=function(packet) {
      if(this.readyState!=='open')return send.call(this,packet);
      if(this.label==='frimas')game=this;
      if(this===stalled)return;
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      const now=performance.now(),arrival=now+delay+(seed/2147483648-1)*jitter;
      // Preserve FIFO delivery on the reliable gameplay stream. Leave the
      // independent unordered pulse channel running during a data stall.
      const due=this.ordered?Math.max(arrival,deadlines.get(this)||0):arrival;
      deadlines.set(this,due);
      setTimeout(()=>{
        if(this!==stalled && this.readyState==='open')send.call(this,packet);
      },Math.ceil(due-now));
    };
    window.breakPath=kind=>{
      if(!game || game.readyState!=='open')throw Error('Missing Direct link');
      if(kind==='stall')stalled=game;
      else pc.close();
    };
  },{delay,jitter,seed:(seed+(role==='watch'?10:slot||0))>>>0});
}

async function read(players) {
  return Promise.all(players.map(page=>page.evaluate(()=>{
    const {slot,seat}=qa.welcome;
    const {route,inputP95Ms,directDrops,directReconnects,uploadBps,rttMs,jitterMs,relayTiming}=qa.network();
    return {slot,seat,route,inputP95Ms,directDrops,directReconnects,uploadBps,rttMs,jitterMs,relayTiming,
      ack:qa.state.ack,tick:qa.state.tick,step:qa.state.stepP99Ms,
      ok:!qa.failed && !qa.closed && qa.state.status==='playing' &&
        qa.lobby.players.every(p=>p.connected) && qa.state.players.filter(p=>p.human).length===10};
  })));
}

function compare(before,after,affected) {
  for (const [i,r] of after.entries()) {
    const b=before[i];
    check(r.ok && r.seat===b.seat && r.slot===i && r.route===b.route);
    check(r.ack>b.ack && r.tick>b.tick && Number.isFinite(r.inputP95Ms));
    if(!baseline && r.slot===0)check(Number.isFinite(r.uploadBps) && r.uploadBps>0);
    if(!r.slot)continue;
    const expected=r.slot===affected?1:0;
    check(r.directDrops===b.directDrops+expected && r.directReconnects===b.directReconnects+expected);
  }
}

async function onDirect({host,players,wait,step}) {
  const events=[];
  for(const [slot,kind] of [[3,'close'],[7,'stall']]){
    step(kind+' on slot '+slot+' and fallback to relay');
    const guest=players[slot],before=await read(players);
    const start=performance.now();
    const prior=await guest.evaluate(kind=>{
      const {relayRequests,directReconnects}=qa.network();
      const {tick}=qa.state,seq=qa.lastSent();
      window.breakPath(kind);
      return {tick,seq,relayRequests,directReconnects};
    },kind);
    // An in-flight ACK from before the break cannot prove the relay can
    // carry new commands. Require a post-fault ACK and both path readings.
    await Promise.all([
      wait(guest,b=>{
        const link=qa.network();
        return link.route==='Sites' && link.relayRequests>b.relayRequests &&
          qa.state.tick>b.tick+10 && qa.state.ack>b.seq;
      },prior),
      wait(host,expected=>{
        const {peers}=qa.network();
        return peers?.length===9 && peers.every(p=>p.peerRoute===(expected.includes(p.slot)?'Sites':'Direct'));
      },[...relaySlots,slot]),
    ]);
    const fallbackMs=Math.round(performance.now()-start);
    step(kind+' and return to Direct');
    await wait(guest,b=>{
      const link=qa.network();
      return link.route==='Direct' && link.directReconnects>b.directReconnects && link.probes>link.missedProbes;
    },prior);
    await wait(host,slot=>qa.network().peers?.find(p=>p.slot===slot)?.peerRoute==='Direct',slot);
    const restoredMs=Math.round(performance.now()-start);
    const after=await read(players);
    compare(before,after,slot);
    events.push({slot,kind,fallbackMs,restoredMs,hostUploadBps:after[0].uploadBps,
      advancedTicks:after[0].tick-before[0].tick,ackAdvance:after[slot].ack-prior.seq});
  }
  return events;
}

// An ACK percentile can hide an expired input or a long freeze. Count
// command failures on all guests without recording credentials or inputs.
async function guestTotals(players) {
  const counters=await Promise.all(players.slice(1).map(page=>page.evaluate(()=>{
    const report=qa.report();
    const sum=k=>report.routes.reduce((n,r)=>n+r[k],0);
    return [sum('acked'),sum('stalls'),sum('overflow'),sum('late'),report.routeChanges];
  })));
  return counters[0].map((_,i)=>counters.reduce((s,row)=>s+row[i],0));
}

async function onMixed({players,viewer,step,host,proxy}) {
  step(relayOnly?'Sites connection stability':'mixed connection stability');
  const counts=()=>host.evaluate(()=>{
    const {hostBatches,batchedExchanges,singleExchanges}=qa.network();
    return {hostBatches,batchedExchanges,singleExchanges};
  });
  if(pattern!=='move')await Promise.all(players.map((page,i)=>page.evaluate(mode=>{qa.pattern=mode},
    pattern==='mixed'?['move','aim','still'][i%3]:pattern)));
  const initial=await guestTotals(players);
  const start=await counts();
  proxy?.begin(faults/100);
  const begin=performance.now();
  let last=await read(players),viewerTick=await viewer.evaluate(()=>qa.state.tick);
  const firstTick=last[0].tick;
  let samples=0,maxStepP99Ms=0,maxHostUploadBps=0,maxSlowestDirectP95Ms=0,maxRelayP95Ms=0;
  // Let input latency samples from the deliberate disruptions age out.
  const end=begin+10500+soakSeconds*1000;
  do {
    const remaining=end-performance.now();
    await sleep(Math.min(11000,remaining));
    const rows=await read(players);
    compare(last,rows);
    const tick=await viewer.evaluate(()=>qa.state.tick);
    check(tick>viewerTick && Math.abs(tick-rows[0].tick)<60);
    viewerTick=tick;
    samples++;
    maxHostUploadBps=Math.max(maxHostUploadBps,rows[0].uploadBps||0);
    maxStepP99Ms=Math.max(maxStepP99Ms,rows[0].step);
    maxSlowestDirectP95Ms=Math.max(maxSlowestDirectP95Ms,...rows.filter(r=>r.route==='Direct').map(r=>r.inputP95Ms));
    maxRelayP95Ms=Math.max(maxRelayP95Ms,...rows.filter(r=>r.route==='Sites').map(r=>r.inputP95Ms));
    if(soakSeconds && (samples===1 || samples%10===0))console.log(JSON.stringify({
      elapsedSeconds:Math.round((performance.now()-begin)/1000),ticks:rows[0].tick-firstTick,
      samples,maxStepP99Ms,maxHostUploadBps,maxSlowestDirectP95Ms,maxRelayP95Ms}));
    last=rows;
  }while(end-performance.now()>500);
  const elapsedMs=performance.now()-begin,averageHz=Math.round((last[0].tick-firstTick)*10000/elapsedMs)/10;
  check(averageHz>55 && averageHz<65);
  check(last.slice(1).every(r=>Number.isFinite(r.rttMs) && Number.isFinite(r.jitterMs)));
  const wire=proxy?.end();
  const stop=await counts();
  const totals=await guestTotals(players);
  const [acked,stalls,overflow,late,changes]=totals.map((v,i)=>v-initial[i]);
  const commands={pattern,acked,stalls,overflow,late,changes};
  check(acked>0 && !late && !overflow && !changes,'Command progress, expiry, overflow or unexpected route change');
  const batches=stop.hostBatches-start.hostBatches;
  const items=stop.batchedExchanges-start.batchedExchanges;
  const singles=stop.singleExchanges-start.singleExchanges;
  const hostRelay=baseline?undefined:{batches,items,singles};
  if(!baseline && (relayOnly || relaySlots.length)){
    check(batches>0 && items>=2*batches);
    check(items>singles);
  }
  if(faults)check(wire.injectedFailures>0);
  const links=last.slice(1).map(({slot,route,rttMs,jitterMs,inputP95Ms,relayTiming})=>
    ({slot,route,rttMs,jitterMs,inputP95Ms,relayTiming}));
  if(!baseline)for(const p of links.filter(p=>p.route==='Sites')){
    const t=p.relayTiming;
    check(t?.samples>0 && t.queueP95Ms>=0 && t.httpP95Ms>0 && t.serviceP95Ms>=0);
  }
  return {elapsedMs:Math.round(elapsedMs),samples,averageHz,wire,hostRelay,commands,maxStepP99Ms,maxHostUploadBps:maxHostUploadBps||undefined,
    maxSlowestDirectP95Ms:relayOnly?undefined:maxSlowestDirectP95Ms,maxRelayP95Ms,links};
}

const report=await runScale({delay,jitter,seed,initPage,onDirect,onMixed,relayOnly,relaySlots});
console.log(JSON.stringify({jitterMs:jitter,seed,baseline,...report}));
