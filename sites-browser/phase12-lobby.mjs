// Render a real 5v5 host while nine browser clients drive their own slots.
// The remote pages run the production transport without rendering nine maps.
import {ok as check} from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {previewOrigin} from './preview-proxy.mjs';
import {admit} from './phase11.mjs';

const origin=previewOrigin(),dir='output/playwright/phase12';
await mkdir(dir,{recursive:true});
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL||'chrome'});
const host=await browser.newPage({viewport:{width:1280,height:720},locale:'en-US'});
const names=['Laurentides','Vigie','Flocon','Vallée','Neige','Sapin','Hiver','Boreal','Fleuve'];
let errors=0,stage='launch';
const onError=()=>errors++;
host.on('pageerror',onError);
async function capture(name){
  await host.screenshot({path:dir+'/'+name+'.png',mask:[host.locator('#invite-link'),
    host.locator('#spectator-qr'),host.locator('#spectator-link')]});
  check(await host.evaluate(()=>{
    const notice=document.querySelector('.local-notice');
    return notice.scrollWidth<=notice.clientWidth+1;
  }));
}
async function guest(slot) {
  await host.selectOption('#invite-slot',String(slot));
  const url=new URL(await host.inputValue('#invite-link'));
  check(url.origin===origin && Number(url.searchParams.get('slot'))===slot);
  return {slot,room:url.pathname.split('/').at(-1),invite:url.hash.slice(1)};
}
const wait=(condition,arg,timeout=30000)=>host.waitForFunction(condition,arg,{timeout});
try {
  await host.goto(origin+'/?lang=en');
  await host.click('label:has(input[value=custom])');
  await host.fill('#host-name','Canot');
  await host.click('#start');
  await host.locator('#invite-link').waitFor({timeout:140000});
  stage='admission';
  const invites=[];
  for(let i=1;i<=9;i++)invites.push(await guest(i));
  const peers=await Promise.all(invites.map(inv=>admit({browser,origin,onError},'join',inv.room,inv)));
  await Promise.all(peers.map((page,i)=>page.evaluate(name=>qa.send({type:'lobby',name}),names[i])));
  stage='nine connection checks';
  await wait(()=>document.querySelectorAll('#room-roster .room-signal[data-health=good]').length===9 &&
    document.querySelector('#room-check').dataset.health==='good');
  await peers[0].waitForFunction(()=>qa.links?.links?.length===9);
  check(await peers[0].evaluate(()=>qa.links.links.every(p=>
    Object.keys(p).sort().join(',')==='health,peerRoute,rttMs,slot')));
  check(await host.locator('#private-invite').isHidden());
  await Promise.all(peers.map(page=>page.evaluate(()=>qa.send({type:'lobby',ready:true}))));
  await wait(()=>document.querySelectorAll('#room-roster .confirmed').length===9);
  await capture('full-lobby');
  check(await host.evaluate(()=>{
    const box=document.querySelector('.local-notice');
    return box.scrollHeight<=box.clientHeight+1;
  }));
  stage='ten recommendations, stable ready state';
  await host.click('#room-compare');
  await host.click('#room-probe');
  await Promise.all(peers.map((page,i)=>page.evaluate(i=>qa.send({type:'hostCheck',rtt:30+i,jitter:8,kbps:8100+i}),i)));
  await wait(()=>document.querySelectorAll('#room-rank>div').length===10);
  check(await host.locator('#room-rank .preferred').count()===1);
  check(await host.locator('#room-roster .confirmed').count()===9);
  await host.locator('#room-evidence[data-state=direct]').waitFor({timeout:26000});
  await capture('ten-volunteers');
  check(await host.evaluate(()=>{
    const box=document.querySelector('.local-notice');
    return box.scrollHeight<=box.clientHeight+1;
  }));
  await host.click('#room-finish');
  stage='full roster swap';
  await host.click('#room-edits summary');
  await host.selectOption('#room-source','1');
  await host.selectOption('#room-target','2');
  await host.click('#room-move');
  await wait(()=>document.querySelectorAll('#room-roster .confirmed').length===0 &&
      document.querySelector('#room-roster [data-slot="1"]').dataset.team==='OPS');
  await host.click('#room-edits summary');
  await Promise.all(peers.map(page=>page.evaluate(()=>qa.send({type:'lobby',ready:true}))));
  await host.click('#room-ready');
  stage='match';
  await wait(()=>window.__localMatch?.state?.phase==='live' && window.__localMatch.connection==='playing');
  await Promise.all(peers.map(page=>page.evaluate(()=>{
    qa.seat=qa.lobby.players.find(p=>p.slot===qa.welcome.slot).seat;
    qa.play();
  })));
  await host.keyboard.down('w');
  await host.keyboard.press('Enter');
  await wait(()=>{
    const m=window.__localMatch,me=m.state.players.find(p=>p.id===m.seat);
    return me.magazine<12 && m.ack>0 && m.state.players.filter(p=>p.human).length===10;
  });
  await host.keyboard.up('w');
  await Promise.all(peers.map(page=>page.waitForFunction(()=>qa.fired && qa.moved && qa.state.ack>120)));
  await host.keyboard.down('Tab');
  stage='ten-player scoreboard';
  const board=host.locator('#cp-local .cp-match-scoreboard');
  await board.waitFor({timeout:5000});
  const scores=await board.innerText();
  check(names.every(n=>scores.includes(n)) && scores.includes('OPS 2') && scores.includes('MRC 1'));
  await capture('full-scoreboard');
  await host.keyboard.up('Tab');
  await host.keyboard.press('i');
  stage='host metrics';
  await wait(()=>document.querySelectorAll('#room-links>div').length===9);
  check(await host.locator('#room-links .no-inputs').count()===9);
  await Promise.all(peers.map(page=>page.evaluate(()=>{
    const r=qa.report();
    const sum=key=>r.routes.reduce((n,route)=>n+route[key],0);
    qa.send({type:'inputHealth',match:qa.lobby.match,p95Ms:qa.network().inputP95Ms,
      stalls:sum('stalls'),late:sum('late'),overflow:sum('overflow'),routeChanges:r.routeChanges});
  })));
  await wait(()=>document.querySelectorAll('#room-links .shared-inputs').length===9);
  await capture('full-health');
  check(await host.evaluate(()=>Array.from(document.querySelectorAll('#room-links .shared-inputs')).every(r=>
    r.childElementCount===6 && /\d+ ms/.test(r.firstElementChild.textContent))));
  await wait(()=>document.querySelectorAll('#room-links .no-inputs').length===9);
  check(await host.locator('#cp-local .cp-match-score').isHidden());
  check(await host.locator('#private-menu').isHidden());
  const reading=await host.evaluate(()=>{
    const m=window.__localMatch;
    return {direct:m.network.peers.filter(p=>p.peerRoute==='Direct').length,
      hz:m.state.serverHz,stepP99Ms:m.state.stepP99Ms,uploadBps:m.network.uploadBps};
  });
  check(reading.hz>55 && reading.direct===9 && reading.uploadBps>0);
  await host.click('#cancel-private');
  await host.click('#cancel-private');
  await Promise.all(peers.map(page=>page.waitForFunction(()=>qa.closed?.reason==='cancelled')));
  check(!errors);
  console.log('Rendered host and nine connected players passed.',reading);
}catch(e){
  // Browser failures may contain a secret. Keep the diagnostic anonymous.
  console.error({stage,errors,line:e.stack?.match(/phase12-lobby.mjs:\d+/)?.[0]});
  process.exitCode=1;
}finally{await browser.close()}
