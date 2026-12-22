// Local-only proxy exercise. No network configuration, user trust store,
// external DNS, persistent TLS key, or system clipboard is involved.
import {execFileSync} from 'node:child_process';
import {X509Certificate,createHash} from 'node:crypto';
import {createServer} from 'node:tls';
import {connect} from 'node:net';
import {once} from 'node:events';
import {strict as assert} from 'node:assert';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {startServer} from '../src/server.mjs';

const name='frimas.test';
const pem=execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
  '-nodes','-days','1','-subj','/CN='+name,'-addext','subjectAltName=DNS:'+name,'-keyout','-','-out','-'],
  {encoding:'utf8',stdio:['ignore','pipe','ignore']});
const cert=new X509Certificate(pem.slice(pem.indexOf('-----BEGIN CERTIFICATE-----')));
const pin=createHash('sha256').update(cert.publicKey.export({type:'spki',format:'der'})).digest('base64');
let server,browser;
const connections=new Set();
const proxy=createServer({cert:cert.toString(),key:pem},front=>{
  const back=connect(Number(new URL(server.url).port),'127.0.0.1');
  connections.add(front);
  front.on('error',()=>front.destroy());
  back.on('error',()=>back.destroy());
  front.on('close',()=>{ connections.delete(front); back.destroy(); });
  back.on('close',()=>front.destroy());
  front.pipe(back).pipe(front);
});
proxy.listen(0,'127.0.0.1');
await once(proxy,'listening');
const publicOrigin='https://'+name+':'+proxy.address().port;
let step='setup';
try {
  server=await startServer({port:0,publicOrigin,privateOptions:{reserveMs:1800}});
  browser=await chromium.launch({
    ...(process.env.CHROME_EXECUTABLE ? {executablePath:process.env.CHROME_EXECUTABLE} : {channel:process.env.CHROME_CHANNEL||'chrome'}),
    args:['--no-proxy-server','--host-resolver-rules=MAP '+name+' 127.0.0.1','--ignore-certificate-errors-spki-list='+pin],
  });
  let errors=0,secure=0;
  async function page() {
    const p=await browser.newPage({viewport:{width:1280,height:720}});
    p.setDefaultTimeout(60000);
    p.on('pageerror',()=>errors++);
    p.on('console',m=>{ if (m.type()==='error') errors++; });
    p.on('websocket',ws=>{if (ws.url()==='wss://'+name+':'+proxy.address().port+'/socket') secure++;});
    return p;
  }
  const host=await page();
  await host.addInitScript(()=>{
    // Validate the copy button without touching the user's clipboard.
    Object.defineProperty(navigator,'clipboard',{value:{async writeText(value) {
      window.copyMatched=value===document.getElementById('invite-link').value;
    }}});
  });
  step='create over TLS';
  await host.goto(publicOrigin+'/private/versus',{waitUntil:'domcontentloaded'});
  const field=host.locator('#invite-link');
  await field.waitFor({state:'visible'});
  const first=await field.inputValue();
  assert.ok(first.startsWith(publicOrigin+'/invite/versus/'));
  await host.locator('#copy-invite').click();
  assert.ok(await host.evaluate(()=>window.copyMatched));
  step='renew link';
  await host.locator('#renew-invite').click();
  await host.waitForFunction(value=>document.querySelector('#invite-link').value!==value,first);
  const link=await field.inputValue();
  assert.ok(link.startsWith(publicOrigin+'/invite/versus/'));
  const output=new URL('../output/',import.meta.url);
  await mkdir(output,{recursive:true});
  await host.screenshot({path:output.pathname+'private-waiting.png',mask:[field],maskColor:'#172023'});
  step='join over WSS';
  const guest=await page();
  await guest.goto(link,{waitUntil:'domcontentloaded'});
  await guest.waitForFunction(()=>window.__localMatch?.connection==='playing');
  await host.waitForFunction(()=>window.__localMatch?.state.phase==='live');
  assert.ok(await guest.evaluate(()=>window.__localMatch.seat==='MRC-1' && !location.hash));
  await guest.close();
  step='replace after reservation expiry';
  await host.waitForFunction(()=>window.__localMatch.state.peerReserveMs===0);
  await host.keyboard.press('i');
  await field.waitFor({state:'visible'});
  const next=await field.inputValue();
  assert.ok(next && next!==link);
  await host.keyboard.press('Escape');
  const replacement=await page();
  await replacement.goto(next,{waitUntil:'domcontentloaded'});
  await replacement.waitForFunction(()=>window.__localMatch?.connection==='playing');
  assert.ok(await replacement.evaluate(()=>window.__localMatch.seat==='MRC-1' &&
    window.__localMatch.state.players.filter(p=>!p.human).length===8));
  step='end active room';
  await host.keyboard.press('i');
  await host.locator('#cancel-private').click();
  await host.locator('#cancel-private').click();
  await replacement.waitForFunction(()=>window.__localMatch?.connection==='closed');
  assert.equal(secure,3);
  assert.equal(errors,0);
  console.log('Private HTTPS and WSS passed with three browser contexts, link renewal, replacement and cancellation');
} catch {
  // Browser exceptions may contain the invitation in the navigation URL.
  throw Error('Private TLS check failed at '+step);
} finally {
  await browser?.close();
  for (const conn of connections) conn.destroy();
  proxy.close();
  await server?.close();
}
