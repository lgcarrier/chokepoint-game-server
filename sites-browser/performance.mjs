// Run against the Sites preview. This creates one temporary host with nine bots.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const origin=new URL(process.env.CHOKEPOINT_URL || 'http://127.0.0.1:19780/');
assert(['127.0.0.1','localhost'].includes(origin.hostname),'Use a loopback preview');
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL || 'chrome'});
try {
  const page=await browser.newPage({viewport:{width:1440,height:900},deviceScaleFactor:2,locale:'fr-CA'});
  page.setDefaultTimeout(60000);
  if (process.env.CHOKEPOINT_LOW_MEMORY==='1')
    await page.addInitScript(()=>Object.defineProperty(navigator,'deviceMemory',{value:4}));
  const failures=[], art=[];
  page.on('pageerror',err=>failures.push(err.message));
  page.on('response',r=>{ if (r.status()>=400) failures.push(r.status()); });
  page.on('request',request=>{
    const path=new URL(request.url()).pathname;
    if (path.startsWith('/assets/vintage/')) art.push(path);
  });
  await page.addInitScript(()=>performance.setResourceTimingBufferSize(5000));
  await page.goto(new URL('/?lang=fr',origin).href);
  for(const [name,value] of [['teams','custom'],['ops',5],['mrc',5]])
    await page.locator('label:has(>input[name='+name+'][value="'+value+'"])').click();
  await page.check('#fill');
  await page.selectOption('#host-team','OPS');
  await page.fill('#host-name','QA');
  await page.click('#start');
  await page.waitForSelector('#room-ready');
  await page.waitForFunction(()=>__G.matchRounds.radio.diagnostics().decoded===66);
  // A throttled lobby must not cause a quality drop before play.
  await page.waitForTimeout(6200);
  const menu=await page.evaluate(async()=>{
    const {VintageAssets}=await import('/engine/sprites/atlas.js');
    const {roster,atlases}=await VintageAssets.loadRoster(__G.THREE,false,true);
    const images=new Set();
    for (const skin of [...roster.OPS,...roster.MRC]) {
      const pistol=roster.OPS.includes(skin)?'rh_45_covert':'volk_9x19';
      if (atlases[skin]!==atlases[skin+'-unarmed']) throw Error('Duplicate starting sheet for '+skin);
      for (const key of [skin,skin+'-'+pistol]) {
        const {frames,image,gait}=atlases[key];
        if (gait || !frames.wholeBody || !frames.supplement || frames.poles?.length!==2 ||
            !(image instanceof ImageBitmap) || !image.width || !image.height) throw Error('Invalid starter '+key);
        images.add(image);
      }
    }
    const res=performance.getEntriesByType('resource').filter(r=>!r.name.includes('/wire'));
    return {revision:roster.artRevision,sheets:images.size,
      scale:__G.render.stats().scale,quality:__G.quality.name,
      limited:navigator.deviceMemory<=4 || __G.quality.name==='low',
      forced:__G.params.q || __G.params.dynres,
      wav:res.filter(r=>r.name.includes('.wav')).length,
      packs:res.filter(r=>r.name.includes('/audio/packs/')).map(r=>r.name.split('/').pop())};
  });
  assert.equal(menu.revision,'whole-v2');
  assert.equal(menu.sheets,16);
  assert.equal(menu.scale,1);
  assert(!menu.forced);
  assert.equal(menu.wav,0);
  assert.equal(menu.packs.length,4);
  assert(menu.packs.some(p=>p.startsWith('radio-fr-')));
  assert(!art.some(path=>path.includes('/locomotion/')));
  assert(!art.some(path=>/\/roster\/.*\.(motion|top|bottom)\.(webp|json)$/.test(path)));
  await page.click('#room-ready');
  await page.waitForFunction(()=>__localMatch.connection==='playing');
  await page.keyboard.press('9');
  await page.waitForFunction(()=>__localMatch.state.players.find(p=>p.id===__localMatch.seat).grenades?.smoke_grenade===1);
  await page.evaluate(()=>{
    window.sample=[];
    let prev=performance.now();
    function frame(){
      const now=performance.now();
      sample.push(now-prev);
      prev=now;
      if (!window.done) requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  });
  await page.waitForFunction(()=>__localMatch.state.phase==='live');
  await page.waitForTimeout(600);
  const times=await page.evaluate(()=>{window.done=true;return sample.sort((a,b)=>b-a);});
  console.log('Opening', {longestMs:times[0].toFixed(1),stalls:times.filter(ms=>ms>=100).length,menu});
  // Both presets warm the two first-person layers. Limited devices only
  // prepare the knife's third-person pose ahead of use.
  const paths=['combat_knife','smoke_grenade'].flatMap(id=>[
    '/assets/vintage/equipment/gi_7/'+id+'.webp','/assets/vintage/weapons/'+id+'.webp']);
  paths.push('/assets/vintage/roster/gi_7-combat_knife.webp');
  if (!menu.limited) paths.push('/assets/vintage/roster/gi_7-smoke_grenade.webp');
  for (const path of paths) assert(art.includes(path),path);
  const count=art.length;
  await page.keyboard.press('3');
  await page.waitForFunction(()=>__localMatch.state.players.find(p=>p.id===__localMatch.seat).weapon==='combat_knife');
  await page.waitForTimeout(400);
  await page.keyboard.press('4');
  await page.waitForFunction(()=>__localMatch.state.players.find(p=>p.id===__localMatch.seat).weapon==='smoke_grenade');
  await page.keyboard.down('Enter');
  await page.waitForTimeout(1300);
  await page.keyboard.up('Enter');
  await page.waitForFunction(()=>!__localMatch.state.players.find(p=>p.id===__localMatch.seat).grenades?.smoke_grenade);
  assert.deepEqual(art.slice(count).filter(p=>paths.includes(p)),[]);
  assert.deepEqual(failures,[]);
  // Exercise the manual renderer with an oversized drawing buffer under
  // synthetic pressure. The HUD viewport must retain its original size.
  if(process.env.CHOKEPOINT_STRESS==='1'){
    await page.setViewportSize({width:1920,height:1080});
    await page.waitForTimeout(500);
    const stats=()=>page.evaluate(()=>{
      const canvas=__G.renderer.domElement,s=__G.render.stats();
      return {scale:s.scale,res:s.res,buffer:[canvas.width,canvas.height],
        css:[canvas.clientWidth,canvas.clientHeight],aspect:__G.camera.aspect};
    });
    const before=await stats();
    const cdp=await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate',{rate:12});
    await page.waitForFunction(()=>__G.render.stats().scale<=.8,null,{timeout:24000});
    await cdp.send('Emulation.setCPUThrottlingRate',{rate:1});
    const after=await stats();
    console.log({before,after});
    assert.deepEqual(before.css,after.css);
    assert.equal(before.aspect,after.aspect);
    assert(after.buffer[0]<before.buffer[0] && after.res[0]<before.res[0]);
  }
  assert.deepEqual(await page.evaluate(()=>__errors),[]);
  console.log('Opening sheets, French audio, knife draw and purchased smoke passed.');
} finally { await browser.close(); }
