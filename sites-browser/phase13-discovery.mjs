// Local preview with the production launcher, transport, lobby and WebRTC.
// Default checks configuration without sending any discovery traffic.
// CHOKEPOINT_TEST_STUN=1 explicitly permits Cloudflare STUN from these
// two Chrome contexts. Do not record candidate strings, URLs or traces.
import {ok as check} from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {previewOrigin} from './preview-proxy.mjs';

const real=process.env.CHOKEPOINT_TEST_STUN==='1';
const origin=previewOrigin(),dir='output/playwright/phase13';
await mkdir(dir,{recursive:true});
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL||'chrome'});
let stage='startup',errors=0;
async function client(guest=false){
  const page=await browser.newPage({locale:guest?'fr-CA':'en-US',viewport:{width:1280,height:720}});
  page.setDefaultTimeout(22000);
  page.on('pageerror',()=>errors++);
  await page.addInitScript(({guest,real})=>{
    const Base=RTCPeerConnection;
    const result=window.iceCheck={plain:0,opted:0,reflected:false,bad:false};
    window.RTCPeerConnection=class extends Base{
      constructor(config){
        const entries=config?.iceServers??[];
        if(entries.length && (entries.length!==1 || entries[0].urls!=='stun:stun.cloudflare.com:3478')){
          result.bad=true;throw Error('Unexpected ICE service');
        }
        if(entries.length)result.opted++;
        else result.plain++;
        // Model an unreachable guest until this guest explicitly enables
        // discovery. A lobby invitation must not grant that permission.
        if(guest && !entries.length)throw Error('No path');
        super(real?config:{...config,iceServers:[]});
        this.addEventListener('icecandidate',e=>{
          if(e.candidate?.type==='srflx')result.reflected=true;
        });
      }
    };
  },{guest,real});
  return page;
}
async function capture(page,name){
  await page.screenshot({path:dir+'/'+name+'.png',mask:[
    page.locator('#invite-link'),page.locator('#spectator-qr'),page.locator('#spectator-link')]});
}
try{
  const host=await client();
  await host.goto(origin+'/?lang=en');
  await host.click('label:has(input[value=custom])');
  await host.click('details.network summary');
  check(!await host.isChecked('#internet-direct'));
  await host.check('#internet-direct');
  await host.check('#relay-only');
  check(await host.isDisabled('#internet-direct') && !await host.isChecked('#internet-direct'));
  await host.uncheck('#relay-only');
  check(!await host.isChecked('#internet-direct'));
  await host.check('#internet-direct');
  await capture(host,'settings');
  check(!/stun|discovery/.test(await host.getAttribute('#start','href')));
  await host.click('#start');
  stage='host choice';
  await host.locator('#invite-link').waitFor({timeout:110000});
  await host.locator('#room-internet').filter({hasText:'on'}).waitFor();
  const link=new URL(await host.inputValue('#invite-link'));
  check(link.origin===origin);
  link.searchParams.set('lang','fr');
  link.searchParams.set('stun','1'); // A link cannot enable discovery.
  const guest=await client(true);
  stage='waiting on relay';
  await guest.goto(link.href,{waitUntil:'domcontentloaded'});
  await guest.waitForFunction(()=>window.__localMatch?.connection==='waiting' && window.iceCheck.plain>0,
    null,{timeout:110000});
  check(await guest.evaluate(()=>!iceCheck.opted && window.__localMatch.network.route==='Sites'));
  await guest.click('#room-internet');
  await guest.locator('#room-discovery').filter({hasText:'Cloudflare'}).waitFor();
  check(!await guest.isChecked('#room-stun'));
  check(await guest.locator('#room-ready').evaluate(b=>{
    const bounds=b.getBoundingClientRect(),box=b.closest('.local-notice').getBoundingClientRect();
    return bounds.bottom<=box.bottom+1;
  }));
  await capture(guest,'guest-opt-in');
  stage='retry without granting discovery';
  const attempts=await guest.evaluate(()=>iceCheck.plain);
  await guest.click('#room-retry');
  await guest.waitForFunction(prior=>iceCheck.plain>prior,attempts);
  check(await guest.evaluate(()=>!iceCheck.opted && window.__localMatch.network.route==='Sites'));
  stage='independent guest opt-in and recovery';
  await guest.check('#room-stun');
  await guest.waitForFunction(()=>window.iceCheck.opted>0 && window.__localMatch.network.route==='Direct');
  await host.waitForFunction(()=>window.__localMatch.network.peers?.some(p=>p.peerRoute==='Direct'));
  if(real)await Promise.all([host,guest].map(p=>p.waitForFunction(()=>iceCheck.reflected,null,{timeout:4000}).catch(()=>{})));
  const stats=await Promise.all([host,guest].map(p=>p.evaluate(()=>window.iceCheck)));
  check(stats.every(s=>s.opted>0 && !s.bad));
  stage='withdraw consent';
  await guest.uncheck('#room-stun');
  check(!await guest.isChecked('#room-stun'));
  await host.click('#cancel-private');
  await guest.waitForFunction(()=>window.__localMatch.connection==='closed');
  check(!errors);
  console.log('Confirmed local opt-in, relay-only precedence, guest fallback and Direct recovery.',
    {real,observedPublicCandidates:stats.filter(s=>s.reflected).length});
}catch(error){
  console.error({stage,errors,line:error.stack?.match(/phase13-discovery.mjs:\d+/)?.[0]});
  process.exitCode=1;
}finally{await browser.close()}
