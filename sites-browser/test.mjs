// Run the bundled program in a real, isolated Chrome worker. Credentials
// stay in page memory and are never included in failures, output or URLs.
import {createServer} from 'node:http';
import {once} from 'node:events';
import {chromium} from 'playwright';
import {buildBrowserHost} from './build.mjs';
import {DEFUSAL_MAPS,RESCUE_MAPS} from '../src/game.mjs';

const {code,gameBuild,protocol}=await buildBrowserHost();
const http=createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store');
  if (req.url==='/worker.js') {
    res.setHeader('Content-Type','text/javascript');
    res.end(code);
  } else if (req.url==='/') {
    res.setHeader('Content-Type','text/html');
    res.end('<!doctype html><title>Frimas isolated worker test</title>');
  } else res.writeHead(404).end();
});
http.listen(0,'127.0.0.1');
await once(http,'listening');
let browser;
try {
  browser=await chromium.launch(process.env.CHROME_EXECUTABLE?
    {executablePath:process.env.CHROME_EXECUTABLE}:{channel:process.env.CHROME_CHANNEL||'chrome'});
  const page=await browser.newPage();
  await page.goto('http://127.0.0.1:'+http.address().port);
  const summary=await page.evaluate(async ({build,protocol,maps,rescueMaps})=>{
    let failure,ready=false;
    const worker=new Worker('/worker.js');
    const peers=new Map();
    worker.onerror=e=>{ failure=e.message+' at worker line '+e.lineno; };
    worker.onmessage=({data})=>{
      if (data.type==='ready') { ready=true; return; }
      const peer=peers.get(data.id);
      if (data.type==='close') peer.transportClosed=true;
      if (data.type==='message') {
        const p=data.packet;
        peer[p.type]=p;
        if (p.type==='state' && p.probe) send(data.id,{type:'pong',id:p.probe});
      }
    };
    function check(assertion,reason) {
      if (!assertion) throw Error(reason);
    }
    async function wait(condition,reason) {
      const start=performance.now();
      while (!condition()) {
        if (failure) throw Error(failure);
        check(performance.now()-start<15000,reason);
        await new Promise(resolve=>setTimeout(resolve,15));
      }
    }
    function send(id,packet) { worker.postMessage({type:'message',id,packet}); }
    function open(id,role,packet) {
      const record={};
      peers.set(id,record);
      worker.postMessage({type:'open',id,role,slot:packet.slot});
      send(id,{protocol,build,...packet});
      return record;
    }
    function drop(id) { worker.postMessage({type:'close',id}); }
    async function deny(id,role,packet,code) {
      const attempt=open(id,role,packet);
      await wait(()=>attempt.transportClosed,'denied channel failed to close');
      check(!attempt.welcome && attempt.error?.code===code,'incorrect rejection on '+id);
    }
    try {
      await wait(()=>ready,'worker readiness');
      await deny('intruder','guest',{type:'create',mode:'coop'},'forbidden');
      await deny('no-bomb','host',{type:'create',mode:'coop',mapId:'marquee'},'invalidJoin');
      await deny('no-hostages','host',{type:'create',mode:'coop',mapId:'chasm',variant:'hostage'},'invalidJoin');
      for (const mapId of maps) {
        const host=open(mapId,'host',{type:'create',mode:'versus',mapId,lobby:true,
          format:{ops:1,mrc:1,bots:false}});
        await wait(()=>host.welcome && host.lobby,'custom map host '+mapId);
        const {room,invites}=host.welcome;
        const join={type:'join',room,slot:1,invite:invites[0].invite};
        await deny(mapId+'-wrong','guest',join,'invalidInvite');
        const guest=open(mapId+'-guest','guest',{...join,mapId});
        await wait(()=>guest.welcome && guest.state,'custom map guest '+mapId);
        check(host.welcome.mapId===mapId && guest.welcome.mapId===mapId,'map selection '+mapId);
        send(mapId,{type:'cancel'});
        await wait(()=>host.transportClosed && guest.transportClosed,'close '+mapId);
      }
      for (const mapId of rescueMaps) {
        const id=mapId+'-rescue';
        const mission={mapId,variant:'hostage'};
        const host=open(id,'host',{type:'create',mode:'coop',...mission});
        await wait(()=>host.welcome && host.state,'rescue host '+mapId);
        const {room,invite}=host.welcome;
        const join={type:'join',room,invite,mapId};
        await deny(id+'-wrong','guest',join,mapId==='frontenac' || maps.includes(mapId) ? 'invalidInvite' : 'invalidJoin');
        const guest=open(id+'-guest','guest',{...join,...mission});
        await wait(()=>guest.welcome && guest.state,'rescue guest '+mapId);
        check(guest.welcome.variant==='hostage' && guest.state.objective.hostages.length>=2,'rescue roster '+mapId);
        if (mapId==='frontenac' || mapId==='sugar-shack') {
          const {castSeed,hostages}=host.state.objective;
          const remote=guest.state.objective;
          check(castSeed===(castSeed>>>0) && remote.castSeed===castSeed,'shared cast seed '+mapId);
          check(hostages.length===4 && new Set(hostages.map(h=>h.skin)).size===4,'distinct civilians '+mapId);
          check(remote.hostages.length===hostages.length && hostages.every(({id,skin},i)=>
            skin && remote.hostages[i].id===id && remote.hostages[i].skin===skin),'shared rescue cast '+mapId);
        }
        send(id,{type:'cancel'});
        await wait(()=>host.transportClosed && guest.transportClosed,'close rescue '+mapId);
      }
      const owner=open('a','host',{type:'create',mode:'coop'});
      await wait(()=>owner.welcome && owner.state?.status==='waiting','host admission');
      const {room,invite,token}=owner.welcome;
      check(/^[\w-]{43}$/.test(invite),'invite encoding');
      const join={type:'join',room,invite};
      await deny('stale','guest',{...join,build:'outdated'},'versionMismatch');
      await deny('wrong-role','spectator',join,'forbidden');
      const guest=open('b','guest',join);
      await wait(()=>guest.welcome && owner.state?.status==='playing','guest admission');
      check(guest.welcome.seat==='OPS-1' && owner.welcome.seat==='OPS-0','co-op seats');
      check(owner.state.players.length===10 && owner.state.players.filter(p=>p.human).length===2,'5v5');
      await deny('replay','guest',join,'invalidInvite');
      send('a',{type:'inviteSpectator'});
      await wait(()=>owner.spectator?.invite,'spectator invitation');
      const watcher=open('c','spectator',{type:'watch',room,invite:owner.spectator.invite});
      await wait(()=>watcher.welcome && watcher.state,'spectator admission');
      check(watcher.welcome.seat===null,'viewer claimed a seat');
      send('c',{type:'cancel'});
      send('b',{type:'input',seq:1,input:{buy:'ballistic_vest'}});
      await wait(()=>watcher.error?.code==='forbidden' && guest.state?.ack===1,'read-only viewer and guest input');
      check(guest.state.players.find(p=>p.id==='OPS-1').money===150,'purchase');
      const tick=guest.state.tick;
      drop('a');
      await wait(()=>guest.state.tick>tick+30 && guest.state.players.filter(p=>p.human).length===1,'bot takeover');
      const resume={type:'resume',room,token};
      await deny('other','guest',resume,'invalidToken');
      const restored=open('a2','host',resume);
      await wait(()=>restored.welcome && restored.state?.players.filter(p=>p.human).length===2,'host reconnect');
      check(restored.welcome.token!==token,'resume rotation');
      send('a2',{type:'revokeSpectator'});
      await wait(()=>watcher.transportClosed && watcher.closed?.reason==='revoked','spectator revocation');
      await wait(()=>guest.state.phase==='live','start of live round');
      const me=()=>guest.state.players.find(p=>p.id==='OPS-1');
      const prior=me().ammo[me().weapon].ammo;
      send('b',{type:'input',seq:2,input:{forward:1,fire:true}});
      await wait(()=>guest.state.ack===2 && me().speed>0 && me().ammo[me().weapon].ammo<prior,'move and fire');
      const result={build,protocol,tick:guest.state.tick,serverHz:guest.state.serverHz};
      const oldTick=guest.state.tick;
      drop('b');
      await wait(()=>restored.state.tick>oldTick+12 && restored.state.players.filter(p=>p.human).length===1,'guest handoff');
      const returned=open('b2','guest',{type:'resume',room,token:guest.welcome.token});
      await wait(()=>returned.welcome && returned.state?.players.filter(p=>p.human).length===2,'guest recovery');
      check(returned.welcome.token!==guest.welcome.token && returned.welcome.seat==='OPS-1','guest rotation');
      send('a2',{type:'cancel'});
      await wait(()=>returned.transportClosed && restored.transportClosed,'host cancellation');
      const home=open('d','host',{type:'create',mode:'versus',fairPlay:true,lobby:true,name:'Hôte'});
      await wait(()=>home.welcome,'versus admission');
      const away=open('e','guest',{type:'join',room:home.welcome.room,invite:home.welcome.invite});
      await wait(()=>away.state?.fairPlay && home.lobby?.players[1].connected,'private versus setup');
      check(away.welcome.seat==='MRC-1' && away.state.status==='waiting','both players must opt in');
      send('d',{type:'lobby',ready:true});
      await wait(()=>away.lobby.players[0].ready,'host readiness');
      send('e',{type:'lobby',team:'OPS',name:'  Ami! '});
      await wait(()=>home.lobby.players[0].seat==='MRC-0','guest side selection');
      check(home.lobby.players.every(p=>!p.ready) && home.lobby.players[1].name==='Ami','new team resets both votes');
      send('d',{type:'lobby',ready:true});
      send('e',{type:'lobby',ready:true});
      await wait(()=>away.lobby.stage==='countdown','countdown');
      drop('e');
      await wait(()=>home.lobby.stage==='setup' && !home.lobby.players[1].connected,'interrupted countdown');
      const opponent=open('e2','guest',{type:'resume',room:home.welcome.room,token:away.welcome.token});
      await wait(()=>opponent.welcome && opponent.lobby,'reconnect in lobby');
      check(opponent.welcome.seat==='OPS-1' && opponent.lobby.players[0].name==='Hôte','new team on reconnect');
      send('d',{type:'lobby',ready:true});
      send('e2',{type:'lobby',ready:true});
      await wait(()=>opponent.state?.status==='playing' && home.state?.status==='playing','private versus clock');
      check(opponent.state.players.some(p=>p.hidden && !p.position),'filtered rival');
      check(home.state.players.find(p=>p.id==='MRC-0').money===800,'human initial loadout');
      send('d',{type:'inviteSpectator'});
      await wait(()=>home.error?.code==='forbidden','filtered spectator block');
      send('d',{type:'cancel'});
      await wait(()=>home.transportClosed && opponent.transportClosed,'close filtered room');
      const captain=open('f','host',{type:'create',mode:'versus',lobby:true,format:{ops:5,mrc:5,bots:true}});
      await wait(()=>captain.welcome && captain.lobby,'custom setup');
      const customRoom=captain.welcome.room;
      const player=open('g','guest',{type:'join',room:customRoom,slot:9,
        invite:captain.welcome.invites.find(p=>p.slot===9).invite});
      await wait(()=>player.welcome && captain.lobby.players[9].connected,'last custom slot');
      send('f',{type:'inviteSpectator'});
      await wait(()=>captain.spectator?.invite,'custom spectator invitation');
      const viewer=open('h','spectator',{type:'watch',room:customRoom,invite:captain.spectator.invite});
      await wait(()=>viewer.welcome,'custom spectator');
      send('f',{type:'lobby',move:0,to:9});
      await wait(()=>player.lobby.players[9].seat==='OPS-0','swapped actor');
      check(player.welcome.inputReports && !viewer.welcome.inputReports && !captain.welcome.inputReports,
        'only guests are offered input sharing');
      const report={type:'inputHealth',match:1,p95Ms:89,stalls:1,late:3,overflow:0,routeChanges:2};
      send('g',report);
      const sample={type:'hostCheck',rtt:22,jitter:3,kbps:4500};
      send('h',{...sample,slot:3});
      send('g',{...sample,slot:0,role:'host',name:'spoofed'});
      send('f',{...sample,slot:9,rtt:44});
      await wait(()=>captain.hostChecks?.rows.length===2,'setup host check results');
      check(JSON.stringify(captain.hostChecks.rows)===JSON.stringify([
        {slot:0,rtt:44,jitter:3,kbps:4500},{slot:9,rtt:22,jitter:3,kbps:4500},
      ]),'custom readings follow invitation slots after an actor swap');
      check(!viewer.hostChecks && !player.hostChecks && !captain.lobby.players.some(p=>p.ready),
        'readings are host-only and independent of readiness');
      drop('g');
      await wait(()=>captain.hostChecks.rows.length===1 && !captain.lobby.players[9].connected,'remove departed check');
      check(captain.hostChecks.rows[0].slot===0,'only the host reading remains');
      send('f',{type:'lobby',ready:true});
      await wait(()=>captain.state?.status==='playing' && !captain.hostChecks.rows.length,'clear checks at launch');
      check(!captain.inputHealth,'ignore reports before the match');
      const g2=open('g2','guest',{type:'resume',room:customRoom,slot:9,token:player.welcome.token});
      await wait(()=>g2.welcome && g2.lobby.stage==='playing','resume after host check');
      send('f',report);
      send('h',{...report,slot:3});
      send('g2',{...report,match:5});
      send('g2',{type:'input',seq:1,input:{forward:1}});
      await wait(()=>g2.state?.ack===1,'input after untrusted reports');
      check(!captain.inputHealth,'reject observer, host and wrong-match reports');
      send('g2',{...report,slot:1,role:'host',name:'ignored',token:'private'});
      await wait(()=>captain.inputHealth,'accepted guest timings');
      const received=captain.inputHealth;
      check(received.slot===9 && received.p95Ms===89 && !received.name && !received.token && !received.role,
        'guest cannot select slot or forward raw fields');
      check(!viewer.inputHealth && !g2.inputHealth,'timings are for the host alone');
      send('g2',{...report,clear:true});
      await wait(()=>captain.inputHealth?.clear,'timing revocation bypasses cooldown');
      send('f',sample);
      send('h',{type:'leave'});
      await wait(()=>viewer.transportClosed && viewer.closed?.reason==='left' &&
        captain.spectator?.status==='off','spectator left custom match');
      await deny('old-viewer','spectator',{type:'resume',room:customRoom,token:viewer.welcome.token},'invalidToken');
      send('g2',{type:'leave'});
      await wait(()=>g2.transportClosed && g2.closed?.reason==='left' &&
        captain.lobby.players[9].reserveMs===0,'guest released custom slot');
      await deny('old-guest','guest',{type:'resume',room:customRoom,slot:9,token:g2.welcome.token},'invalidToken');
      send('f',{type:'invite',slot:9});
      await wait(()=>captain.invite?.slot===9,'guest replacement invitation');
      const g3=open('g3','guest',{type:'join',room:customRoom,slot:9,invite:captain.invite.invite});
      await wait(()=>g3.welcome && captain.lobby.players[9].connected,'immediate guest replacement');
      check(!captain.hostChecks.rows.length && !viewer.hostChecks,'checks disabled in play');
      return result;
    } finally { worker.terminate(); }
  },{build:gameBuild,protocol,rescueMaps:RESCUE_MAPS,maps:DEFUSAL_MAPS.filter(id=>id!=='frontenac')});
  console.log('Frimas worker passed co-op, reconnect, spectator, lobby countdown, filtered versus, private host checks, guest input sharing and voluntary exits',summary);
} finally {
  await browser?.close();
  http.close();
  http.closeAllConnections();
}
