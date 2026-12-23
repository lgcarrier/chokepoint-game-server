// CHOKEPOINT_PREVIEW_PORT=19789 node sites-browser/phase15-direct.mjs
// Loopback only, actual Chrome data channels, no external ICE discovery.
// The guest can receive but cannot reply after the opening marker.
import {ok as check} from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {chromium} from 'playwright';
import {admit} from './phase11.mjs';
import {previewOrigin} from './preview-proxy.mjs';

const origin=previewOrigin(),blocked=3;
const browser=await chromium.launch({
  ...(process.env.CHROME_EXECUTABLE?{executablePath:process.env.CHROME_EXECUTABLE}:
    {channel:process.env.CHROME_CHANNEL||'chrome'}),
  args:['--no-proxy-server'],
});
const wait=(p,condition,arg)=>p.waitForFunction(condition,arg,{timeout:30000,polling:60});
let stage='opening',host,errors=0;
async function initPage(page,role,slot){
  if(role!=='join'||slot!==blocked)return;
  await page.addInitScript(()=>{
    const send=RTCDataChannel.prototype.send;
    const test=window.pathTest={blocking:true,echoes:0,confirmations:0};
    RTCDataChannel.prototype.send=function(packet){
      if(test.blocking && this.label==='frimas' && packet!=='?cp15'){
        if(packet==='!cp15')test.echoes++;
        if(packet==='+cp15')test.confirmations++;
        return;
      }
      return send.call(this,packet);
    };
  });
}
const open=(...args)=>admit({browser,origin,initPage,onError:()=>errors++},...args);
try {
  host=await open('host');
  const {room,invites}=await host.evaluate(()=>qa.tickets);
  const players=[host,...await Promise.all(invites.sort((a,b)=>a.slot-b.slot).map(i=>open('join',room,i)))];
  const guest=players[blocked];
  stage='one-way setup';
  await wait(guest,()=>pathTest.echoes>0 && pathTest.confirmations>0 && qa.network().directValidationFailures>0);
  await wait(host,slot=>{
    const links=qa.network().peers;
    return links?.length===9 && links.every(p=>p.slot===slot?
      p.peerRoute==='Sites' && p.directValidationFailures>0 && !p.directDrops :
      p.peerRoute==='Direct' && Number.isFinite(p.directVerifyMs));
  },blocked);
  stage='ten players ready';
  await Promise.all(players.map(p=>p.evaluate(()=>qa.send({type:'lobby',ready:true}))));
  await Promise.all(players.map(p=>wait(p,()=>qa.state?.status==='playing' && qa.state.phase==='live')));
  const begin=await guest.evaluate(()=>qa.network().relayRequests);
  stage='relayed action while reverse path is blocked';
  await Promise.all(players.map(p=>p.evaluate(()=>qa.play())));
  await Promise.all(players.map(p=>wait(p,()=>qa.fired && qa.moved && qa.state.ack>=80)));
  const before=await guest.evaluate(()=>{
    const d=qa.network();
    return {route:d.route,drops:d.directDrops,failed:d.directValidationFailures,
      seat:qa.seat,seq:qa.lastSent(),tick:qa.state.tick,requests:d.relayRequests};
  });
  check(before.route==='Sites' && before.failed>0 && !before.drops && before.requests>begin);
  stage='automatic verified recovery';
  await guest.evaluate(()=>{pathTest.blocking=false});
  await wait(guest,b=>{
    const d=qa.network();
    // A new attempt may already be gathering candidates when the block
    // clears. Require a verified attempt beyond the recorded failures.
    return d.route==='Direct' && d.directAttempts>b.failed && Number.isFinite(d.directVerifyMs) &&
      !d.directDrops && qa.state.ack>b.seq && qa.seat===b.seat && qa.state.tick>b.tick;
  },before);
  await wait(host,()=>{
    const links=qa.network().peers;
    return links?.length===9 && links.every(p=>p.peerRoute==='Direct' && !p.directDrops &&
      Number.isFinite(p.directVerifyMs) && p.probes>p.missedProbes);
  });
  stage='post-recovery acknowledgements';
  const seq=await guest.evaluate(()=>qa.lastSent());
  await wait(guest,n=>qa.state.ack>n+40 && qa.network().route==='Direct',seq);
  const recap=await guest.evaluate(()=>{
    const d=qa.network();
    return {attempts:d.directAttempts,validationFailures:d.directValidationFailures,
      verifyMs:d.directVerifyMs,directDrops:d.directDrops,ack:qa.state.ack};
  });
  check(await host.evaluate(()=>qa.lobby.players.every(p=>p.connected) && qa.state.players.every(p=>p.human)));
  check((await Promise.all(players.map(p=>p.evaluate(()=>{
    const raw=JSON.stringify(qa.network());
    return !/candidate:|a=ice-|v=0|invite|token|fingerprint|address|credential|https?:|ufrag|password/i.test(raw);
  })))).every(Boolean));
  stage='cancel and retire';
  await host.evaluate(()=>qa.send({type:'cancel'}));
  await Promise.all(players.map(p=>wait(p,()=>qa.closed?.reason==='cancelled')));
  check(!errors);
  console.log('One-way Direct setup stayed on Sites, firing and movement acknowledged, all nine Direct paths verified.',recap);
}catch(error){
  // Never print browser exceptions, credential-bearing URLs or SDP.
  console.error({stage,errors,line:error.stack?.match(/phase(?:11|15-direct)\.mjs:\d+/)?.[0]});
  process.exitCode=1;
}finally{
  if(host){
    await host.evaluate(()=>{if(window.qa && !qa.closed)qa.send({type:'cancel'})}).catch(()=>{});
    await sleep(2700);
  }
  await browser.close();
}
