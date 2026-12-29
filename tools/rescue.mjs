// A packaged lobby and two independent player clients, using the real host.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';

const server=await startServer({port:0});
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL || 'chrome'});
const errors=[];
const cast=new Set(['silver_fox','maple_producer','hank','bubba','fiddler','quebec_guide',
  'ginette','hockey_player','carnavalier','heidi','athlete']);
try {
  const open=async()=>{
    const page=await browser.newPage({viewport:{width:1280,height:720}});
    page.setDefaultTimeout(90000);
    page.on('pageerror',e=>{ console.error(e); errors.push(e.message); });
    page.on('response',r=>{ if(r.status()>=400) errors.push([r.status(),new URL(r.url()).pathname]); });
    return page;
  };
  async function checkRescue(mapId) {
    const host=await open();
    await host.goto(server.url);
    await host.selectOption('#map',mapId);
    await host.selectOption('#variant','hostage');
    const href=await host.locator('#create-match').getAttribute('href');
    const {searchParams}=new URL(href,server.url);
    assert.equal(searchParams.get('variant'),'hostage');
    assert.equal(searchParams.get('map') ?? 'frontenac',mapId);
    const guest=await open();
    const url=server.url+'/coop?'+searchParams;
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
        const actors=window.__G.matchRounds.diagnostics().actors;
        return {seat,tick:state.tick,kind:objective.kind,count:objective.hostages.length,
          map:new URL(location.href).searchParams.get('map'),castSeed:state.objective.castSeed,
          hostSkins:state.objective.hostages.map(h=>h.skin),
          rendered:objective.hostages.map(h=>actors.poses[h.id].skin),
          skins:objective.hostages.map(h=>h.skin),ready:objective.hostages.every(h=>h.position && h.hostagePose),
          status:document.querySelector('#cp-local .cp-match-status').textContent};
      });
      assert.equal(result.map,mapId);
      assert.equal(result.kind,'hostage');
      assert.ok(Number.isInteger(result.castSeed));
      assert.equal(new Set(result.skins).size,4);
      assert.ok(result.skins.every(s=>cast.has(s)));
      assert.deepEqual(result.skins,result.hostSkins);
      assert.deepEqual(result.rendered,result.hostSkins);
      assert.equal(result.count,4);
      assert.ok(result.ready);
      assert.match(result.status,/Hostages|Otages/);
      return result;
    }));
    assert.deepEqual(seats.map(r=>r.seat),['OPS-0','OPS-1']);
    assert.equal(seats[0].castSeed,seats[1].castSeed);
    assert.deepEqual(seats[0].skins,seats[1].skins);
    assert.deepEqual(errors,[]);
    console.log(mapId,seats.map(r=>r.seat),seats[0].skins);
    await Promise.all(pages.map(page=>page.close()));
  }
  for (const mapId of ['frontenac','sugar-shack']) await checkRescue(mapId);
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
