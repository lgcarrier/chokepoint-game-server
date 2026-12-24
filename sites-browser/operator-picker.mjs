// Two independent clients in a private loopback preview. Never save invitation URLs.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {previewOrigin} from './preview-proxy.mjs';
const origin=previewOrigin();
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL||'chrome'});
const pages=[];
let stage='starting', errors=0;
async function open(url) {
  const page=await browser.newPage({locale:'en-CA',viewport:{width:1280,height:800}});
  pages.push(page);
  page.on('pageerror',()=>errors++);
  page.setDefaultTimeout(20000);
  assert.equal(new URL(url).origin,origin);
  await page.goto(url,{waitUntil:'domcontentloaded'});
  await page.locator('#room-ready').waitFor({timeout:130000});
  return page;
}
async function selected(page,id){
  const picker=page.locator('#room .operator-picker');
  await picker.locator('input[value="'+id+'"]:checked').waitFor();
  assert.equal(await picker.getByRole('radio').count(),4);
  assert.equal(await picker.locator('select').count(),0);
}
async function pick(page,id) {
  await page.click('#room-name'); // Unlock the game's Web Audio context.
  await page.waitForFunction(()=>window.__G.audio.ctx.state==='running');
  const sounds=()=>page.evaluate(()=>{
    const {ui_hover=0,ui_click=0}=window.__G.audio.diagnostics().perType;
    return [ui_hover,ui_click];
  });
  const [hover,click]=await sounds();
  const card=page.locator('#room input[value="'+id+'"]');
  await card.hover();
  assert.deepEqual(await sounds(),[hover+1,click]);
  await card.click();
  assert.deepEqual(await sounds(),[hover+1,click+1]);
}
async function capture(page,label) {
  await page.mouse.move(2,2);
  await page.locator('#room').screenshot({path:'output/playwright/operators/'+label+'.png'});
  assert(await page.evaluate(()=>{
    const box=document.querySelector('.local-notice');
    return box.scrollWidth<=box.clientWidth+1;
  }));
}
try {
  stage='host';
  const host=await open(origin+'/private/versus?lang=fr');
  await selected(host,'gi_7');
  await pick(host,'navtac');
  stage='guest';
  const guest=await open(await host.inputValue('#invite-link'));
  await selected(guest,'red_cell');
  await pick(guest,'cold_front');
  stage='swap teams twice';
  await guest.selectOption('#room-team','OPS');
  await selected(host,'jackal_crew');
  await selected(guest,'sonder_9');
  await host.selectOption('#room-team','OPS');
  await selected(host,'navtac');
  await selected(guest,'cold_front');
  await capture(host,'spec-ops');
  await capture(guest,'mercs');
  await guest.setViewportSize({width:375,height:667});
  await capture(guest,'phone');
  stage='countdown';
  await host.click('#room-ready');
  await guest.click('#room-ready');
  for (const page of pages) await page.locator('#room .operator-picker input:disabled').first().waitFor();
  stage='both uniforms rendered on both clients';
  await Promise.all(pages.map(async page=>{
    await page.waitForFunction(()=>{
      const game=window.__G;
      return window.__localMatch.connection==='playing' && ['OPS-0','MRC-1'].every((id,i)=>{
        const expected=['navtac','cold_front'][i];
        return game.matchRounds.state.players.find(p=>p.id===id)?.skin===expected &&
          game.scene.getObjectByName('Vintage operator · '+id)?.userData.skin===expected;
      });
    });
    const weapon=await page.evaluate(()=>{
      const m=window.__localMatch;
      return m.state.players.find(p=>p.id===m.seat).weapon;
    });
    assert.equal(weapon,page===host?'rh_45_covert':'volk_9x19');
  }));
  assert.equal(errors,0);
  console.log('Private versus: host and guest kept their uniforms after swaps, both rendered both choices and started with pistols.');
} catch(error) {
  console.error({stage,errors,line:error.stack?.match(/operator-picker.mjs:\d+/)?.[0],states:await Promise.all(pages.map(
    p=>p.evaluate(()=>({status:window.__localMatch?.connection,fatal:!!window.__fatal,
      operator:document.querySelector('#room .operator-picker input:checked')?.value,
      actors:window.__G?.matchRounds?.state.players.filter(p=>p.networkHuman).map(p=>[p.id,p.skin,p.weapon])
    })).catch(()=>null)))});
  process.exitCode=1;
} finally {await browser.close()}
