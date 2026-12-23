// Local Sites preview only. Fresh Chrome profiles, no captured UI or wire data.
import {ok as check} from 'node:assert/strict';
import {chromium,devices} from 'playwright';
import {previewOrigin} from './preview-proxy.mjs';

const origin=previewOrigin(); // CHOKEPOINT_PREVIEW_PORT selects a local release.
const navigation={waitUntil:'domcontentloaded',timeout:90000};
const browser=await chromium.launch({
  ...(process.env.CHROME_EXECUTABLE ? {executablePath:process.env.CHROME_EXECUTABLE} :
    {channel:process.env.CHROME_CHANNEL || 'chrome'}),
  args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
});
let host,stage='open',errors=0,terminated=false;

async function open(mobile=false) {
  const page=await browser.newPage(mobile ?
    {...devices['Pixel 5'],locale:'fr-CA',deviceScaleFactor:1} :
    {locale:'en-US',viewport:{width:1100,height:670}});
  page.setDefaultTimeout(15000);
  page.on('pageerror',()=>errors++);
  await page.context().route(url=>['http:','https:'].includes(url.protocol) &&
    url.origin!==origin,route=>route.abort());
  return page;
}

async function invitation(id,path) {
  const field=host.locator(id);
  await field.waitFor({state:'visible',timeout:90000});
  const url=new URL(await field.inputValue());
  check(url.origin===origin && !url.search && !url.username && !url.password);
  check(url.pathname.startsWith('/'+path+'/coop/') && /^#[\w-]{43}$/.test(url.hash));
  return url;
}

async function ready(page,role,seat) {
  await page.waitForFunction(()=>['playing','error','closed','ended'].includes(window.__localMatch?.connection),
    null,{timeout:90000});
  const info=await page.evaluate(()=>{
    const {role,seat,tick,seq,room,state,connection}=window.__localMatch;
    return {role,seat,tick,seq,room,connection,hash:!!location.hash,
      humans:state?.players.filter(p=>p.human).length,count:state?.players.length,
      loadouts:state?.players.filter(p=>p.observation).length};
  });
  check(info.connection==='playing' && info.role===role && info.seat===seat && !info.hash);
  check(info.humans===2 && info.count===10 && info.room);
  return info;
}

async function flight(page) {
  const controls=page.locator('.local-spectator');
  await controls.locator('[data-spec=stats]').tap();
  await page.locator('#cp-local .cp-match-scoreboard').waitFor();
  check(await page.locator('#cp-local .cp-match-scoreboard tr').count()===12);
  await controls.locator('[data-spec=stats]').tap();
  await controls.locator('[data-spec=mode]').selectOption('ghost');
  const button=controls.locator('[data-spec=forward]');
  await button.waitFor({state:'visible'});
  const {x,y,width,height}=await button.boundingBox();
  const session=await page.context().newCDPSession(page);
  const pose=await page.evaluate(()=>window.__spectator.state().pose);
  try {
    await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:x+width/2,y:y+height/2}]});
    await page.waitForFunction(initial=>{
      const {pose}=window.__spectator.state();
      return Math.hypot(pose.x-initial.x,pose.y-initial.y,pose.z-initial.z)>.1;
    },pose,{timeout:8000});
  } finally {
    await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await session.detach();
  }
  // This is the actual monotonically increasing controller input sequence.
  // A neutral observer must never transmit player controls, including fire.
  await page.keyboard.press('Enter');
  check(await page.evaluate(()=>window.__localMatch.seq===0 && window.__localMatch.seat===null));
}

async function cancel() {
  const state=await host.evaluate(()=>window.__localMatch?.connection);
  const button=host.locator('#cancel-private');
  if (state==='playing') {
    if (!await button.isVisible()) await host.keyboard.press('i');
    await button.click({timeout:4000});
  }
  if (state==='playing' || state==='waiting') await button.click({timeout:4000});
}

try {
  host=await open();
  const guest=await open(),viewer=await open(true);
  check(new Set([host.context(),guest.context(),viewer.context()]).size===3);
  stage='co-op lobby';
  await host.goto(origin+'/',navigation);
  const start=host.locator('#start');
  await start.waitFor();
  check(await host.locator('input[name=teams][value=coop]').isChecked());
  await start.click();
  stage='player invitation';
  const link=await invitation('#invite-link','invite');
  await guest.goto(link.href,navigation);
  stage='player readiness';
  await guest.locator('#room-ready').waitFor({timeout:90000});
  for (const page of [host,guest]) {
    await page.locator('#room-ready[aria-pressed="false"]').click();
    await page.locator('#room-ready[aria-pressed="true"]').waitFor();
  }
  const local=await ready(host,'host','OPS-0');
  const other=await ready(guest,'guest','OPS-1');
  check(local.room===other.room);
  stage='spectator invitation';
  await host.keyboard.press('i');
  await host.locator('#invite-spectator').click();
  const watch=await invitation('#spectator-link','watch');
  check(watch.hash!==link.hash && watch.pathname.endsWith('/'+local.room));
  await viewer.goto(watch.href,navigation);
  const first=await ready(viewer,'spectator',null);
  check(first.room===local.room && first.seq===0 && first.loadouts===10);
  stage='touch scoreboard and free flight';
  await flight(viewer);
  stage='spectator reload';
  const prior=await viewer.evaluate(()=>window.__localMatch.tick);
  await viewer.reload(navigation);
  const resumed=await ready(viewer,'spectator',null);
  check(resumed.room===local.room && resumed.tick>prior && resumed.seq===0 && resumed.loadouts===10);
  for (const id of ['#room-ready','#room-team','#room-name','#invite-link','#cancel-private'])
    check(await viewer.locator(id).isHidden());
  await flight(viewer);
  stage='spectator revocation';
  const before=await viewer.evaluate(()=>window.__localMatch.tick);
  await host.locator('#revoke-spectator').click();
  await viewer.waitForFunction(()=>window.__localMatch.connection==='closed');
  check(await viewer.evaluate(()=>window.__localMatch.seq===0));
  await Promise.all([host,guest].map(p=>p.waitForFunction(tick=>
    window.__localMatch.connection==='playing' && window.__localMatch.tick>tick+10,before)));
  stage='used player link in a fresh profile';
  // The viewer has no player session storage. Explicit rejection from
  // the relay plus a seatless client verifies a consumed player invitation.
  let denied=false;
  viewer.on('response',r=>{
    if (r.url()===origin+'/wire' && r.status()===403) denied=true;
  });
  await viewer.goto(link.href,navigation);
  await viewer.waitForFunction(()=>['playing','error','closed'].includes(window.__localMatch?.connection),
    null,{timeout:90000});
  check(denied && await viewer.evaluate(()=>window.__localMatch.connection==='error' &&
    !window.__localMatch.seat && !location.hash));
  const active=await ready(guest,'guest','OPS-1');
  check(active.room===local.room && active.tick>before);
  stage='host cancellation';
  await cancel();
  await guest.waitForFunction(()=>window.__localMatch.connection==='closed');
  terminated=true;
  check(errors===0);
  console.log('Local Sites co-op passed. Three independent profiles, eight bots, two-team mobile scoreboard, touch free flight, zero player inputs from viewer, viewer reload and revocation, used player link denied, host cancellation.');
} catch (e) {
  // Navigation failures can include invitation links. Emit only static labels.
  throw Error('Spectator check failed at '+stage+' ('+(e.stack?.match(/spectator\.mjs:\d+/)?.[0]||'browser')+', page errors '+errors+')');
} finally {
  if (host && !terminated) await cancel().catch(()=>{});
  await browser.close();
}
