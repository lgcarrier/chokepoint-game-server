// Two isolated Chromium profiles. The match and all inputs are real.
// Exercise both delayed pointer unlock and denied capture before the build mismatch check.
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
  // Allow the SVG atlas to paint after a purchase refreshes item rows.
  await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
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
        !p.position && !p.weapon && !p.economy && !window.__G.scene.getObjectByName('Vintage operator · '+p.id)?.visible);
    });
    await p.keyboard.press('F6');
    await p.waitForFunction(()=>document.querySelector('.local-network').textContent.includes('RTT'));
    await p.keyboard.down('Tab');
    await p.locator('#cp-local .cp-match-scoreboard').waitFor();
    assert.equal(await p.locator('#cp-local .cp-match-scoreboard tr').count(),12);
    const mute=p.locator('#cp-local .cp-radio-mute');
    await p.keyboard.press('r');
    assert.equal(await mute.getAttribute('aria-pressed'),'true');
    await p.keyboard.press('r');
    assert.equal(await mute.getAttribute('aria-pressed'),'false');
    await p.keyboard.up('Tab');
  }
  stage='shared buy menu';
  const shop=a.locator('#cp-local .cp-match-shop');
  const item=(menu,id)=>menu.locator('.cp-shop-item[data-item="'+id+'"]');
  await a.mouse.click(640,360);
  await a.keyboard.press('b');
  await shop.waitFor();
  assert.equal(await shop.locator('.cp-team-row').count(),4);
  assert.ok((await shop.locator('.cp-team-row b').allTextContents()).every(v=>/^\$\d+$/.test(v)));
  assert.equal(await shop.locator('.cp-shop-header h2').textContent(),'Buy menu');
  assert.match(await shop.locator('.cp-shop-preview').innerText(),/Items in category/);
  assert.deepEqual(await shop.locator('.cp-shop-actions kbd').allTextContents(),['F1','F2','B']);
  const bounds=await shop.boundingBox();
  assert.ok(bounds.x+bounds.width/2>640 && bounds.x+bounds.width<=1280);
  await capture(a,'armory');
  await a.keyboard.press('ArrowUp');
  await a.keyboard.press('ArrowRight');
  await item(shop,'ballistic_vest').waitFor();
  assert.equal(await item(shop,'ballistic_shield').getAttribute('aria-disabled'),'true');
  assert.equal(await item(shop,'nvg').getAttribute('aria-disabled'),'true');
  await a.keyboard.press('Enter');
  await item(shop,'ballistic_vest').and(shop.locator('.refundable')).waitFor();
  assert.match(await shop.locator('.cp-shop-preview').innerText(),/After refund\s+\$800/);
  assert.equal(await shop.locator('.cp-shop-funds').textContent(),'$150');
  await capture(a,'equipment');
  await a.keyboard.press('1');
  await shop.locator('.cp-shop-funds').filter({hasText:'$800'}).waitFor();
  await a.keyboard.press('8');
  assert.match(await shop.locator('.cp-shop-feedback').innerText(),/Unavailable online/);
  await a.keyboard.press('Backspace');
  await a.keyboard.press('7');
  await a.waitForFunction(()=>{
    const {state,seat}=window.__localMatch;
    const p=state.players.find(p=>p.id===seat);
    return p.money===625 && p.ammo.rh_45_covert.reserve===100;
  });
  await a.keyboard.press('7');
  await shop.locator('.cp-shop-funds').filter({hasText:'$800'}).waitFor();
  await a.keyboard.press('4');
  assert.equal(await item(shop,'kz_47').count(),0);
  assert.equal(await item(shop,'kestrel_m4').getAttribute('aria-disabled'),'true');
  await a.keyboard.press('0');
  await shop.waitFor({state:'hidden'});
  await a.keyboard.press('p');
  await shop.waitFor();
  await a.keyboard.press('1');
  await a.keyboard.press('4');
  const falcon=item(shop,'falcon_50');
  await falcon.and(shop.locator('.refundable')).waitFor();
  await a.keyboard.press('4');
  await a.waitForFunction(()=>{
    const {state,seat}=window.__localMatch;
    const p=state.players.find(p=>p.id===seat);
    return p.money===800 && p.inventory.includes('rh_45_covert') && !p.inventory.includes('falcon_50');
  });
  await falcon.click();
  await a.keyboard.press('b');
  await a.waitForFunction(()=>document.pointerLockElement?.id==='cp-local' || document.querySelector('#cp-local.free-aim'));
  await a.waitForFunction(()=>{
    const {state,seat}=window.__localMatch;
    const p=state.players.find(p=>p.id===seat);
    return p.money===150 && p.inventory.includes('falcon_50') && state.phase==='live';
  });
  stage='quick purchases';
  await a.keyboard.press('F1');
  await a.waitForFunction(()=>{
    const {state,seat}=window.__localMatch;
    const p=state.players.find(p=>p.id===seat);
    return p.money<150 && p.ammo.falcon_50.reserve>0;
  });
  stage='close before pointer unlock finishes';
  await a.waitForFunction(()=>document.pointerLockElement?.id==='cp-local');
  await a.evaluate(()=>{
    const exit=document.exitPointerLock.bind(document);
    document.exitPointerLock=()=>{window.finishShopUnlock=exit;};
  });
  await a.keyboard.press('b');
  await shop.waitFor();
  await a.keyboard.press('F2');
  await shop.waitFor({state:'hidden'});
  await a.evaluate(async()=>{
    const unlocked=new Promise(resolve=>document.addEventListener('pointerlockchange',()=>resolve(),{once:true}));
    delete document.exitPointerLock;
    window.finishShopUnlock();
    delete window.finishShopUnlock;
    await unlocked;
  });
  await a.waitForFunction(()=>document.pointerLockElement?.id==='cp-local');
  assert.ok(await a.locator('.local-network').isVisible());
  stage='equipment shortcut and right-click refund';
  await b.keyboard.press('o');
  const guestShop=b.locator('#cp-local .cp-match-shop');
  await guestShop.waitFor();
  const vest=item(guestShop,'ballistic_vest');
  await vest.click();
  await b.waitForFunction(()=>{
    const {state,seat}=window.__localMatch;
    const p=state.players.find(p=>p.id===seat);
    return p.armor===100 && p.money===150 && !p.helmet;
  });
  assert.equal(await vest.locator('.cp-ammo-price').textContent(),'+$650');
  assert.equal(await item(guestShop,'vest_helmet').locator('.cp-ammo-price').textContent(),'$350');
  await capture(b,'refund');
  await vest.click({button:'right'});
  await b.waitForFunction(()=>{
    const {state,seat}=window.__localMatch;
    const p=state.players.find(p=>p.id===seat);
    return p.money===800 && p.armor===0;
  });
  await b.keyboard.press('3');
  await b.keyboard.press('5');
  await item(guestShop,'smoke_grenade').and(guestShop.locator('.refundable')).waitFor();
  await b.mouse.move(640,360);
  await b.keyboard.press('Escape');
  await guestShop.locator('.cp-shop-item[data-key="8"][data-slot="menu"]').waitFor();
  stage='shop recapture denied';
  await b.bringToFront();
  await b.waitForFunction(()=>!document.pointerLockElement);
  // Model a browser rejecting the automatic request after the menu closes.
  // Restore the native API before the next trusted input.
  const denyNextCapture=()=>b.evaluate(()=>{
    const root=document.querySelector('#cp-local');
    root.requestPointerLock=()=>new Promise((_,reject)=>requestAnimationFrame(()=>{
      delete root.requestPointerLock;
      reject(new DOMException('Denied','NotAllowedError'));
    }));
  });
  await denyNextCapture();
  await b.mouse.move(1190,360);
  await b.keyboard.down('Escape');
  await guestShop.waitFor({state:'hidden'});
  await b.locator('#cp-local.free-aim').waitFor();
  await b.keyboard.up('Escape');
  await b.waitForFunction(()=>!Object.hasOwn(document.querySelector('#cp-local'),'requestPointerLock'));
  const aim=()=>b.evaluate(()=>{
    const {state,seat,tick}=__localMatch;
    const {yaw,pitch,ammo,weapon}=state.players.find(p=>p.id===seat);
    return {yaw,pitch,tick,ammo:ammo[weapon].ammo};
  });
  const before=await aim();
  assert.equal(await b.locator('#cp-local').evaluate(root=>getComputedStyle(root).cursor),'none');
  await b.mouse.move(1260,380,{steps:5});
  // Let the server acknowledge the final mouse movement before testing drift.
  const seq=await b.evaluate(()=>__localMatch.seq);
  await b.waitForFunction(seq=>__localMatch.ack>=seq+3,seq);
  const edge=await aim();
  assert.ok(Math.abs(edge.yaw-before.yaw)>.01,'Mouse alone must aim after Escape');
  assert.notEqual(edge.pitch,before.pitch);
  assert.equal(edge.ammo,before.ammo);
  stage='no stationary mouse drift at the edge';
  await b.waitForFunction(tick=>__localMatch.tick>=tick+15,edge.tick);
  const still=await aim();
  assert.equal(still.yaw,edge.yaw);
  assert.equal(still.pitch,edge.pitch);
  stage='movement upgrades capture without a click';
  await b.keyboard.down('w');
  await b.waitForFunction(()=>document.pointerLockElement?.id==='cp-local');
  await b.keyboard.up('w');
  const {ammo,yaw}=await aim();
  assert.equal(ammo,still.ammo);
  await b.mouse.move(640,360);
  await b.mouse.move(690,360,{steps:3});
  await b.waitForFunction(yaw=>Math.abs(__localMatch.state.players.find(p=>p.id===__localMatch.seat).yaw-yaw)>.01,yaw);
  stage='selection and bindings';
  async function holding(page,id) {
    await page.waitForFunction(id=>{
      const {state,seat}=window.__localMatch;
      return state.players.find(p=>p.id===seat).weapon===id;
    },id);
  }
  await b.keyboard.press('5');
  await holding(b,'c4');
  await b.keyboard.press('4');
  await holding(b,'stun_grenade');
  await b.keyboard.press('4');
  await holding(b,'smoke_grenade');
  await b.keyboard.press('F6');
  await b.waitForTimeout(450); // Include the drawn weapon in the capture.
  await capture(b,'slots');
  await b.keyboard.press('q');
  await holding(b,'stun_grenade');
  await b.keyboard.press('F3');
  const preferences=b.locator('.local-settings');
  await preferences.locator('[name="smoke_grenade"]').selectOption('KeyG');
  await preferences.locator('[name="fastSwitch"]').uncheck();
  await capture(b,'settings');
  await b.keyboard.press('F3');
  await b.keyboard.press('g');
  await holding(b,'smoke_grenade');
  await b.keyboard.press('3');
  await b.locator('#cp-local .cp-slot-confirm').waitFor();
  await holding(b,'smoke_grenade');
  await b.mouse.click(640,360);
  await holding(b,'combat_knife');
  await b.mouse.wheel(0,-80);
  await b.locator('#cp-local .cp-slot-confirm').waitFor();
  await b.mouse.click(640,360);
  await holding(b,'volk_9x19');
  await b.keyboard.press('z');
  await b.locator('#cp-local .cp-radio-menu').waitFor();
  await b.keyboard.press('1');
  await b.locator('#cp-local .cp-radio-menu').waitFor({state:'hidden'});
  await holding(b,'volk_9x19');
  stage='prime and release';
  await b.keyboard.press('g');
  await holding(b,'smoke_grenade');
  await b.mouse.down();
  await b.waitForFunction(()=>__localMatch.state.players.find(p=>p.id===__localMatch.seat).movement.heldGrenade==='smoke_grenade');
  await b.mouse.up();
  await holding(b,'volk_9x19');
  assert.equal(await b.evaluate(()=>__localMatch.state.players.find(p=>p.id===__localMatch.seat).grenades.smoke_grenade),0);
  stage='drone over hidden opponents';
  const drone=a.locator('#cp-local .radar-controls button').last();
  await a.waitForFunction(()=>window.__localMatch.state.players.some(p=>p.hidden));
  assert.ok(await drone.isEnabled());
  await a.keyboard.press('u');
  await a.waitForFunction(()=>document.querySelector('#cp-local .radar-controls button:last-child').disabled);
  await a.waitForFunction(()=>!document.querySelector('#cp-local .radar-controls button:last-child').disabled);
  assert.deepEqual(errors,[]);
  stage='movement and overlay';
  await b.keyboard.press('F6');
  await b.keyboard.down('w');
  await b.waitForFunction(()=>window.__localMatch.state.players.find(p=>p.id===window.__localMatch.seat).speed>1);
  await b.keyboard.up('w');
  await b.waitForFunction(()=>window.__localMatch.state.serverHz>0 && window.__localMatch.state.stepP99Ms>0);
  await capture(b,'network');
  await b.keyboard.press('F6');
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
  console.log('Private versus, hidden contacts, both HUDs, purchases, refunds, switching, radio, diagnostics, reconnect and build mismatch passed');
} catch (error) {
  // Never surface a single-use link or cookie in test logs.
  const line=error.stack?.match(/phase7\.mjs:\d+/)?.[0] || 'browser';
  throw Error(stage+' failed at '+line+' ('+error.name+'). '+errors.slice(0,3).join(', '));
} finally {
  await browser.close();
  await server?.close();
}
