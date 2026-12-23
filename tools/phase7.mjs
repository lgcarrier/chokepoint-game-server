// Two isolated Chromium profiles. The match and all inputs are real.
// Only the final deliberately mismatched page alters a response.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';
import {matchURL} from '../src/http.mjs';

const out=new URL('../output/',import.meta.url);
await mkdir(out,{recursive:true});
const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
  {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL || 'chrome'});
let server, stage='lobby';
const errors=[];
async function open(locale) {
  const p=await browser.newPage({viewport:{width:1280,height:720},locale});
  p.on('pageerror',e=>errors.push(e.name+' at '+e.stack?.match(/[\w.-]+\.js:\d+/)?.[0]));
  p.on('console',m=>{if(m.type()==='error') errors.push('console '+m.location().url.split('?')[0].split('/').pop()+' '+m.location().lineNumber);});
  p.setDefaultTimeout(10000);
  return p;
}
async function capture(p,label) {
  assert.ok(!await p.locator('#private-panel').isVisible());
  await p.screenshot({path:out.pathname+'phase7-'+label+'.png'});
}
const options={waitUntil:'domcontentloaded',timeout:90000};
try {
  server=await startServer({port:0});
  const a=await open('en-US'),b=await open('fr-CA');
  await a.goto(server.url+'/',options);
  const footer=a.locator('.credits');
  assert.equal(await footer.locator('small').textContent(),
    '© 2026 Louis-Guillaume Carrier-Bédard. All rights reserved.');
  assert.deepEqual(await footer.getByRole('link').evaluateAll(nodes=>nodes.map(link=>link.href)),
    ['','-server','-ml'].map(suffix=>'https://github.com/lgcarrier/chokepoint-game'+suffix));
  await a.locator('#language').click();
  assert.deepEqual(await footer.getByRole('link').allTextContents(),['Jeu','Serveur','Entraînement des bots']);
  assert.match(await footer.locator('small').textContent(),/Tous droits réservés/);
  await a.getByRole('button',{name:'Crédits et licences'}).click();
  const panel=a.getByRole('dialog',{name:'Crédits et licences'});
  await panel.getByText('uqr',{exact:true}).click();
  assert.ok(await panel.getByText(/Project Nayuki/).isVisible());
  await panel.getByRole('button',{name:'Fermer'}).click();
  assert.ok(await panel.isHidden());
  await a.locator('#language').click();
  assert.ok(await a.locator('#fair').isHidden());
  await a.locator('label[for=versus]').click();
  await a.locator('#fair').check();
  await capture(a,'lobby');
  stage='create restricted match';
  await a.locator('#create-match').click();
  const field=a.locator('#invite-link');
  await field.waitFor({timeout:90000});
  assert.ok(await a.locator('#invite-spectator').isHidden());
  stage='private admission';
  await b.goto(await field.inputValue(),options);
  await Promise.all([a,b].map(p=>p.waitForFunction(()=>window.__localMatch?.connection==='playing',
    null,{timeout:90000})));
  stage='visibility';
  for (const p of [a,b]) {
    await p.waitForFunction(()=>{
      const {state,seat}=window.__localMatch;
      const self=state.players.find(p=>p.id===seat);
      const hidden=state.players.filter(p=>p.hidden);
      return state.fairPlay && self.canBuy && hidden.length===5 && hidden.every(p=>
        !p.position && !p.weapon && !window.__G.scene.getObjectByName('Vintage operator · '+p.id)?.visible);
    });
    await p.keyboard.press('F2');
    await p.waitForFunction(()=>document.querySelector('.local-network').textContent.includes('RTT'));
    await p.keyboard.down('Tab');
    await p.locator('#cp-local .cp-match-scoreboard').waitFor();
    assert.equal(await p.locator('#cp-local .cp-match-scoreboard tr').count(),12);
    await p.keyboard.up('Tab');
  }
  stage='armory';
  await a.mouse.click(640,360);
  await a.keyboard.press('p');
  await a.locator('.local-shop').waitFor();
  await capture(a,'armory');
  assert.equal(await a.locator('.local-shop [data-item="kz_47"]').count(),0);
  assert.ok(await a.locator('.local-shop [data-item="kestrel_m4"]').isDisabled());
  await a.locator('.local-shop [data-item="falcon_50"]').click();
  await a.waitForFunction(()=>{
    const {state,seat}=window.__localMatch;
    const p=state.players.find(p=>p.id===seat);
    return p.money===150 && p.inventory.includes('falcon_50') && state.phase==='live';
  });
  await b.keyboard.press('p');
  await b.locator('.local-shop').waitFor();
  await b.locator('.local-shop [data-item="ballistic_vest"]').click();
  await b.waitForFunction(()=>{
    const {state,seat}=window.__localMatch;
    const p=state.players.find(p=>p.id===seat);
    return p.armor===100 && p.money===150 && !p.helmet;
  });
  await b.keyboard.press('p');
  assert.ok(await b.locator('.local-shop [data-item="ballistic_vest"]').isDisabled());
  assert.equal(await b.locator('.local-shop [data-item="vest_helmet"] b').textContent(),'$350');
  await b.keyboard.press('Escape');
  stage='drone over hidden opponents';
  const drone=a.locator('#cp-local .radar-controls button').last();
  await a.waitForFunction(()=>window.__localMatch.state.players.some(p=>p.hidden));
  assert.ok(await drone.isEnabled());
  await a.keyboard.press('u');
  await a.waitForFunction(()=>document.querySelector('#cp-local .radar-controls button:last-child').disabled);
  await a.waitForFunction(()=>!document.querySelector('#cp-local .radar-controls button:last-child').disabled);
  assert.deepEqual(errors,[]);
  stage='movement and overlay';
  await b.keyboard.down('w');
  await b.waitForFunction(()=>window.__localMatch.state.players.find(p=>p.id===window.__localMatch.seat).speed>1);
  await b.keyboard.up('w');
  await b.waitForFunction(()=>window.__localMatch.state.serverHz>0 && window.__localMatch.state.stepP99Ms>0);
  await capture(b,'network');
  await b.keyboard.press('F2');
  assert.ok(await b.locator('.local-network').isHidden());
  stage='reconnect';
  await a.reload(options);
  await a.waitForFunction(()=>window.__localMatch?.connection==='playing' && window.__localMatch.state.fairPlay &&
    window.__localMatch.role==='host',null,{timeout:90000});
  await a.keyboard.press('i');
  assert.ok(await a.locator('#invite-spectator').isHidden());
  await a.locator('#cancel-private').click();
  await a.locator('#cancel-private').click();
  await b.waitForFunction(()=>window.__localMatch.connection==='closed');
  await a.close();await b.close();
  stage='build mismatch';
  const stale=await open('en-US');
  let sockets=0;
  stale.on('websocket',()=>sockets++);
  let altered=false;
  await stale.route(url=>url.pathname==='/chokepoint.html',async route=>{
    const response=await route.fetch();
    const original=await response.text();
    const html=original.replace(/name="chokepoint-network" content="\d+-/,'name="chokepoint-network" content="0-');
    altered=original!==html;
    await route.fulfill({response,body:html});
  });
  await stale.goto(server.url+matchURL('coop','host'),options);
  assert.ok(altered);
  await stale.waitForFunction(()=>window.__localMatch?.connection==='error',null,{timeout:90000});
  assert.equal(sockets,0);
  assert.match(await stale.locator('.local-notice > strong').textContent(),/update/i);
  assert.deepEqual(errors,[]);
  console.log('Private versus, hidden contacts, both HUDs, purchases, diagnostics, reconnect and build mismatch passed');
} catch (error) {
  // Never surface a single-use link or cookie in test logs.
  const line=error.stack?.match(/phase7\.mjs:\d+/)?.[0] || 'browser';
  throw Error(stage+' failed at '+line+' ('+error.name+'). '+errors.slice(0,3).join(', '));
} finally {
  await browser.close();
  await server?.close();
}
