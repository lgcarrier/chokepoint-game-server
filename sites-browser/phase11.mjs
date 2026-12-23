// CHOKEPOINT_PREVIEW_PORT=19784 node sites-browser/phase11.mjs
// Loopback preview only. Each context uses real Sites redirects, the bridge,
// Workers and WebRTC. Block game assets to keep eleven renderers off the GPU.
// Never enable Playwright tracing or protocol logging on invitation URLs.
import {ok as check} from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright';
import {previewOrigin,startWireProxy} from './preview-proxy.mjs';

const network=/^\/local\/(bridge|direct|quality|frimas-worker|relay-worker|relay-batch|codec)\.js$/;
const format={ops:5,mrc:5,bots:false};
const returning=5;
const wait=(page,condition,arg)=>page.waitForFunction(condition,arg,{timeout:30000,polling:60});
const send=(page,packet)=>page.evaluate(p=>qa.send(p),packet);
const ready=page=>send(page,{type:'lobby',ready:true});

// Runs inside one isolated browser context. Keep the reconnect credential
// there. Only the host passes invitation fragments on to new tabs.
async function connect({role,slot,format}) {
  const url=new URL(location.href);
  const invite=url.hash.slice(1);
  url.hash='';
  history.replaceState(null,'',url);
  const params=url.searchParams,room=params.get('room');
  if (params.get('private')!==role || params.get('localMatch')!=='versus' ||
      (role==='host' ? params.get('size')!=='5v5' : !room || !invite) ||
      params.get('slot')!==(role==='join'?String(slot):null)) throw Error('Redirect');
  const [version,build]=document.querySelector('meta[name="chokepoint-network"]').content.split('-');
  const {MatchTransport}=await import('/local/bridge.js');
  let socket,timer,token,seq=0;
  const qa=window.qa={
    send(packet){socket.send(JSON.stringify(packet))},
    network(){return socket.diagnostics()},
    report(){return socket.inputReport()},
    lastSent(){return seq},
    disconnect(){clearInterval(timer);socket.close()},
    resume(){
      window.RTCPeerConnection=undefined;
      params.set('private','play');
      history.replaceState(null,'',url);
      open({type:'resume',room,slot,token});
    },
    play(){
      const first=qa.state.players.find(p=>p.id===qa.seat);
      qa.start=qa.state.tick;
      qa.moved=qa.fired=false;
      timer=setInterval(()=>{
        const me=qa.state.players.find(p=>p.id===qa.seat);
        const elapsed=qa.state.tick-qa.start;
        qa.moved ||= Math.hypot(first.position.x-me.position.x,first.position.z-me.position.z)>.08;
        qa.fired ||= me.magazine<first.magazine;
        const input={pitch:1.2,fire:!qa.fired && elapsed%20<8,
          forward:elapsed<30?1:0,right:elapsed<30?0:elapsed%60<30?1:-1};
        // Optional exercise after admission and reconnection checks.
        if(qa.pattern==='still'){input.forward=input.right=0;input.fire=false}
        if(qa.pattern==='aim'){
          input.yaw=Math.sin(seq/38)*.75;
          input.pitch=1.2+.07*Math.sin(seq/13);
          input.crouch=seq%130<18;
          input.jump=seq%243<3;
          input.fire=seq%48<5;
        }
        qa.send({type:'input',seq:++seq,viewTick:qa.state.tick,input});
      },17);
    },
  };
  function open(request){
    seq=0;
    qa.welcome=qa.state=qa.lobby=null;
    socket=new MatchTransport();
    socket.onopen=()=>qa.send({...request,protocol:Number(version),build});
    socket.onclose=()=>clearInterval(timer);
    socket.onmessage=event=>{
      const p=JSON.parse(event.data);
      if (p.type==='welcome') {
        const {role,seat,slot,format}=p;
        if (token) qa.restored=!!p.token && p.token!==token && seat===qa.seat;
        token=p.token;
        qa.seat=seat;
        qa.welcome={role,seat,slot,format};
        if (role==='host') qa.tickets={room:p.room,invites:p.invites};
      } else if (p.type==='error') {
        if (role==='watch' && p.code==='forbidden') qa.readOnly=true;
        else qa.failed=true;
      } else if (p.type==='state') {
        qa.state=p;
        if (p.probe) qa.send({type:'pong',id:p.probe});
      } else if (p.type==='links' || p.type==='lobby' || p.type==='spectator' || p.type==='closed') qa[p.type]=p;
    };
  }
  if (role==='host') open({type:'create',mode:'versus',team:'OPS',lobby:true,format});
  else open({type:role,room,invite,...(role==='join' && {slot})});
}

export async function admit({browser,origin,delay,initPage,onError},role,room,{slot,invite}={}) {
  const page=await browser.newPage({serviceWorkers:'block'});
  // Delay both directions of the real WebRTC data and pulse channels.
  // This simulates propagation only, without a bitrate cap or packet loss.
  if(initPage)await initPage(page,role,slot);
  else if(delay)await page.addInitScript(ms=>{
    const send=RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send=function(packet){
      if(this.readyState!=='open')return send.call(this,packet);
      setTimeout(()=>{if(this.readyState==='open')send.call(this,packet)},ms);
    };
  },delay);
  page.on('pageerror',onError);
  await page.context().route('**/*',route=>{
    const req=route.request(),url=new URL(req.url());
    return url.origin===origin && (req.isNavigationRequest() || url.pathname==='/wire' || network.test(url.pathname))
      ? route.continue() : route.abort();
  });
  const url=new URL(role==='host'?'/private/versus?size=5v5':'/'+(role==='watch'?'watch':'invite')+'/versus/'+room,origin);
  if (slot) url.searchParams.set('slot',slot);
  if (invite) url.hash=invite;
  await page.goto(url.href,{waitUntil:'domcontentloaded'});
  await page.evaluate(connect,{role,slot,format});
  await wait(page,()=>qa.failed || qa.welcome);
  const w=await page.evaluate(()=>qa.welcome);
  check(w?.format?.ops===format.ops && w.format.mrc===format.mrc && w.format.bots===format.bots);
  if (role==='watch') check(w.role==='spectator' && w.seat===null && w.slot===null);
  if (role==='join') check(w.role==='guest' && w.slot===slot);
  if (role==='host') check(w.role==='host' && w.slot===0 && w.seat==='OPS-0');
  return page;
}

function pathsReady(host,relaySlots) {
  return wait(host,slots=>{
    const peers=qa.network().peers;
    return peers?.length===9 && peers.every(p=>p.peerRoute===(slots.includes(p.slot)?'Sites':'Direct'));
  },relaySlots);
}

async function verifyLinks(players,relaySlots) {
  const host=players[0];
  const rows=await Promise.all(players.map(page=>page.evaluate(()=>{
    const {route,inputP95Ms,probes,missedProbes,relayRequests}=qa.network();
    return {route,inputP95Ms,probes,missedProbes,relayRequests,failed:qa.failed,
      ...qa.welcome,ack:qa.state.ack,tick:qa.state.tick,humans:qa.state.players.filter(p=>p.human).length};
  })));
  check(new Set(rows.map(r=>r.seat)).size===10);
  const {peers,lobby}=await host.evaluate(()=>({peers:qa.network().peers,lobby:qa.lobby.players}));
  check(peers.length===9 && lobby.length===10);
  for (const r of rows) {
    check(!r.failed && r.humans===10 && r.ack>60 && Number.isFinite(r.inputP95Ms));
    check(lobby.some(p=>p.slot===r.slot && p.connected && p.seat===r.seat));
    check(Math.abs(r.tick-rows[0].tick)<60);
    if (r.slot===0) continue;
    const path=relaySlots.includes(r.slot)?'Sites':'Direct';
    check(peers.find(p=>p.slot===r.slot)?.peerRoute===path && r.route===path);
    check(path==='Direct'?r.probes>r.missedProbes:r.relayRequests>5);
  }
  const direct=rows.filter(r=>r.route==='Direct');
  const timing=await host.evaluate(()=>({serverHz:qa.state.serverHz,stepP99Ms:qa.state.stepP99Ms}));
  const relay=rows.filter(r=>r.route==='Sites');
  const worst=list=>list.length?Math.max(...list.map(r=>r.inputP95Ms)):undefined;
  return {...timing,direct:direct.length,slowestDirectP95Ms:worst(direct),relayP95Ms:worst(relay)};
}

// The Phase 12 profile uses the same isolated players, admission checks,
// fallback, bot takeover, spectator and teardown as the loopback test.
export async function runScale({delay=Number(process.env.CHOKEPOINT_ONE_WAY_MS||0),
  jitter=0,seed=11,initPage,onDirect,onMixed,relayOnly=false,relaySlots=[]}={}) {
  const initialSlots=relayOnly?[1,2,3,4,5,6,7,8,9]:relaySlots;
  const resumedSlots=relayOnly?initialSlots:[...initialSlots,returning];
  check(Number.isInteger(delay) && delay>=0 && delay<=150);
  const preview=new URL(previewOrigin());
  let origin=preview.origin,proxy;
  let players=[];
  let stage='launch',pageErrors=0,host;
  const browser=await chromium.launch({
    ...(process.env.CHROME_EXECUTABLE ? {executablePath:process.env.CHROME_EXECUTABLE} :
      {channel:process.env.CHROME_CHANNEL||'chrome'}),
    args:['--no-proxy-server'],
  });
  try {
    if(delay){
      proxy=await startWireProxy({port:preview.port,delay,jitter,seed});
      origin=proxy.origin;
    }
    stage='host creation';
    const open=(...args)=>admit({browser,origin,delay,initPage,onError:()=>pageErrors++},...args);
    host=await open('host');
    const {room,invites}=await host.evaluate(()=>qa.tickets);
    check(invites.length===9 && new Set(invites.map(i=>i.invite)).size===9);
    invites.sort((a,b)=>a.slot-b.slot);
    check(invites.every((i,index)=>i.slot===index+1 && i.expiresInMs>0));
    stage='nine private invitations';
    players=[host,...await Promise.all(invites.map(i=>open('join',room,i)))];
    stage='read-only observer';
    await send(host,{type:'inviteSpectator'});
    await wait(host,()=>qa.spectator?.status==='invited');
    const viewer=await open('watch',room,await host.evaluate(()=>qa.spectator));
    const all=[...players,viewer];
    await ready(viewer);
    await wait(viewer,()=>qa.readOnly);
    stage='ready votes';
    await Promise.all(players.slice(0,9).map(ready));
    await wait(host,()=>qa.lobby?.players.filter(p=>p.connected && p.ready).length===9);
    check(await host.evaluate(()=>qa.lobby.stage==='setup' && qa.state.status==='waiting'));
    await ready(players[9]);
    stage='match start';
    await Promise.all(all.map(page=>wait(page,()=>qa.state?.status==='playing' && qa.state.phase==='live')));
    stage='initial routes';
    await pathsReady(host,initialSlots);
    stage='ten moving shooters';
    // The host counts outgoing data-channel payloads to player slots only.
    // These are application bytes, excluding the viewer and protocol overhead.
    const measure=()=>host.evaluate(()=>({bytes:qa.network().directBytes,ms:performance.now()}));
    const before=await measure();
    await Promise.all(players.map(page=>page.evaluate(()=>qa.play())));
    await Promise.all(players.map(page=>wait(page,()=>qa.moved && qa.fired && qa.state.ack>=300)));
    const after=await measure();
    const initial=await verifyLinks(players,initialSlots);
    if(relayOnly)check(after.bytes===0);
    else {
      initial.hostBytesPerSecond=Math.round(1000*(after.bytes-before.bytes)/(after.ms-before.ms));
      check(initial.hostBytesPerSecond>0);
    }
    check(await viewer.evaluate(()=>qa.state.players.every(p=>p.human && p.observation) && qa.state.ack===undefined));
    const context={host,viewer,players,wait,proxy,step:label=>{stage=label}};
    const recovery=relayOnly?undefined:await onDirect?.(context);
    stage='bot takeover';
    const guest=players[returning];
    await guest.evaluate(()=>qa.disconnect());
    await wait(host,slot=>{
      const p=qa.lobby.players.find(p=>p.slot===slot);
      return !p.connected && p.reserveMs>0 && qa.state.players.find(a=>a.id===p.seat)?.human===false &&
        qa.state.players.filter(p=>p.human).length===9;
    },returning);
    const tick=await host.evaluate(()=>qa.state.tick);
    await wait(viewer,t=>qa.state.tick>t+30 && qa.state.players.filter(p=>p.human).length===9,tick);
    stage='resume without WebRTC';
    await guest.evaluate(()=>qa.resume());
    await wait(guest,slot=>qa.restored && qa.welcome.slot===slot && qa.state?.status==='playing',returning);
    await guest.evaluate(()=>qa.play());
    await wait(guest,()=>qa.moved && qa.fired && qa.state.ack>=180);
    stage=relayOnly?'all Sites after return':'mixed direct and Sites relay';
    await pathsReady(host,resumedSlots);
    const mixed=await verifyLinks(players,resumedSlots);
    check(await viewer.evaluate(t=>!qa.failed && qa.state.tick>t+90 && qa.state.players.every(p=>p.human),tick));
    const soak=await onMixed?.(context);
    stage='host cancellation';
    await send(host,{type:'cancel'});
    await Promise.all(all.map(page=>wait(page,()=>qa.closed?.reason==='cancelled')));
    check(pageErrors===0);
    const readings=relayOnly?{relay:initial,afterReturn:mixed}:{direct:initial,mixed,recovery};
    return {oneWayMs:delay,players:10,spectators:1,...readings,soak,botTakeover:true,resumed:true,cancelled:all.length};
  } catch (error) {
    const diagnostics=await Promise.all(players.map(page=>page.evaluate(()=>{
      const d=qa.network();
      return {slot:qa.welcome?.slot,direct:d.route==='Direct',probes:d.probes,ack:qa.state?.ack,
        directPeers:d.peers?.filter(p=>p.peerRoute==='Direct').length,peers:d.peers?.length,
        failures:d.relayFailures,drops:d.directDrops,failed:qa.failed,moved:qa.moved,fired:qa.fired,
        cancelled:qa.closed?.reason==='cancelled'};
    }).catch(()=>null)));
    if (diagnostics.length) console.error(JSON.stringify(diagnostics));
    // Browser exceptions may contain a complete invitation. Report no raw messages.
    const line=error.stack?.match(/phase1[12]\.mjs:\d+/)?.[0]||'browser';
    throw Error('Frimas scale test failed during '+stage+' at '+line+' (page errors '+pageErrors+')');
  } finally {
    if (host) {
      await host.evaluate(()=>{if(window.qa && !qa.closed)qa.send({type:'cancel'})}).catch(()=>{});
      await sleep(2700); // Give the host time to retire its temporary mailboxes.
    }
    await browser.close();
    proxy?.close();
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await runScale()));
