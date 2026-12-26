// Two fully rendered clients on a local preview. Never log or trace invite links.
import {ok as check} from 'node:assert/strict';
import {mkdir,readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {previewOrigin} from './preview-proxy.mjs';

const origin=previewOrigin(), dir='output/playwright/phase12';
await mkdir(dir,{recursive:true});
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL||'chrome'});
let stage='start', errors=0,host,guest;
async function open(){
  const page=await browser.newPage({locale:'en-US',viewport:{width:1280,height:800}});
  page.setDefaultTimeout(19000);
  page.on('pageerror',()=>errors++);
  return page;
}
async function capture(page,label){
  await page.screenshot({path:dir+'/'+label+'.png',mask:[
    page.locator('#invite-link'),page.locator('#spectator-qr'),page.locator('#spectator-link')]});
  check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
    document.querySelector('.local-notice').scrollWidth<=document.querySelector('.local-notice').clientWidth+1));
}
async function seat(page,id,connection='waiting'){
  await page.waitForFunction(({id,connection})=>{
    const m=window.__localMatch;
    return m?.seat===id && m.connection===connection && m.state?.players.some(p=>p.id===id && p.human);
  },{id,connection},{timeout:110000});
}
async function invitation(slot){
  await host.selectOption('#invite-slot',String(slot));
  await host.waitForFunction(n=>{
    const value=document.querySelector('#invite-link').value;
    return value && new URL(value).searchParams.get('slot')===String(n);
  },slot);
  const value=await host.inputValue('#invite-link');
  check(new URL(value).origin===origin);
  return value;
}
async function join(link){
  const page=await open();
  await page.goto(link,{waitUntil:'domcontentloaded'});
  return page;
}
async function transfer(a,b){
  await host.selectOption('#room-source',String(a));
  await host.selectOption('#room-target',String(b));
  await host.click('#room-move');
}
try{
  host=await open();
  await host.goto(origin+'/?lang=fr');
  await host.click('label:has(input[value=custom])');
  await host.check('#fill');
  await host.fill('#host-name','Canot');
  await host.click('#start');
  stage='host setup';
  await host.locator('#invite-link').waitFor({timeout:135000});
  check(await host.locator('#room-roster>div').count()===10);
  // Isolate the clipboard. Do not place an invitation on the real machine.
  await host.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{}}}));
  await host.click('#copy-invite');
  await host.waitForFunction(()=>document.querySelector('#invite-slot').selectedOptions[0].text.includes('Lien copié'));
  await host.click('#next-invite');
  check(await host.inputValue('#invite-slot')==='2');
  const unused=await invitation(2);
  stage='join';
  guest=await join(await invitation(1));
  await seat(guest,'MRC-0');
  await guest.fill('#room-name','Flocon');
  await guest.locator('#room-name').blur();
  await host.locator('#room-roster').filter({hasText:'Flocon'}).waitFor();
  stage='connectivity';
  for(const p of [host,guest]){
    await p.locator('#room-check[data-health=good]').waitFor();
    await p.locator('[data-slot="1"] .room-signal').filter({hasText:/Direct.*ms/}).waitFor();
  }
  check(await guest.locator('#room-manager').isHidden());
  await capture(host,'host');
  stage='guest consent defaults off and does not follow a reload';
  check(await host.locator('#room-sharing').isHidden());
  check(!await guest.isChecked('#room-share-inputs'));
  await guest.check('#room-share-inputs');
  stage='two volunteers and one private recommendation';
  await guest.setViewportSize({width:390,height:844});
  for(const p of [host,guest]){
    await p.click('#room-compare');
    await p.click('#room-probe');
  }
  await host.locator('#room-rank .preferred').waitFor();
  await host.locator('#room-evidence[data-state=direct]').waitFor({timeout:24000});
  check(await guest.locator('#room-evidence').isHidden());
  check(await host.locator('#room-rank>div').count()===2);
  check((await host.innerText('#room-rank')).includes('Flocon'));
  check((await guest.innerText('#room-progress')).includes('Sent to host'));
  check(await guest.locator('#room-rank>div').count()===0);
  check(await guest.locator('#room-probe').isDisabled());
  check(await host.locator('#room-retry').isHidden());
  await capture(host,'compare-hosts');
  await host.click('#room-compare');
  await guest.waitForFunction(()=>{
    const b=document.querySelector('#room-ready'),box=b.closest('.local-notice').getBoundingClientRect();
    return b.getBoundingClientRect().bottom<=box.bottom+1;
  });
  await capture(guest,'compare-narrow');
  await guest.click('#room-compare');
  await capture(guest,'guest-narrow');
  await guest.setViewportSize({width:1200,height:780});
  stage='guest chooses an open seat';
  await host.click('#room-ready');
  await host.locator('#room-ready[aria-pressed=true]').waitFor();
  await guest.selectOption('#room-seat','2');
  await seat(guest,'OPS-1');
  await host.waitForFunction(()=>document.querySelector('#room-rank').textContent.includes('Flocon · OPS 2'));
  await host.locator('#room-ready[aria-pressed=false]').waitFor();
  check(await invitation(2)!==unused);
  stage='host swaps across teams';
  await host.click('#room-edits summary');
  await transfer(1,3);
  await seat(guest,'MRC-1');
  await transfer(0,1);
  await Promise.all([seat(host,'MRC-1'),seat(guest,'OPS-0')]);
  check(await guest.evaluate(()=>window.__localMatch.slot===1));
  await capture(host,'swap');
  stage='guest reload';
  await guest.reload({waitUntil:'domcontentloaded'});
  await seat(guest,'OPS-0');
  check(!await guest.isChecked('#room-share-inputs'));
  await guest.check('#room-share-inputs');
  await host.click('#room-ready');
  await guest.click('#room-ready');
  await Promise.all([seat(host,'MRC-1','playing'),seat(guest,'OPS-0','playing')]);
  stage='guest input report';
  await guest.keyboard.press('F6');
  const meter=guest.locator('.local-network');
  await meter.filter({hasText:/Input p95 since joining|Délai p95 depuis la connexion/})
    .filter({hasText:/Direct \d+ ms/}).filter({hasText:/Shift \+ F6|Maj \+ F6/}).waitFor();
  check(await meter.evaluate(node=>{
    const r=node.getBoundingClientRect();
    return r.top>=0 && r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight;
  }));
  await capture(guest,'guest-input');
  const saving=guest.waitForEvent('download');
  await guest.keyboard.press('Shift+F6');
  const saved=await saving;
  check(saved.suggestedFilename()==='frimas-input.json' && await meter.isVisible());
  const raw=await readFile(await saved.path(),'utf8');
  check(!/Canot|Flocon|invite|room|token|https?:|address|credential|secret|nickname|slot/i.test(raw));
  const inputs=JSON.parse(raw);
  const count=n=>Number.isSafeInteger(n) && n>=0;
  check(inputs.version===1 && inputs.stallMs===1000 && inputs.expiryMs===3000 &&
    count(inputs.elapsedSeconds) && count(inputs.routeChanges));
  check(inputs.routes.some(r=>r.route==='Direct' && r.acked>0));
  check(new Set(inputs.routes.map(r=>r.route)).size===inputs.routes.length);
  for(const r of inputs.routes){
    check(['Direct','Sites'].includes(r.route) &&
      [r.sent,r.acked,r.late,r.pending,r.overflow,r.stalls].every(count));
    check(r.sent===r.acked+r.late+r.pending+r.overflow);
    check(r.acked ? count(r.ackP50Ms) && count(r.ackP95Ms) &&
      r.ackP50Ms<=r.ackP95Ms && r.ackP95Ms<=inputs.expiryMs :
      r.ackP50Ms===null && r.ackP95Ms===null);
  }
  await guest.keyboard.press('F6');
  check(await meter.isHidden());
  stage='host health';
  await host.waitForFunction(()=>window.__localMatch.state.phase==='live' && window.__localMatch.network.uploadBps>0);
  await host.keyboard.press('F6');
  await host.locator('.local-network').filter({hasText:'Mbit/s'}).waitFor();
  await host.keyboard.press('F6');
  await host.keyboard.press('i');
  await host.locator('#room-links').filter({hasText:'Flocon'}).waitFor();
  await host.locator('#room-links .shared-inputs').filter({hasText:/\d+ ms/}).waitFor();
  await capture(host,'network');
  const download=host.waitForEvent('download');
  await host.click('#room-report');
  const body=await readFile(await (await download).path(),'utf8');
  check(!/Canot|Flocon|invite|token|room|https?:/.test(body));
  const report=JSON.parse(body);
  check(report.samples>0 && report.peakUploadBytesPerSec>0 && report.peers[0].slot===1);
  const peer=report.peers[0];
  check(peer.guestInput.p95Ms>0 && peer.guestInput.ageMs<6500 && peer.directAttempts>=1);
  check(peer.directSetupMs>=peer.directVerifyMs && peer.directVerifyMs>=0 && peer.directValidationFailures===0);
  check(!/candidate|address|nickname|credential|sdp|secret/i.test(body));
  stage='stats withdrawn during play';
  await guest.keyboard.press('F6');
  await meter.filter({hasText:/F8/}).waitFor();
  await guest.keyboard.press('F8');
  await host.locator('#room-links .no-inputs').waitFor();
  const withdrawn=host.waitForEvent('download');
  await host.click('#room-report');
  const clean=JSON.parse(await readFile(await (await withdrawn).path(),'utf8'));
  check(!('guestInput' in clean.peers[0]));
  await guest.keyboard.press('F8');
  await host.locator('#room-links .shared-inputs').waitFor();
  await guest.keyboard.press('F6');
  stage='release disconnected player';
  // Keep this tab's old sessionStorage to exercise a fresh invitation
  // after the host revokes the previous return credential.
  await guest.goto(origin+'/');
  await host.locator('#room-release').waitFor();
  await host.click('#room-release');
  check(await host.locator('#room-release').innerText()==='Confirmer la libération');
  await host.click('#room-release');
  await host.locator('#room-reserved').waitFor({state:'hidden'});
  stage='replacement';
  await guest.goto(await invitation(1),{waitUntil:'domcontentloaded'});
  await seat(guest,'OPS-0','playing');
  await host.waitForFunction(()=>window.__localMatch.state.players.filter(p=>p.human).length===2);
  await host.click('#cancel-private');
  await host.click('#cancel-private');
  await guest.waitForFunction(()=>window.__localMatch.connection!=='playing');
  check(!errors);
  console.log('Passed copy progress, same-tab reissue, FR host + EN guest, quality, narrow layout, moves, swap, reload, guest latency, host and guest report privacy, reservation release and replacement.');
}catch(err){
  console.error({stage,errors,line:err.stack?.match(/phase12-ui.mjs:\d+/)?.[0],
    clients:await Promise.all([host,guest].filter(p=>p&&!p.isClosed()).map(page=>page.evaluate(()=>{
      const m=window.__localMatch;
      return {slot:m?.slot,seat:m?.seat,route:m?.network?.route,phase:m?.connection,
        check:document.querySelector('#room-check')?.dataset.health};
    }).catch(()=>null)))});
  process.exitCode=1;
}finally{await browser.close()}
