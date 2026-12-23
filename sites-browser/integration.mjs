// Local by default. CHOKEPOINT_URL must be the multiplayer site root.
//   node sites-browser/integration.mjs [--mode coop|versus]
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

const navigation={waitUntil:'domcontentloaded',timeout:120000};
const independent=(browser,options)=>browser.newContext(options);

async function lobby(page,origin,mode,lang) {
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
  const target=await start.evaluate(a=>({url:a.href,where:a.target}));
  const launch=new URL(target.url);
  check(!target.where || target.where==='_self');
  check(launch.origin===origin && launch.pathname==='/private/'+mode);
  check(launch.searchParams.get('lang')===lang);
  check((launch.searchParams.get('fair')==='1')===(mode==='versus'));
  await start.click();
}

async function ready(page,role,seat,status,mode) {
  await page.waitForFunction(expected=>{
    const m=window.__localMatch;
    return m && (['error','closed','ended'].includes(m.connection) ||
      (m.connection===expected && !!m.state));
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

async function play(browser,createContext,origin,mode) {
  const contexts=new Set();
  const lang=mode==='coop'?'en':'fr';
  const guestSeat=mode==='coop'?'OPS-1':'MRC-1';
  let stage='isolated contexts',errors=0,host,guest,done=false;
  async function open(role,locale) {
    const options={locale,viewport:{width:1280,height:720}};
    const context=await createContext(browser,options,{origin,role,mode});
    check(!contexts.has(context));
    contexts.add(context);
    if(process.env.CHOKEPOINT_RELAY_ONLY==='1')
      await context.addInitScript(()=>{globalThis.RTCPeerConnection=undefined});
    if(process.env.CHOKEPOINT_DIRECT==='1' && role==='guest')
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
    host=await open('host',lang==='en'?'en-US':'fr-CA');
    guest=await open('guest',lang==='en'?'fr-CA':'en-US');
    stage='lobby and language';
    await lobby(host,origin,mode,lang);
    stage='host creation';
    const waiting=await ready(host,'host','OPS-0','waiting',mode);
    const field=host.locator('#invite-link');
    await field.waitFor({state:'visible'});
    const invite=new URL(await field.inputValue());
    check(invite.origin===origin && !invite.username && !invite.password && !invite.search);
    check(invite.pathname==='/invite/'+mode+'/'+waiting.room && invite.hash.length>1);
    stage='guest admission';
    await guest.goto(invite.href,navigation);
    const [a,b]=await Promise.all([
      ready(host,'host','OPS-0','playing',mode),ready(guest,'guest',guestSeat,'playing',mode),
    ]);
    check(a.room===waiting.room && b.room===a.room && a.build===b.build);
    check(new URL(guest.url()).origin===origin && await field.isHidden());
    stage='two moving shooters';
    await Promise.all([exercise(host,'w'),exercise(guest,'d')]);
    stage='connection diagnostics';
    await guest.keyboard.press('F2');
    const expected=process.env.CHOKEPOINT_RELAY_ONLY==='1'?'Sites':process.env.CHOKEPOINT_DIRECT==='1'?'Direct':'Direct|Sites';
    const route=guest.locator('.local-network');
    await guest.waitForFunction(rx=>new RegExp(rx).test(document.querySelector('.local-network')?.textContent),expected,{timeout:15000});
    // Give the rolling RTT estimate time to settle after admission.
    await guest.waitForFunction(()=>window.__localMatch.tick>260);
    const path=(await route.textContent()).match(/(Direct|Sites)( · \d+ ms RTT)?/)[0];
    if(process.env.CHOKEPOINT_DIRECT==='1') {
      stage='direct connection loss and automatic fallback';
      const tick=await guest.evaluate(()=>{window.dropTestLink();return window.__localMatch.tick});
      await guest.waitForFunction(tick=>window.__localMatch.tick>tick+60 &&
        document.querySelector('.local-network').textContent.includes('Sites'),tick,{timeout:10000});
    }
    await guest.keyboard.press('F2');
    if(process.env.CHOKEPOINT_RELAY_ONLY==='1'){
      stage='interruption, bot substitution and seat recovery';
      const tick=await guest.evaluate(()=>window.__localMatch.tick);
      const lostAt=Date.now();
      await guest.context().setOffline(true);
      await host.waitForFunction(id=>window.__localMatch.state.players.some(p=>p.id===id&&!p.human),guestSeat,{timeout:14000});
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,15000-(Date.now()-lostAt))));
      await guest.context().setOffline(false);
      await guest.waitForFunction(({tick,guestSeat})=>{
        const m=window.__localMatch;
        return m.connection==='playing' && m.tick>tick+200 && m.state.players.some(p=>p.id===guestSeat&&p.human);
      },{tick,guestSeat},{timeout:35000});
      check((await ready(guest,'guest',guestSeat,'playing',mode)).room===a.room);
    }
    stage='guest reload and resume';
    const prior=await guest.evaluate(()=>window.__localMatch.tick);
    await guest.reload(navigation);
    const resumed=await ready(guest,'guest',guestSeat,'playing',mode);
    check(resumed.room===a.room && resumed.tick>prior && resumed.build===a.build);
    await host.waitForFunction(({seat,tick})=>{
      const m=window.__localMatch;
      return m.tick>tick && m.state.players.some(p=>p.id===seat && p.human) &&
        m.state.players.filter(p=>!p.human).length===8;
    },{seat:guestSeat,tick:prior});
    stage='host ends match';
    await endMatch(host);
    await Promise.all([host,guest].map(page=>page.waitForFunction(
      ()=>window.__localMatch?.connection==='closed',null,{timeout:15000})));
    done=true;
    stage='browser errors';
    check(errors===0);
    return {mode,lang,path,bots:8,shooters:2,guestResumed:true,closed:true};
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
  url=process.env.CHOKEPOINT_URL || 'http://127.0.0.1:19780/',
  modes=['coop','versus'],createContext=independent,
}={}) {
  let target;
  try { target=new URL(url); } catch { throw Error('Expected a valid site root'); }
  check(!target.username && !target.password && !target.search && !target.hash && target.pathname==='/');
  check(target.protocol==='https:' || (target.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(target.hostname)));
  check(Array.isArray(modes) && modes.length && modes.every(m=>['coop','versus'].includes(m)));
  const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
    {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'});
  try {
    const results=[];
    for (const mode of modes) results.push(await play(browser,createContext,target.origin,mode));
    return results;
  } finally { await browser.close(); }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {values:{mode}}=parseArgs({options:{mode:{type:'string'}}});
  for (const result of await runIntegration(mode?{modes:[mode]}:{}))
    console.log(result.mode,result.path,'passed lobby, two moving shooters, eight bots, guest reload and host cancellation');
}
