// Phase 10, two isolated Chrome profiles against a loopback Sites preview.
//   node sites-browser/phase10.mjs --port 19780 --hidden 5 --outage 15
//   node sites-browser/phase10.mjs --port 19781 --seconds 1800 --faults 30
// Use identical settings and the same machine for both revisions. Run one at
// a time. A long soak automatically votes for rematches. Times are seconds,
// except --delay and --jitter (ms each way). The isolated fault window
// returns HTTP 503 on a seeded fraction (--loss) of /wire requests. These
// are failed HTTP requests, not a packet loss estimate. The window must
// cover at least one failure. Pass --faults 0 to skip it.
// Never enable tracing or protocol logging. Invitations are credentials.
//
// For a separate field check, two authorized people on different networks
// sign in to the private multiplayer Site, create Frimas and share one player
// link privately. Repeat once on automatic and once on Sites relay only. Keep
// the host awake. Play for 30 minutes, use F6 to note path, RTT, jitter and Hz,
// interrupt guest Wi-Fi for 15 s and verify the same seat returns. Repeat the
// observer check on a real phone with a separate QR. Do not record the links.
import {ok as check} from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {startWireProxy} from './preview-proxy.mjs';
import {chromium} from 'playwright';

const defaults={port:Number(process.env.CHOKEPOINT_PREVIEW_PORT??19780),seconds:20,delay:35,jitter:10,seed:10,faults:10,loss:0.01,hidden:0,outage:0,stall:0};
const {values}=parseArgs({options:Object.fromEntries(Object.keys(defaults).map(key=>[key,{type:'string'}]))});
const config={...defaults};
for (const [key,raw] of Object.entries(values)) {
  const value=Number(raw);
  check(raw.length>0 && Number.isFinite(value) && value>=0 && (key==='loss'||Number.isSafeInteger(value)));
  config[key]=value;
}
const {port,seconds,delay,jitter,seed,faults,loss,hidden,outage,stall}=config;
check(port>0 && port<=65535 && seconds>=5 && jitter<=delay && delay<=500);
check(!faults || faults>=5 && loss>0 && loss<=.1);
check(stall===0 || (stall>=2 && stall<=3));
check(!outage || outage>=7 && outage<=60);
const navigation={waitUntil:'domcontentloaded',timeout:120000};

// Inject delay outside Chrome so a slow renderer cannot alter the fault profile.
let network;
function installProbe({guest}) {
  let timer;
  window.startProbe=()=>{
    const m=window.__localMatch;
    let seq=m.seq,ack=m.ack,previousTick=m.tick,previousSnaps=m.prediction.snaps;
    const {relayBytes:bytes,relayFailures:failures}=m.network;
    let next=0,playing=true;
    const pending=[];
    const s={at:performance.now(),initialFailures:failures,relayBytes:0,relayFailures:0,
      inputAckMs:[],rttMs:[],jitterMs:[],correctionCm:[],pendingInputs:[],serverHz:[],
      snaps:0,ticks:0,reconnects:0,routeChanges:0};
    // Observe both sequence numbers on the guest's monotonic clock. Each
    // sampled command is timed to the first cumulative ACK that covers it.
    // This includes superseded holds and has ~8 ms sampling granularity.
    function sample() {
      if (m.connection!=='playing') {
        if (playing && m.connection==='reconnecting') s.reconnects++;
        playing=false;
        pending.length=0;
        return;
      }
      const now=performance.now();
      if (!playing || m.seq<seq || m.ack<ack || m.tick<previousTick) {
        pending.length=0;
        seq=m.seq; ack=m.ack; previousTick=m.tick;
        playing=true;
      }
      if (guest && m.seq>seq) pending.push({seq:m.seq,time:now});
      seq=m.seq;
      ack=m.ack;
      while (pending.length && pending[0].seq<=ack)
        s.inputAckMs.push(Math.round(now-pending.shift().time));
      if (m.tick>previousTick) {
        s.ticks+=m.tick-previousTick;
        previousTick=m.tick;
        const p=m.prediction;
        if (guest && p.position) {
          s.correctionCm.push(Math.round(1000*p.correction)/10);
          s.pendingInputs.push(p.pending);
        }
        s.snaps+=Math.max(0,p.snaps-previousSnaps);
        previousSnaps=p.snaps;
      }
      if (now<next) return;
      next=now+250;
      const n=m.network;
      if ((guest?n.route:n.peerRoute)!=='Sites') s.routeChanges++;
      if (Number.isFinite(n.rttMs)) s.rttMs.push(n.rttMs);
      if (Number.isFinite(n.jitterMs)) s.jitterMs.push(n.jitterMs);
      if (!guest) s.serverHz.push(m.state.serverHz);
    }
    timer=setInterval(sample,8);
    window.stopProbe=()=>{
      clearInterval(timer);
      sample();
      s.relayBytes=m.network.relayBytes-bytes;
      s.relayFailures=m.network.relayFailures-failures;
      s.ms=performance.now()-s.at;
      return s;
    };
  };
}

function summary(series) {
  const v=series.filter(Number.isFinite).sort((a,b)=>a-b);
  if (!v.length) return {n:0};
  const at=p=>v[Math.ceil(v.length*p)-1];
  return {n:v.length,p05:at(.05),p50:at(.5),p95:at(.95),max:v.at(-1)};
}

async function start(peers) {
  for (const p of peers) await p.locator('#room-ready[aria-pressed="false"]').click();
  await Promise.all(peers.map(p=>p.waitForFunction(()=>{
    const m=window.__localMatch;
    return m?.connection==='playing' && m.state.phase==='live' &&
      (m.role==='host'?m.network.peerRoute:m.network.route)==='Sites' &&
      m.state.players.length===10 && m.state.players.filter(p=>p.human).length===2;
  },null,{timeout:45000})));
}

async function exercise(page,key) {
  const before=await page.evaluate(()=>{
    const {seat,state,ack}=window.__localMatch;
    const p=state.players.find(p=>p.id===seat);
    return {ack,position:p.position,weapon:p.weapon,rounds:p.ammo[p.weapon].ammo};
  });
  await page.keyboard.down(key);
  try {
    await page.keyboard.press('Enter');
    await page.waitForFunction(({ack,position,weapon,rounds})=>{
      const m=window.__localMatch;
      const p=m.state.players.find(p=>p.id===m.seat);
      return m.ack>ack && p.ammo[weapon]?.ammo<rounds &&
        Math.hypot(p.position.x-position.x,p.position.z-position.z)>.1;
    },before,{timeout:15000});
  } finally { await page.keyboard.up(key); }
}

async function trial(peers,duration,dropRate) {
  const [host,guest]=peers;
  await Promise.all(peers.map(p=>p.evaluate(()=>window.startProbe())));
  network.begin(dropRate);
  const began=performance.now();
  let rematches=0,nextReport=60,step=0;
  while (performance.now()-began<duration*1000) {
    const status=await Promise.all(peers.map(p=>p.evaluate(()=>window.__localMatch.connection)));
    check(status.every(v=>['playing','ended'].includes(v)));
    if (status.includes('ended')) {
      await start(peers);
      rematches++;
      continue;
    }
    // Keyboard events traverse the unmodified client's actual input path.
    const key=step%2?'a':'d';
    await guest.keyboard.down(key);
    if (step%9===0) await guest.keyboard.press('Enter');
    if (step%9===6) await guest.keyboard.press('r');
    if (step%4===2) await host.keyboard.press('Enter');
    await sleep(400);
    await guest.keyboard.up(key);
    await sleep(100);
    step++;
    const elapsed=(performance.now()-began)/1000;
    if (elapsed>=nextReport) {
      console.error('Soak progress',Math.floor(elapsed),'seconds, rematches',rematches);
      nextReport+=60;
    }
  }
  const sample=network.end();
  const [a,b]=await Promise.all(peers.map(p=>p.evaluate(()=>window.stopProbe())));
  const time=(a.ms+b.ms)/2000;
  const result={seconds:Math.round(time*10)/10,rematches,guestInputAckMs:summary(b.inputAckMs),
    guestRttMs:summary(b.rttMs),guestJitterMs:summary(b.jitterMs),
    correctionCm:summary(b.correctionCm),pendingInputs:summary(b.pendingInputs),snaps:b.snaps,
    hostHz:summary(a.serverHz),hostTicks:a.ticks,guestTicks:b.ticks,
    requestsPerSecond:Math.round(sample.requests/time*10)/10,
    relayBytesPerSecond:Math.round((a.relayBytes+b.relayBytes)/time),
    injectedFailures:sample.injectedFailures,
    relayFailures:a.relayFailures+b.relayFailures,reconnects:a.reconnects+b.reconnects,
    nonRelaySamples:a.routeChanges+b.routeChanges};
  check(!result.reconnects && !result.nonRelaySamples && result.requestsPerSecond>0);
  check(a.ticks>0 && b.ticks>0 && result.guestRttMs.n>0 && result.hostHz.n>0);
  if (!dropRate) check(result.guestInputAckMs.n>0 && result.correctionCm.n>0);
  else {
    check(result.injectedFailures>0);
    // A final 503 may still be in flight. Stop injecting new faults and
    // allow the transport Workers time to deliver their failure reports.
    const deadline=performance.now()+2*(delay+jitter)+2000;
    while (result.relayFailures<result.injectedFailures && performance.now()<deadline) {
      await sleep(50);
      const [x,y]=await Promise.all(peers.map(p=>p.evaluate(()=>window.__localMatch.network.relayFailures)));
      result.relayFailures=x+y-a.initialFailures-b.initialFailures;
    }
    check(result.relayFailures>=result.injectedFailures);
  }
  return result;
}

// Dispatch real visibility handlers. This simulates page visibility, not OS
// suspension, GPU starvation or browser timer throttling.
async function hideHost(host,guest) {
  const visible=visible=>host.evaluate(value=>{
    if(value) {
      delete document.hidden;
      delete document.visibilityState;
    } else {
      Object.defineProperty(document,'hidden',{value:true,configurable:true});
      Object.defineProperty(document,'visibilityState',{value:'hidden',configurable:true});
    }
    document.dispatchEvent(new Event('visibilitychange'));
  },visible);
  const before=await guest.evaluate(()=>window.__localMatch.tick);
  await visible(false);
  try { await sleep(1000*hidden); } finally { await visible(true); }
  const ticks=await guest.evaluate(()=>window.__localMatch.tick)-before;
  check(ticks>hidden*40);
  return {seconds:hidden,guestTicks:ticks};
}

async function disconnect(host,guest) {
  const previous=await guest.evaluate(()=>window.__localMatch.tick);
  const at=performance.now();
  await guest.context().setOffline(true);
  try {
    await host.waitForFunction(()=>window.__localMatch.state.players.some(p=>p.id==='OPS-1'&&!p.human),
      null,{timeout:outage*1000});
    await sleep(Math.max(0,at+outage*1000-performance.now()));
  } finally { await guest.context().setOffline(false); }
  const online=performance.now();
  await Promise.all([host,guest].map(p=>p.waitForFunction(tick=>{
    const m=window.__localMatch;
    return m.connection==='playing' && m.tick>tick &&
      m.seat===(m.role==='host'?'OPS-0':'OPS-1') &&
      m.state.players.some(p=>p.id==='OPS-1'&&p.human) &&
      m.state.players.filter(p=>!p.human).length===8;
  },previous+outage*30,{timeout:35000})));
  return {offlineMs:Math.round(online-at),recoveredMs:Math.round(performance.now()-online)};
}

const browser=await chromium.launch(process.env.CHROME_EXECUTABLE?
  {executablePath:process.env.CHROME_EXECUTABLE}:{channel:process.env.CHROME_CHANNEL||'chrome'});
let stage='startup',errors=0;
try {
  network=await startWireProxy({port,delay,jitter,seed});
  const {origin}=network;
  const peers=[];
  for (const guest of [false,true]) {
    const page=await browser.newPage({locale:'en-US',viewport:{width:1280,height:720}});
    page.on('pageerror',()=>errors++);
    await page.addInitScript(installProbe,{guest});
    peers.push(page);
  }
  const [host,guest]=peers;
  stage='lobby';
  await host.goto(origin+'/?lang=en',navigation);
  await host.locator('.network summary').click();
  await host.locator('#relay-only').check();
  await host.locator('#start').click();
  const field=host.locator('#invite-link');
  await field.waitFor({timeout:180000});
  const invite=new URL(await field.inputValue());
  check(invite.origin===origin && invite.pathname.startsWith('/invite/coop/') && invite.hash.length>1);
  stage='admission';
  await guest.goto(invite.href,navigation);
  await guest.locator('#room-ready').waitFor({timeout:180000});
  stage='countdown';
  await start(peers);
  stage='two shooters';
  await Promise.all([exercise(host,'w'),exercise(guest,'d')]);
  const report={config};
  stage='measurement';
  report.clean=await trial(peers,seconds,0);
  if (faults) {
    stage='HTTP 503 exchanges';
    report.impaired=await trial(peers,faults,loss);
  }
  if (stall) {
    stage='blocked host renderer';
    // Keep the host renderer busy. Measure *before* it becomes responsive
    // so a burst of catch-up messages after the stall cannot pass this check.
    const startTick=await guest.evaluate(()=>window.__localMatch.tick);
    let ended=false;
    const blocked=host.evaluate(ms=>{
      const end=performance.now()+ms;
      while(performance.now()<end) { /* simulate a long frame on loopback only */ }
    },stall*1000).then(()=>{ended=true});
    await sleep(1000*stall-550);
    const guestTicks=await guest.evaluate(()=>window.__localMatch.tick)-startTick;
    check(!ended && guestTicks>(stall-.55)*40);
    await blocked;
    report.stall={seconds:stall,guestTicksBeforeRelease:guestTicks};
  }
  if (hidden) {
    stage='host visibility';
    report.hidden=await hideHost(host,guest);
  }
  if (outage) {
    stage='interruption and seat recovery';
    report.outage=await disconnect(host,guest);
  }
  stage='room shutdown';
  const cancel=host.locator('#cancel-private');
  if (!await cancel.isVisible()) await host.keyboard.press('i');
  await cancel.click();
  if (await host.evaluate(()=>window.__localMatch.connection==='playing')) await cancel.click();
  await Promise.all(peers.map(p=>p.waitForFunction(()=>window.__localMatch.connection==='closed',null,{timeout:15000})));
  check(errors===0);
  console.log(JSON.stringify(report,null,2));
} catch (error) {
  // Navigation errors can contain single-use links. Print fixed labels only.
  const line=error.stack?.match(/phase10\.mjs:\d+/)?.[0] || 'browser';
  throw Error('Relay check failed during '+stage+' ('+line+', page errors '+errors+')');
} finally {network?.close();await browser.close()}
