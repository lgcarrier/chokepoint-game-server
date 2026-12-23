// Loopback-only QA. Apply the same /wire delays to the page and its Workers.
// Keep the proxy origin on forwarded requests for the preview's same-origin
// check. Never accept an upstream host, follow redirects, or log bodies.
import {createServer,request} from 'node:http';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';

export function previewOrigin(port=process.env.CHOKEPOINT_PREVIEW_PORT??19780) {
  if (!/^\d+$/.test(String(port)) || Number(port)<1 || Number(port)>65535)
    throw Error('Expected a local preview port');
  return 'http://127.0.0.1:'+Number(port);
}

export async function startWireProxy({port,delay,jitter=0,seed=10}) {
  const target=new URL(previewOrigin(port));
  if (!(Number.isFinite(delay) && delay>=0 && Number.isFinite(jitter) && jitter>=0 && jitter<=delay))
    throw Error('Invalid simulated delay');
  let randomState=seed,sample;
  function random() {
    randomState=(Math.imul(randomState,1664525)+1013904223)>>>0;
    return randomState/4294967296;
  }
  const server=createServer(async(req,res)=>{
    if (req.headers.host!==host || !req.url.startsWith('/') || req.url.startsWith('//') ||
        (req.method==='POST' && (req.url!=='/wire' || req.headers.origin!==origin))) {
      res.writeHead(403).end();
      return;
    }
    const measured=req.url==='/wire' && req.method==='POST';
    const up=measured ? delay+(random()*2-1)*jitter : 0;
    const down=measured ? delay+(random()*2-1)*jitter : 0;
    const drop=measured && random()<(sample?.loss??0);
    if (measured && sample) sample.requests++;
    if (drop) sample.injectedFailures++;
    if (up) await sleep(up);
    if (res.destroyed) return;
    if (drop) {
      // A broken socket can trigger a transparent browser retry. Return
      // an explicit HTTP failure after the simulated round trip instead.
      req.resume();
      if (down) await sleep(down);
      if (!res.destroyed) res.writeHead(503,{'Content-Type':'application/json','Cache-Control':'no-store'}).end('{}');
      return;
    }
    const headers={...req.headers};
    delete headers.authorization;
    delete headers.cookie;
    delete headers['proxy-authorization'];
    const upstream=request({hostname:target.hostname,port:target.port||80,path:req.url,method:req.method,headers},
      async response=>{
        response.on('error',()=>res.destroy());
        if (down) await sleep(down);
        if (res.destroyed) return response.resume();
        res.writeHead(response.statusCode,response.headers);
        response.pipe(res);
      });
    upstream.on('error',()=>res.destroy());
    res.on('close',()=>{if (!res.writableFinished) upstream.destroy()});
    req.pipe(upstream);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin=previewOrigin(server.address().port),host=new URL(origin).host;
  return {
    origin,
    begin(loss) {
      randomState=seed;
      sample={loss,requests:0,injectedFailures:0};
    },
    end() {
      const result=sample;
      sample=undefined;
      return result;
    },
    close() {server.close();server.closeAllConnections()},
  };
}
