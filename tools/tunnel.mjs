// Only the guest listener goes through the temporary tunnel. Never pass
// the local launcher's URL or log connector output, cookies or invitations.
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';

const port=Number(process.env.PORT || 8769);
if (!Number.isInteger(port) || port<1 || port>65535) throw Error('Invalid local host port');
const host='http://127.0.0.1:'+port;

if (process.argv.includes('--stop')) {
  const response=await fetch(host+'/stop-internet',{method:'POST',headers:{'X-Chokepoint-Host':'stop'},
    redirect:'error',signal:AbortSignal.timeout(3000)}).catch(()=>null);
  if (response?.status!==204) throw Error('No temporary Frimas host responded on this port');
  console.log('Stopping the temporary Frimas host.');
} else {
  await launch();
}

async function launch() {
  const {startServer}=await import('../src/server.mjs');
  const cached=fileURLToPath(new URL('../.cache/cloudflared',import.meta.url));
  const executable=process.env.CLOUDFLARED || (existsSync(cached) ? cached : 'cloudflared');
  let child,server,watchdog,stopping=false;
  async function stop() {
    if (stopping) return;
    stopping=true;
    clearInterval(watchdog);
    if (child?.exitCode===null && child.signalCode===null) {
      child.kill('SIGTERM');
      setTimeout(()=>child.kill('SIGKILL'),5000).unref();
    }
    await server?.close();
  }
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);

  function tunnel(url) {
    if (url===host || new URL(url).hostname!=='127.0.0.1') throw Error('Expected a separate local guest port');
    return new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error('Cloudflare did not assign a temporary URL within 45 seconds')),45000);
      child=spawn(executable,['tunnel','--no-autoupdate','--metrics','127.0.0.1:0','--url',url],{
        stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH,HOME:process.env.HOME},
      });
      for (const input of [child.stdout,child.stderr]) {
        createInterface({input}).on('line',line=>{
          const match=line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=\s|$)/);
          if (/Registered tunnel connection/.test(line)) console.log('Connected to the Cloudflare edge.');
          if (/ ERR /.test(line)) {
            if (/quic/i.test(line)) console.warn('Connector transport error (QUIC).');
            else if (/timeout/i.test(line)) console.warn('Connector timeout.');
            else if (/dns|lookup|resolve/i.test(line)) console.warn('Connector DNS error.');
          }
          if (match && !/^https:\/\/(?:api|www)\./.test(match[0])) {
            clearTimeout(timeout);
            resolve(match[0]);
          }
        });
      }
      child.once('error',()=>{
        clearTimeout(timeout);
        reject(Error('Cannot start cloudflared. Install it or set CLOUDFLARED to its executable path.'));
      });
      child.once('exit',()=>{
        clearTimeout(timeout);
        reject(Error('The connector stopped before Cloudflare assigned an origin.'));
        if (server && !stopping) {
          console.error('The temporary tunnel stopped. Restart with npm run internet.');
          process.exitCode=1;
          void stop();
        }
      });
    });
  }

  try {
    console.log('Starting a temporary, invite-only Frimas connection…');
    server=await startServer({port,guestOrigin:tunnel,stopInternet:stop});
    if (stopping || child.exitCode!==null || child.signalCode!==null) return await server.close();
    // Let the new DNS name propagate before the OS caches a negative answer.
    await delay(7500);
    let ready=false,reason;
    for (let attempt=0; attempt<50 && !stopping; attempt++) {
      try {
        const entry=await fetch(server.guestOrigin+'/entry.js',{signal:AbortSignal.timeout(4000),redirect:'error'});
        if (entry.ok && (await entry.text()).includes('join-match')) { ready=true; break; }
        reason='HTTP '+entry.status;
        await entry.body?.cancel();
      } catch (err) { reason=err.cause?.code ?? err.name; }
      if (!(attempt%10)) console.log('Waiting for the invitation endpoint ('+reason+')…');
      await delay(2500);
    }
    if (stopping) return;
    if (!ready) throw Error('The HTTPS guest endpoint did not become reachable. Check internet access and try again.');
    console.log('Open '+host+'/ to create a match. Share only the link in the waiting room.');
    console.log('Keep this computer awake. Stop with Ctrl+C or npm run internet:stop. Auto-stop after two hours with no rooms.');
    let lastActive=performance.now();
    watchdog=setInterval(()=>{
      if (server.active) lastActive=performance.now();
      if (performance.now()-lastActive>=2*60*60*1000) void stop();
    },30000);
  } catch (error) {
    await stop();
    if (error.code==='EADDRINUSE') console.error('Local port already in use. Set PORT to select another one.');
    else console.error(error.message);
    process.exitCode=1;
  }
}
