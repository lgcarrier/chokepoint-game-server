// Local by default. Set CHOKEPOINT_PREVIEW_PORT to change the local port.
// CHOKEPOINT_URL must be the multiplayer site root.
//   node sites-browser/integration.mjs [--mode coop|versus]
// CHOKEPOINT_DIRECT=1 verifies direct recovery. CHOKEPOINT_RELAY_ONLY=1
// tests a 15 s disconnection. On loopback both add 35 ms per /wire request
// and response, including Worker traffic. Set CHOKEPOINT_WIRE_DELAY_MS to
// override it. A signed-in remote run always uses the real network.
//
// Programmatic use:
//   await runIntegration({url, modes:['coop','versus'],
//     async createContext(browser, options, {origin, role, mode}) {
//       const context = await browser.newContext(options);
//       // Optional caller-owned authorization scoped to this exact origin.
//       // Never install a global extraHTTPHeaders credential.
//       return context;
//     }});
// Return a new independent context for each call. This harness owns cleanup.
// Do not enable tracing or protocol logging. The host link is a credential.
import {ok as check} from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright';
import {previewOrigin,startWireProxy} from './preview-proxy.mjs';

const navigation={waitUntil:'domcontentloaded',timeout:120000};
const independent=(browser,options)=>browser.newContext(options);

async function lobby(page,origin,mode,lang,relayOnly) {
  const response=await page.goto(origin+'/',navigation);
  check(response.ok() && new URL(page.url()).origin===origin);
  const start=page.locator('#start');
  await start.waitFor();
  if (!await page.evaluate(lang=>document.documentElement.lang.startsWith(lang),lang)) {
    await page.getByRole('button',{name:lang==='en'?/English/i:/Français/i}).click();
  }
  await page.waitForFunction(lang=>document.documentElement.lang.startsWith(lang),lang);
  // The artwork around a custom radio can cover its native input. Click
  // the associated label in that case, as a player would.
  async function select(selector) {
    const input=page.locator(selector);
    if (await input.isChecked()) return;
    const id=await input.getAttribute('id');
    const label=id && page.locator('label[for="'+id+'"]');
    if (label && await label.count()) await label.click();
    else if (await input.locator('xpath=ancestor::label[1]').count())
      await input.locator('xpath=ancestor::label[1]').click();
    else await input.check();
    check(await input.isChecked());
  }
  await select('input[name="teams"][value="'+mode+'"]');
  if (mode==='versus') await select('#fair');
  await page.locator('#host-name').fill('Canot');
  if (relayOnly) {
    await page.locator('.network summary').click();
    await select('#relay-only');
  }
  const target=await start.evaluate(a=>({url:a.href,where:a.target}));
  const launch=new URL(target.url);
  check(!target.where || target.where==='_self');
  check(launch.origin===origin && launch.pathname==='/private/'+mode);
  check(launch.searchParams.get('lang')===lang);
  check((launch.searchParams.get('fair')==='1')===(mode==='versus'));
  check((launch.searchParams.get('relay')==='1')===relayOnly && !launch.href.includes('Canot'));
  await start.click();
}

async function ready(page,role,seat,status,mode) {
  await page.waitForFunction(expected=>{
    const m=window.__localMatch;
    return m && (['error','closed','ended'].includes(m.connection) ||
      (m.connection===expected && (expected==='waiting' || !!m.state)));
  },status,{timeout:210000});
  const info=await page.evaluate(()=>{
    const {room,seat,role,tick,connection,state}=window.__localMatch;
    const players=state?.players || [];
    return {room,seat,role,tick,connection,fair:!!state?.fairPlay,
      count:players.length,humans:players.filter(p=>p.human).map(p=>p.id).sort(),
      build:window.CPGameplayBuild,fragment:!!location.hash};
  });
  check(info.connection===status && info.role===role && info.seat===seat);
  check(info.room && info.build && !info.fragment);
  if (status==='playing') {
    const seats=['OPS-0',mode==='coop'?'OPS-1':'MRC-1'].sort();
    check(info.count===10 && info.humans.join(',')===seats.join(','));
    check(info.fair===(mode==='versus'));
  }
  return info;
}

// Each edit must be confirmed on the other browser before proceeding.
async function checkLobby(host,guest,mode) {
  const peers=[host,guest];
  for (const [page,other,name] of [[host,guest,'Boréal'],[guest,host,'Flocon']]) {
    const input=page.locator('#room-name');
    await input.fill(name);
    await input.blur();
    await other.waitForFunction(name=>document.querySelector('#room-roster')?.textContent.includes(name),name);
    await page.locator('#room-path').filter({hasText:/\S/}).waitFor();
  }
  async function teams(hostTeam) {
    const guestTeam=mode==='coop'?hostTeam:hostTeam==='OPS'?'MRC':'OPS';
    await Promise.all(peers.map((page,index)=>page.waitForFunction(({team,index})=>
      document.querySelector('#room-team')?.value===team && window.__localMatch.seat===team+'-'+index,
      {team:index?guestTeam:hostTeam,index})));
  }
  await teams('OPS');
  await host.locator('#room-team').selectOption('MRC');
  await teams('MRC');
  await markReady(host);
  await guest.locator('#room-team').selectOption(mode==='coop'?'OPS':'MRC');
  await teams('OPS');
  await host.locator('#room-ready[aria-pressed="false"]').waitFor();
}

async function markReady(page) {
  await page.locator('#room-ready[aria-pressed="false"]').click();
  await page.locator('#room-ready[aria-pressed="true"]').waitFor();
}

async function startCountdown(host,guest) {
  await markReady(host);
  await markReady(guest);
  await Promise.all([host,guest].map(page=>page.locator('#room-countdown').waitFor()));
}

async function cancelCountdown(host,guest) {
  await guest.locator('#room-ready').click();
  await Promise.all([host,guest].map(async page=>{
    await page.locator('#room-countdown').waitFor({state:'hidden'});
    await page.locator('#room-ready[aria-pressed="false"]').waitFor();
  }));
  // Outlast the original timer to catch a late transition after cancellation.
  await new Promise(resolve=>setTimeout(resolve,3200));
  for (const page of [host,guest]) check(await page.evaluate(()=>window.__localMatch.connection==='waiting'));
}

async function exercise(page,key) {
  await page.waitForFunction(()=>{
    const m=window.__localMatch;
    return m.state.phase==='live' && window.__G.spectator.target?.id===m.seat;
  },null,{timeout:45000});
  const before=await page.evaluate(()=>{
    const {seat,ack,state}=window.__localMatch;
    const me=state.players.find(p=>p.id===seat);
    return {ack,position:me.position,ammo:me.ammo[me.weapon].ammo,weapon:me.weapon};
  });
  await page.keyboard.down(key);
  try {
    await page.keyboard.press('Enter');
    await page.waitForFunction(({ack,position,ammo,weapon})=>{
      const current=window.__localMatch,state=current.state;
      const p=state.players.find(actor=>actor.id===current.seat);
      return current.ack>ack && p.ammo[weapon]?.ammo<ammo &&
        Math.hypot(p.position.x-position.x,p.position.z-position.z)>.1 &&
        state.players.filter(actor=>!actor.human).length===8 &&
        window.__G.spectator.target?.id===p.id;
    },before,{timeout:15000});
  } finally { await page.keyboard.up(key); }
}

async function waitForRoute(host,guest,expected) {
  await Promise.all([host,guest].map((page,i)=>page.waitForFunction(({expected,field})=>{
    const m=window.__localMatch;
    const network=m.network;
    // Both sides must see an actual successful echo. A channel opening
    // without returning a probe would otherwise pass the direct test.
    const pulse=expected.length!==1 || expected[0]!=='Direct' || network.probes>network.missedProbes;
    return m.connection==='playing' && expected.includes(network[field]) && pulse;
  },{expected,field:i?'route':'peerRoute'},{timeout:25000})));
}

async function counters(host,guest) {
  const [a,b]=await Promise.all([host,guest].map(page=>page.evaluate(()=>{
    const {relayRequests,relayBytes}=window.__localMatch.network;
    return {relayRequests,relayBytes};
  })));
  return {requests:a.relayRequests+b.relayRequests,bytes:a.relayBytes+b.relayBytes,at:performance.now()};
}

// Report both browsers' aggregate exchange payloads, excluding HTTP headers.
// Sample during gameplay and omit admission and reconnect traffic.
async function measure(host,guest,wireDelayMs,expected) {
  const start=await counters(host,guest);
  const samples=[];
  for (let i=0;i<12;i++) {
    await new Promise(resolve=>setTimeout(resolve,250));
    const {route,rttMs,jitterMs}=await guest.evaluate(()=>{
      const {route,rttMs,jitterMs}=window.__localMatch.network;
      return {route,rttMs,jitterMs};
    });
    check(expected.includes(route));
    if (Number.isFinite(rttMs) && rttMs>=0) samples.push({rttMs,jitterMs});
  }
  const end=await counters(host,guest);
  const elapsedMs=Math.round(end.at-start.at);
  const relayRequests=end.requests-start.requests,relayBytes=end.bytes-start.bytes;
  check(samples.length>0 && relayRequests>=0 && relayBytes>=0);
  const perSecond=n=>Math.round(n*10000/elapsedMs)/10;
  const rtt=samples.map(s=>s.rttMs).sort((a,b)=>a-b);
  const middle=(rtt[Math.floor((rtt.length-1)/2)]+rtt[Math.floor(rtt.length/2)])/2;
  const jitter=samples.at(-1).jitterMs;
  return {wireDelayMs,elapsedMs,relayRequests,relayBytes,requestsPerSecond:perSecond(relayRequests),
    bytesPerSecond:perSecond(relayBytes),samples:rtt.length,medianRttMs:Math.round(middle),
    maxRttMs:Math.round(rtt.at(-1)),jitterMs:Number.isFinite(jitter)?Math.round(jitter):null};
}

async function endMatch(page) {
  const state=await page.evaluate(()=>window.__localMatch?.connection);
  if (!['waiting','playing'].includes(state)) return;
  const cancel=page.locator('#cancel-private');
  if (state==='playing') {
    if (!await cancel.isVisible()) await page.keyboard.press('i');
    await cancel.click({timeout:5000});
  }
  await cancel.click({timeout:5000});
}

async function play(browser,createContext,origin,mode,wireDelayMs) {
  const direct=process.env.CHOKEPOINT_DIRECT==='1',relayOnly=process.env.CHOKEPOINT_RELAY_ONLY==='1';
  check(!(direct && relayOnly));
  const expected=relayOnly?['Sites']:direct?['Direct']:['Direct','Sites'];
  const contexts=new Set();
  const lang=mode==='coop'?'en':'fr';
  const guestSeat=mode==='coop'?'OPS-1':'MRC-1';
  let stage='isolated contexts',errors=0,host,guest,done=false;
  async function open(role,locale) {
    const options={locale,viewport:{width:1280,height:720}};
    const context=await createContext(browser,options,{origin,role,mode});
    check(!contexts.has(context));
    contexts.add(context);
    if (relayOnly) await context.addInitScript(()=>{
      const Base=globalThis.RTCPeerConnection;
      globalThis.createdPeers=0;
      globalThis.RTCPeerConnection=class extends Base {
        constructor(...args){super(...args);globalThis.createdPeers++}
      };
    });
    if(direct && role==='guest')
      await context.addInitScript(()=>{
        const Base=globalThis.RTCPeerConnection;
        globalThis.RTCPeerConnection=class extends Base {
          constructor(...args){super(...args);globalThis.dropTestLink=()=>this.close()}
        };
      });
    const page=await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror',()=>errors++);
    return page;
  }
  try {
    host=await open('host',lang==='en'?'fr-CA':'en-US');
    guest=await open('guest',lang==='en'?'fr-CA':'en-US');
    stage='lobby and language';
    await lobby(host,origin,mode,lang,relayOnly);
    stage='host creation';
    const waiting=await ready(host,'host','OPS-0','waiting',mode);
    check(await host.locator('#room-name').inputValue()==='Canot');
    check(await host.locator('#room-ready').innerText()===(lang==='fr'?'Prêt':'Ready'));
    const field=host.locator('#invite-link');
    await field.waitFor({state:'visible'});
    const awake=host.locator('#room-awake input');
    if(await host.evaluate(()=>!!navigator.wakeLock)){
      check(await awake.isVisible() && !await awake.isChecked());
      check((await host.locator('#room-awake').innerText()).includes(lang==='fr'?'Garder':'Keep'));
    }
    const invite=new URL(await field.inputValue());
    check(invite.origin===origin && !invite.username && !invite.password && !invite.search);
    check(invite.pathname==='/invite/'+mode+'/'+waiting.room && invite.hash.length>1);
    stage='guest admission';
    await guest.goto(invite.href,navigation);
    const admitted=await ready(guest,'guest',guestSeat,'waiting',mode);
    check(admitted.room===waiting.room && admitted.build===waiting.build);
    check(await guest.locator('#room-awake input').isHidden());
    stage='nicknames and team swaps';
    await checkLobby(host,guest,mode);
    stage='ready and cancelled countdown';
    await startCountdown(host,guest);
    await cancelCountdown(host,guest);
    stage='restart and launch';
    const countdown=performance.now();
    await startCountdown(host,guest);
    const [a,b]=await Promise.all([
      ready(host,'host','OPS-0','playing',mode),ready(guest,'guest',guestSeat,'playing',mode),
    ]);
    check(performance.now()-countdown>=2500 && a.room===waiting.room && b.room===a.room && a.build===b.build);
    check(new URL(guest.url()).origin===origin && await field.isHidden());
    stage='two moving shooters';
    await Promise.all([exercise(host,'w'),exercise(guest,'d')]);
    stage='connection diagnostics';
    await guest.keyboard.press('F6');
    await waitForRoute(host,guest,expected);
    await guest.waitForFunction(names=>names.some(name=>
      document.querySelector('.local-network')?.textContent.includes(name)),expected);
    await guest.waitForFunction(()=>{
      const m=document.querySelector('.local-network');
      const direct=window.__localMatch.network.route==='Direct';
      return !m.hidden && m.textContent.includes('p50 / p95') &&
        (direct ? /Missed probes|Sondes perdues/ : /Relay errors|Erreurs du relais/).test(m.textContent) &&
        document.querySelector('.local-label .path[data-signal]');
    });
    const path=await guest.evaluate(()=>window.__localMatch.network.route);
    check(expected.includes(path));
    await guest.keyboard.press('F6');
    stage='latency and relay measurements';
    const metrics=await measure(host,guest,wireDelayMs,expected);
    if (relayOnly) {
      check(metrics.relayRequests>0 && metrics.relayBytes>0);
      for (const page of [host,guest]) check(await page.evaluate(()=>window.createdPeers===0));
    }
    if (direct) {
      Object.assign(metrics,await guest.evaluate(()=>{
        const {probes,missedProbes}=window.__localMatch.network;
        return {probes,missedProbes};
      }));
      stage='direct connection loss and automatic fallback';
      const lostAt=performance.now();
      const before=await guest.evaluate(()=>{
        const {tick,network:{relayRequests,directReconnects}}=window.__localMatch;
        window.dropTestLink();
        return {tick,relayRequests,directReconnects};
      });
      await guest.waitForFunction(({tick,relayRequests})=>{
        const m=window.__localMatch;
        return m.connection==='playing' && m.network.route==='Sites' && m.tick>tick+10 &&
          m.network.relayRequests>relayRequests;
      },before,{timeout:10000});
      metrics.fallbackMs=Math.round(performance.now()-lostAt);
      stage='direct path recovery';
      const relayed=await guest.evaluate(()=>window.__localMatch.tick);
      await guest.waitForFunction(({relayed,directReconnects})=>{
        const m=window.__localMatch;
        return m.connection==='playing' && m.network.route==='Direct' &&
          m.network.directReconnects>directReconnects && m.tick>relayed+10;
      },{relayed,directReconnects:before.directReconnects},{timeout:25000});
      await waitForRoute(host,guest,expected);
      metrics.directRestoredMs=Math.round(performance.now()-lostAt);
      check((await ready(guest,'guest',guestSeat,'playing',mode)).room===a.room);
    }
    if (relayOnly) {
      stage='interruption, bot substitution and seat recovery';
      const tick=await guest.evaluate(()=>window.__localMatch.tick);
      const lostAt=Date.now();
      await guest.context().setOffline(true);
      await host.waitForFunction(id=>window.__localMatch.state.players.some(p=>p.id===id&&!p.human),guestSeat,{timeout:14000});
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,15000-(Date.now()-lostAt))));
      await guest.context().setOffline(false);
      metrics.offlineMs=Date.now()-lostAt;
      await guest.waitForFunction(({tick,guestSeat})=>{
        const m=window.__localMatch;
        return m.connection==='playing' && m.tick>tick+200 && m.state.players.some(p=>p.id===guestSeat&&p.human);
      },{tick,guestSeat},{timeout:35000});
      check((await ready(guest,'guest',guestSeat,'playing',mode)).room===a.room);
    }
    stage='guest reload and resume';
    const prior=await guest.evaluate(()=>window.__localMatch.tick);
    const response=await guest.reload(navigation);
    // Check the actual reload request, not just the sanitized URL after admission.
    const reloadURL=new URL(response.url());
    check(reloadURL.searchParams.get('prewarm')==='0' && !reloadURL.searchParams.has('q') && !reloadURL.searchParams.has('dynres'));
    const resumed=await ready(guest,'guest',guestSeat,'playing',mode);
    check(resumed.room===a.room && resumed.tick>prior && resumed.build===a.build);
    await host.waitForFunction(({seat,tick})=>{
      const m=window.__localMatch;
      return m.tick>tick && m.state.players.some(p=>p.id===seat && p.human) &&
        m.state.players.filter(p=>!p.human).length===8;
    },{seat:guestSeat,tick:prior});
    stage='post-reload connection';
    await waitForRoute(host,guest,expected);
    stage='host ends match';
    await endMatch(host);
    await Promise.all([host,guest].map(page=>page.waitForFunction(
      ()=>window.__localMatch?.connection==='closed',null,{timeout:15000})));
    done=true;
    stage='browser errors';
    check(errors===0);
    return {mode,lang,path,metrics,bots:8,shooters:2,guestResumed:true,closed:true};
  } catch (error) {
    // Browser navigation errors, assertions and page events can contain
    // complete invitation URLs. Only fixed stage names and line numbers exit.
    const line=error.stack?.match(/integration\.mjs:\d+/)?.[0] || 'browser';
    throw Error(mode+' failed during '+stage+' ('+line+', page errors '+errors+')');
  } finally {
    if (host && !done) await endMatch(host).catch(()=>{});
    await Promise.allSettled([...contexts].map(c=>c.close()));
  }
}

export async function runIntegration({
  url=process.env.CHOKEPOINT_URL || previewOrigin(),
  modes=['coop','versus'],createContext=independent,
}={}) {
  let target;
  try { target=new URL(url); } catch { throw Error('Expected a valid site root'); }
  check(!target.username && !target.password && !target.search && !target.hash && target.pathname==='/');
  const local=target.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(target.hostname);
  check(target.protocol==='https:' || local);
  const forced=process.env.CHOKEPOINT_DIRECT==='1' || process.env.CHOKEPOINT_RELAY_ONLY==='1';
  const wireDelayMs=Number(process.env.CHOKEPOINT_WIRE_DELAY_MS ?? (local && forced ? 35 : 0));
  check(Number.isSafeInteger(wireDelayMs) && wireDelayMs>=0);
  check(local || !wireDelayMs,'Simulated latency requires a loopback preview');
  check(Array.isArray(modes) && modes.length && modes.every(m=>['coop','versus'].includes(m)));
  const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
    {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'});
  let proxy;
  try {
    if (wireDelayMs) proxy=await startWireProxy({port:target.port||80,delay:wireDelayMs});
    const origin=proxy?.origin??target.origin;
    const results=[];
    for (const mode of modes) results.push(await play(browser,createContext,origin,mode,wireDelayMs));
    return results;
  } finally { proxy?.close();await browser.close(); }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {values:{mode}}=parseArgs({options:{mode:{type:'string'}}});
  for (const result of await runIntegration(mode?{modes:[mode]}:{}))
    console.log(result.mode,result.path,'passed lobby, team swaps, countdown, two moving shooters, eight bots, guest reload and host cancellation',result.metrics);
}
