// Rendered Frimas smoke test on a local Sites preview. Never log invite URLs.
import {ok as check} from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {previewOrigin} from './preview-proxy.mjs';
const origin=previewOrigin(), dir='output/playwright/phase11';
await mkdir(dir,{recursive:true});
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL || 'chrome'});
let stage='startup', errors=0;
async function open(width=1280,height=800) {
  const page=await browser.newPage({locale:'en-US',viewport:{width,height}});
  page.on('pageerror',()=>errors++);
  page.setDefaultTimeout(15000);
  return page;
}
async function capture(page,label) {
  await page.screenshot({path:dir+'/'+label+'.png',fullPage:true,
    mask:[page.locator('#invite-link'),page.locator('#spectator-qr'),page.locator('#spectator-link')]});
}
async function setup(page,x,y,fill=false,team='OPS',lang='en') {
  await page.goto(origin+'/?lang='+lang);
  for(const [name,value] of [['teams','custom'],['ops',x],['mrc',y]]) {
    await page.locator('label:has(>input[name='+name+'][value="'+value+'"])').click();
  }
  if(fill)await page.check('#fill');
  await page.selectOption('#host-team',team);
  await page.fill('#host-name','Canot');
  const link=new URL(await page.locator('#start').evaluate(a=>a.href));
  check(link.searchParams.get('size')===x+'v'+y && link.searchParams.has('fill')===fill);
  check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
}
async function create(page,x,y,fill,team) {
  stage='setup '+x+'v'+y;
  await setup(page,x,y,fill,team);
  if(x===5)await capture(page,'launcher');
  await page.click('#start');
  stage='lobby '+x+'v'+y;
  await page.waitForFunction(()=>document.querySelector('#invite-link')?.value,null,{timeout:150000});
  check(await page.locator('#invite-slot option').count()===x+y-1);
  check(await page.locator('#room-roster>div').count()===x+y);
  check(await page.locator('#room-team').inputValue()===team);
  check(await page.locator('#room-team').isDisabled());
  await capture(page,'lobby-'+x+'v'+y);
}
async function invitation(page,slot) {
  await page.selectOption('#invite-slot',String(slot));
  const link=await page.inputValue('#invite-link'), url=new URL(link);
  check(url.origin===origin && url.searchParams.get('slot')===String(slot) && url.hash.length===44);
  return link;
}
async function state(page,n,h,seat) {
  await page.waitForFunction(({n,h,seat})=>{
    const m=window.__localMatch;
    return m?.connection==='playing' && m.seat===seat && m.state?.players.length===n &&
      m.state.players.filter(p=>p.human).length===h;
  },{n,h,seat},{timeout:65000});
  check(await page.evaluate(()=>!location.hash));
}
async function end(host) {
  if(!await host.isVisible('#cancel-private'))await host.keyboard.press('i');
  await host.click('#cancel-private');
  if(await host.evaluate(()=>window.__localMatch?.connection==='playing'))await host.click('#cancel-private');
  await host.waitForFunction(()=>!['waiting','playing'].includes(window.__localMatch.connection));
}
async function shoot(page,key) {
  await page.waitForFunction(()=>window.__localMatch.state.phase==='live',null,{timeout:45000});
  const before=await page.evaluate(()=>{
    const {seat,state,ack}=window.__localMatch,p=state.players.find(p=>p.id===seat);
    return {ack,pos:p.position,weapon:p.weapon,ammo:p.ammo[p.weapon].ammo};
  });
  await page.keyboard.down(key);
  try{
    await page.keyboard.press('Enter');
    await page.waitForFunction(({ack,pos,weapon,ammo})=>{
      const m=window.__localMatch,p=m.state.players.find(p=>p.id===m.seat);
      return m.ack>ack && p.ammo[weapon]?.ammo<ammo && window.__G.spectator.target?.id===m.seat &&
        Math.hypot(p.position.x-pos.x,p.position.z-pos.z)>.1;
    },before);
  }finally{await page.keyboard.up(key)}
}
let host,guest;
try {
  stage='mobile';
  const mobile=await open(390,844);
  await setup(mobile,2,5,true,'MRC','fr');
  await capture(mobile,'mobile-fr');
  await mobile.close();
  host=await open();
  await create(host,5,5,false,'MRC');
  stage='unique links';
  const links=new Set();
  for(let i=1;i<=9;i++)links.add(await invitation(host,i));
  check(links.size===9);
  await host.click('#renew-invite');
  await host.waitForFunction(()=>document.querySelector('#invite-link').value);
  check(!links.has(await invitation(host,9)) && links.has(await invitation(host,1)));
  await end(host);
  console.log('5v5 · nine distinct links, rotated one, French mobile layout');
  await create(host,1,1,false,'OPS');
  stage='duel admission';
  guest=await open();
  await guest.goto(await invitation(host,1),{waitUntil:'domcontentloaded'});
  await guest.locator('#room-ready').waitFor({timeout:150000});
  await guest.fill('#room-name','Flocon');
  await guest.locator('#room-name').blur();
  await host.locator('#room-roster').filter({hasText:'Flocon'}).waitFor();
  check(await host.locator('#invite-slot option').count()===0);
  await host.click('#room-ready');
  await guest.click('#room-ready');
  stage='duel countdown';
  await Promise.all([state(host,2,2,'OPS-0'),state(guest,2,2,'MRC-0')]);
  stage='duel inputs';
  await Promise.all([shoot(host,'w'),shoot(guest,'w')]);
  stage='duel presentation';
  await host.keyboard.down('Tab');
  await host.locator('.cp-match-scoreboard').filter({hasText:'Flocon'}).waitFor();
  await capture(host,'duel-scoreboard');
  await capture(guest,'duel-guest');
  await host.keyboard.up('Tab');
  await guest.waitForFunction(()=>window.__localMatch.network.route==='Direct');
  for(const page of [host,guest]){
    check(await page.evaluate(()=>{
      const ids=window.__localMatch.state.players.map(p=>p.id);
      return Object.entries(window.__G.matchRounds.diagnostics().actors.poses).every(([id,p])=>!p.visible || ids.includes(id));
    }));
  }
  stage='duel reconnect';
  await guest.reload({waitUntil:'domcontentloaded'});
  await Promise.all([state(guest,2,2,'MRC-0'),state(host,2,2,'OPS-0')]);
  await end(host);
  await guest.close();
  console.log('1v1 · Direct, both players moved and fired, scoreboard, poses, reload');
  await create(host,1,5,true,'OPS');
  stage='1v5 bot start';
  const last=await invitation(host,5);
  await host.click('#room-ready');
  await state(host,6,1,'OPS-0');
  stage='1v5 drop-in';
  guest=await open();
  await guest.goto(last,{waitUntil:'domcontentloaded'});
  await Promise.all([state(guest,6,2,'MRC-4'),state(host,6,2,'OPS-0')]);
  await host.keyboard.press('i');
  await host.locator('#invite-slot').waitFor();
  check(await host.locator('#invite-slot option').count()===4);
  await capture(host,'drop-in');
  await end(host);
  check(!errors);
  console.log('1v5 · started with five bots, joined seat MRC-4, four bots left');
} catch {
  const report=[];
  for(const page of [host,guest])if(page && !page.isClosed()){
    report.push(await page.evaluate(()=>{
      const m=window.__localMatch;
      return {connection:m?.connection,slot:m?.slot,seat:m?.seat,count:m?.state?.players?.length,
        route:m?.network?.route,phase:m?.state?.phase,options:document.querySelector('#invite-slot')?.length};
    }).catch(()=>({})));
  }
  console.error({stage,errors,report});
  process.exitCode=1;
} finally {await browser.close()}
