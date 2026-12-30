import {supportsMission} from './missions.mjs';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {serve,matchURL,invitationMap} from './http.mjs';
import {DEFUSAL_MAPS,RESCUE_MAPS} from './game.mjs';
import {isFrimasAsset} from './frimas-assets.mjs';

const cookie='__Host-frimas';
const entry=new Map(['html','js','css'].map((ext,i)=>[
  '/entry.'+ext,{type:['text/html','text/javascript','text/css'][i],
                data:readFileSync(new URL('../public/entry.'+ext,import.meta.url))}
]));
const invitation=/^\/(?:invite|watch)\/(coop|versus)\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function httpsOrigin(input) {
  const url=new URL(input);
  if (url.protocol!=='https:' || url.origin!==input)
    throw TypeError('Expected one exact HTTPS origin without a path');
  return url;
}

function authorized(req,rooms) {
  const pairs=(req.headers.cookie || '').split(';').map(s=>s.trim()).filter(s=>s.startsWith(cookie+'='));
  if (pairs.length!==1) return;
  return rooms.authorized(pairs[0].slice(cookie.length+1));
}

function matchPage(grant) {
  return matchURL(grant.mode,grant.spectator===true ? 'viewer' : 'guest',grant.room,null,grant.mapId,grant.variant);
}

async function admit(req,res,rooms) {
  if (req.headers['content-type']?.split(';')[0]!=='application/json') return res.writeHead(415).end();
  if (Number(req.headers['content-length'])>512) return res.writeHead(413).end();
  const chunks=[];
  let size=0;
  for await (const chunk of req) {
    size+=chunk.length;
    if (size>512) return res.writeHead(413).end();
    chunks.push(chunk);
  }
  let body;
  try { body=JSON.parse(Buffer.concat(chunks).toString()); } catch {}
  if (!body || typeof body!=='object' || typeof body.invite!=='string' || !/^[\w-]{43}$/.test(body.invite) ||
      typeof body.room!=='string' || typeof body.mode!=='string' ||
      !supportsMission(body.mapId===undefined ? 'frontenac' : body.mapId,body.variant) ||
      ('spectator' in body && body.spectator!==true) ||
      Object.keys(body).some(k=>!['invite','room','mode','mapId','variant','spectator'].includes(k)))
    return res.writeHead(400).end();
  // Tabs share the HttpOnly cookie. Reject a second admission before it
  // consumes the link or overwrites a live player's reconnect credential.
  if (authorized(req,rooms)) return res.writeHead(409).end();
  const grant=rooms.redeem(body);
  if (!grant || (grant.spectator===true)!==(body.spectator===true)) return res.writeHead(403).end();
  res.setHeader('Set-Cookie',cookie+'='+grant.key+'; Path=/; Secure; HttpOnly; SameSite=Strict');
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({location:matchPage(grant)}));
}

// Only this second listener is forwarded. No route on it can create a
// match, reach the host launcher or select another simulation.
export async function guestServer({origin,rooms,upgrade,port=0}) {
  let external;
  let attempts=0,windowStart=performance.now();
  const validHost=req=>external && req.headers.host===external.host;
  async function handle(req,res) {
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
    const deny=()=>res.writeHead(403).end();
    if (!validHost(req) || !req.url.startsWith('/') || req.url.startsWith('//')) return deny();
    const baseline="default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; script-src 'self'; ";
    res.setHeader('Content-Security-Policy',baseline+"style-src 'self'; img-src data:; connect-src 'self'");
    if (req.url==='/admit' && req.method==='POST') {
      if (req.headers.origin!==external.origin) return deny();
      // Global limit on admission attempts, independent of forwarded IP headers.
      const now=performance.now();
      if (now-windowStart>10000) { windowStart=now; attempts=0; }
      if (++attempts>40) return res.writeHead(429,{'Retry-After':'10'}).end();
      return admit(req,res,rooms);
    }
    if (req.method!=='GET' && req.method!=='HEAD') return res.writeHead(405).end();
    const route=req.url.split('?',1)[0];
    const allowed=invitation.test(route) &&
      (route===req.url || DEFUSAL_MAPS.some(id=>req.url===route+'?map='+id) ||
       RESCUE_MAPS.some(id=>req.url===route+(id==='frontenac' ? '?' : '?map='+id+'&')+'variant=hostage'));
    const page=allowed ? entry.get('/entry.html') :
      ['/entry.js','/entry.css'].includes(req.url) && entry.get(req.url);
    if (page) {
      res.setHeader('Content-Type',page.type+'; charset=utf-8');
      if (allowed) {
        const id=new URL(req.url,external).searchParams.get('map') ?? 'frontenac';
        return res.end(page.data.toString().replace('<!-- invitation map -->',()=>invitationMap(id)));
      }
      return res.end(page.data);
    }
    const grant=authorized(req,rooms);
    if (!grant) return deny();
    let path;
    try {
      const url=new URL(req.url,external);
      path=decodeURIComponent(url.pathname);
      if (url.origin!==external.origin || req.url.split('?')[0]!==url.pathname ||
          path.includes('\\') || path.split('/').some(part=>part.startsWith('.'))) return deny();
    } catch { return deny(); }
    if (!isFrimasAsset(path)) return deny();
    if (path==='/chokepoint.html' && req.url!==matchPage(grant)) return deny();
    // The Vintage HUD uses dynamic style attributes. Scripts and WebSockets
    // are restricted to this server even after a successful admission.
    res.setHeader('Content-Security-Policy',baseline+
      "style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob: data:; "+
      "font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' blob: wss://"+external.host);
    return serve(req,res,{privateOnly:true,remoteGuest:true});
  }
  const http=createServer({requestTimeout:10000,headersTimeout:10000,maxHeaderSize:8192},(req,res)=>{
    handle(req,res).catch(()=>{ if (!res.headersSent) res.writeHead(400); res.end(); });
  });
  http.maxConnections=96;
  http.on('upgrade',(req,socket,head)=>{
    const grant=validHost(req) && req.headers.origin===external.origin && req.url==='/socket' && authorized(req,rooms);
    if (!grant) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    upgrade(req,socket,head,grant);
  });
  http.listen(port,'127.0.0.1');
  await once(http,'listening');
  const url='http://127.0.0.1:'+http.address().port;
  try {
    // Accept no traffic before the tunnel reports its exact hostname.
    external=httpsOrigin(typeof origin==='function' ? await origin(url) : origin);
    return {http,url,origin:external.origin};
  } catch (error) {
    http.close();
    throw error;
  }
}
