// Exercise the built multiplayer Site with an in-memory local preview.
// Never print or capture the private links, storage contents or packets.
import assert from 'node:assert/strict';
import {chromium,devices} from 'playwright';
import {previewOrigin} from './preview-proxy.mjs';
import {mkdir} from 'node:fs/promises';

const origin=previewOrigin();
const out='output/playwright/menu';
await mkdir(out,{recursive:true});
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL||'chrome'});
let stage='load',errors=[];
async function open(touch=false) {
  const p=await browser.newPage(touch?{...devices['Pixel 5'],locale:'fr-CA',deviceScaleFactor:1}:
    {viewport:{width:1280,height:720},locale:'en-US'});
  p.setDefaultTimeout(18000);
  await p.context().route(url=>['http:','https:'].includes(url.protocol) && url.origin!==origin,route=>route.abort());
  p.on('pageerror',e=>errors.push(e.name));
  return p;
}
const button=(p,act)=>p.locator('#match-menu[open] [data-action="'+act+'"]');
const go=(p,url)=>p.goto(url,{waitUntil:'domcontentloaded',timeout:90000});
const playing=(p,role)=>p.waitForFunction(role=>window.__localMatch?.connection==='playing' &&
  __localMatch.role===role && !!__localMatch.state,role,{timeout:120000});
async function leave(p,mobile=false) {
  const choose=locator=>mobile?locator.tap():locator.click();
  await choose(button(p,'leave'));
  await choose(button(p,'confirm'));
  await p.locator('#start').waitFor();
  assert.equal(new URL(p.url()).pathname,'/');
  assert.ok(await p.evaluate(()=>!Object.keys(sessionStorage).some(k=>/^(chokepoint\.(seat|watch)|frimas\.channel)\./.test(k))));
}
async function capture(p,label){
  assert.ok(await p.locator('#private-panel').isHidden());
  await p.screenshot({path:out+'/'+label+'.png'});
}
try {
  const host=await open(),guest=await open(),watch=await open(true);
  stage='lobby';
  const relay=process.env.CHOKEPOINT_RELAY_ONLY==='1';
  const direct=process.env.CHOKEPOINT_DIRECT==='1';
  assert.ok(!(relay && direct));
  async function checkRoute(p) {
    if (direct) {
      try {
        await p.waitForFunction(()=>__localMatch.network.route==='Direct',null,{timeout:25000});
      } catch (error) {
        console.log('Direct path timeout',await p.evaluate(()=>{
          const {role,connection,network}=__localMatch;
          return {role,connection,route:network?.route,attempts:network?.directAttempts,drops:network?.directDrops,
            verificationFailures:network?.directValidationFailures};
        }));
        throw error;
      }
    }
    if (relay) assert.equal(await p.evaluate(()=>__localMatch.network.route),'Sites');
  }
  await go(host,origin+'/private/coop?lang=en'+(relay?'&relay=1':''));
  const field=host.locator('#invite-link');
  await field.waitFor({timeout:120000});
  await go(guest,await field.inputValue());
  await guest.locator('#room-ready').waitFor({timeout:120000});
  for (const page of [host,guest]) {
    await page.locator('#room-ready[aria-pressed=false]').click();
    await page.locator('#room-ready[aria-pressed=true]').waitFor();
  }
  await Promise.all([playing(host,'host'),playing(guest,'guest')]);
  stage='host keyboard navigation and invitation';
  await host.keyboard.press('Escape');
  await button(host,'resume').waitFor();
  await host.keyboard.press('ArrowDown');
  assert.ok(await button(host,'options').evaluate(b=>b===document.activeElement));
  await host.keyboard.press('Home');
  await host.keyboard.press('Tab');
  await host.keyboard.press('Enter');
  await host.locator('#match-options').waitFor();
  await host.keyboard.press('ArrowRight');
  await host.locator('#match-controls').waitFor();
  await host.keyboard.press('Escape');
  await button(host,'manage').click();
  await host.locator('#invite-spectator').click();
  const watchLink=host.locator('#spectator-link');
  await watchLink.waitFor();
  await go(watch,await watchLink.inputValue());
  await host.keyboard.press('Escape');
  await playing(watch,'spectator');
  stage='guest and spectator connection paths';
  await Promise.all([checkRoute(guest),checkRoute(watch)]);
  const route=await guest.evaluate(()=>__localMatch.network.route);
  console.log('Live match, guest route',route);
  stage='touch spectator quit';
  await watch.locator('#open-match-menu').tap();
  await capture(watch,'watch-fr');
  await button(watch,'controls').tap();
  await watch.locator('#match-controls').waitFor();
  assert.ok(await watch.locator('#match-controls').evaluate(s=>s.scrollWidth<=s.clientWidth+1));
  await capture(watch,'controls-fr');
  await button(watch,'back').tap();
  await leave(watch,true);
  await button(host,'manage').click();
  await host.locator('#invite-spectator').waitFor({timeout:5000});
  await host.keyboard.press('Escape');
  console.log('Spectator returned to lobby, host can invite a new viewer');
  stage='guest quit';
  await guest.bringToFront();
  await guest.keyboard.press('Escape');
  await button(guest,'resume').waitFor();
  await leave(guest);
  await host.waitForFunction(()=>__localMatch.state.peerReserveMs===0 &&
    __localMatch.state.players.filter(p=>p.human).length===1);
  stage='fresh invitations';
  await button(host,'manage').click();
  await field.waitFor();
  await host.locator('#invite-spectator').click();
  await watchLink.waitFor();
  const [player,viewer]=await Promise.all([field.inputValue(),watchLink.inputValue()]);
  await host.keyboard.press('Escape');
  await Promise.all([go(guest,player),go(watch,viewer)]);
  await Promise.all([playing(guest,'guest'),playing(watch,'spectator')]);
  stage='replacement connection paths';
  await Promise.all([checkRoute(guest),checkRoute(watch)]);
  console.log('Vacated player and spectator seats admitted replacements');
  stage='end match';
  await host.bringToFront();
  await capture(host,'host');
  await leave(host);
  for (const p of [guest,watch]) {
    await p.waitForFunction(()=>__localMatch.connection==='closed');
    assert.ok(await p.locator('#match-menu').isHidden());
  }
  assert.deepEqual(errors,[]);
  console.log('Host returned to lobby and both peers received match cancellation');
} catch (error) {
  throw Error(stage+' failed at '+error.stack?.match(/site-menu\.mjs:\d+/g)+' ('+error.name+'), page errors: '+errors.join(','));
} finally {
  await browser.close();
}
