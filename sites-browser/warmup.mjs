// Local preview only. Simulate a graphics fence failure before the guest
// can claim a single-use link. Do not print navigation errors or tokens.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {previewOrigin} from './preview-proxy.mjs';

const origin=previewOrigin(); // CHOKEPOINT_PREVIEW_PORT selects a local release.
const browser=await chromium.launch(process.env.CHROME_EXECUTABLE ?
  {executablePath:process.env.CHROME_EXECUTABLE} : {channel:'chrome'});
let stage='host';
try {
  const host=await browser.newPage(),guest=await browser.newPage();
  await host.goto(origin+'/private/coop?lang=en');
  const field=host.locator('#invite-link');
  await field.waitFor({timeout:90000});
  const link=await field.inputValue();
  assert(new URL(link).origin===origin);
  let attempts=0;
  guest.on('request',r=>{
    if(r.isNavigationRequest() && new URL(r.url()).pathname==='/chokepoint.html') attempts++;
  });
  await guest.addInitScript(()=>{
    const gl=WebGL2RenderingContext.prototype;
    const wait=gl.clientWaitSync;
    gl.clientWaitSync=function(...args) {
      if (new Error().stack?.includes('matchPrewarm')) return this.WAIT_FAILED;
      return wait.apply(this,args);
    };
  });
  stage='guest recovery';
  await guest.goto(link,{waitUntil:'domcontentloaded'});
  await guest.locator('#room-ready').waitFor({timeout:130000});
  const info=await guest.evaluate(()=>({
    role:window.__localMatch.role,seat:window.__localMatch.seat,
    warmup:new URL(location.href).searchParams.get('prewarm'),
    quality:new URL(location.href).searchParams.get('q'),
    fragment:!!location.hash,
  }));
  assert.equal(attempts,2);
  assert.deepEqual(info,{role:'guest',seat:'OPS-1',warmup:'0',quality:'high',fragment:false});
  await host.locator('#invite-link').waitFor({state:'hidden'});
  await host.locator('#cancel-private').click();
  await guest.waitForFunction(()=>window.__localMatch.connection==='closed');
  console.log('Guest joined after a failed GPU warmup with high quality, no fragment, and the original invitation consumed.');
} catch {
  throw Error('Frimas GPU retry failed during '+stage);
} finally {await browser.close()}
