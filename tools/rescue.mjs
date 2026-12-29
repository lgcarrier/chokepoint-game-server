// A packaged lobby and two independent player clients, using the real host.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';

const server=await startServer({port:0});
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL || 'chrome'});
const errors=[];
try {
  const open=async()=>{
    const page=await browser.newPage({viewport:{width:1280,height:720}});
    page.setDefaultTimeout(90000);
    page.on('pageerror',e=>{ console.error(e); errors.push(e.message); });
    page.on('response',r=>{ if(r.status()>=400) errors.push([r.status(),new URL(r.url()).pathname]); });
    return page;
  };
  const host=await open();
  await host.goto(server.url);
  await host.selectOption('#map','sugar-shack');
  await host.selectOption('#variant','hostage');
  const href=await host.locator('#create-match').getAttribute('href');
  assert.match(href,/variant=hostage/);
  const guest=await open();
  const url=server.url+'/coop?map=sugar-shack&variant=hostage';
  const pages=[host,guest];
  for (const page of pages) {
    await page.goto(url,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>window.__localMatch?.seat);
  }
  const seats=await Promise.all(pages.map(async page=>{
    await page.waitForFunction(()=>window.__localMatch?.state?.phase==='live');
    const result=await page.evaluate(()=>{
      const {state,seat}=window.__localMatch;
      const {objective}=window.__G.matchRounds.state;
      return {seat,tick:state.tick,kind:objective.kind,count:objective.hostages.length,
        skins:objective.hostages.map(h=>h.skin),ready:objective.hostages.every(h=>h.position && h.hostagePose),
        status:document.querySelector('#cp-local .cp-match-status').textContent};
    });
    assert.equal(result.kind,'hostage');
    assert.equal(result.count,4);
    assert.ok(result.ready);
    assert.match(result.status,/Hostages|Otages/);
    return result;
  }));
  assert.deepEqual(seats.map(r=>r.seat),['OPS-0','OPS-1']);
  assert.deepEqual(seats[0].skins,seats[1].skins);
  assert.deepEqual(errors,[]);
  console.log(seats);
} catch(error) {
  console.error(errors.slice(0,6));
  for (const context of browser.contexts()) for (const page of context.pages())
    console.error(await page.evaluate(()=>({fatal:window.__fatal,body:document.body.innerText.slice(0,240),
      tick:window.__localMatch?.state?.tick,phase:window.__localMatch?.state?.phase})).catch(()=>null));
  throw error;
} finally {
  await browser.close();
  await server.close();
}
