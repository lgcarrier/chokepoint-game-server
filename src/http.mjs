import {supportsMission} from './missions.mjs';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dist, modes, seed, gameBuild, protocol, multiplayerMaps, DEFUSAL_MAPS, RESCUE_MAPS } from './game.mjs';

const assets = fileURLToPath(new URL('../public',import.meta.url));
const clientFiles = new Set(['/local/match-menu.js','/local/match-options.js','/local/client.js','/local/connection.js','/local/client.css','/local/view.js','/local/observer.js','/local/reconciliation.js','/local/private.js','/local/private.css','/local/lobby.js','/local/lobby.css']);
const types = {'.js':'text/javascript','.json':'application/json','.html':'text/html','.css':'text/css',
  '.webp':'image/webp','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml',
  '.ogg':'audio/ogg','.wav':'audio/wav','.mp3':'audio/mpeg','.woff2':'font/woff2','.woff':'font/woff'};

const escapeHTML=value=>value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const names=new Map(multiplayerMaps.map(({id,names})=>[id,{en:escapeHTML(names.en),fr:escapeHTML(names.fr)}]));
const mapOptions=Array.from(names,([id,{en,fr}])=>
  '<option value="'+escapeHTML(id)+'" data-fr="'+fr+'">'+en+'</option>').join('\n        ');

export function invitationMap(id) {
  const {en,fr}=names.get(id);
  return '<strong id="map" data-en="'+en+'" data-fr="'+fr+'">'+en+'</strong>';
}

export function matchURL(mode,access,room,lang,mapId='frontenac',variant='defusal') {
  const params = new URLSearchParams({map:mapId,variant,localMatch:mode,seed,dbg:1,
    spectator:1,manual:1,cam:'fpv',rules:'chokepoint',
    bots:'tactical',policy:'scripted',...(mapId==='frontenac' && {layer:'coastal-wind',hour:12})});
  if (access) params.set('private',access);
  if (room) params.set('room',room);
  if (lang==='fr' || lang==='en') params.set('lang',lang);
  return '/chokepoint.html?'+params;
}

export async function serve(req,res,{privateOnly=false,guestOrigin,remoteGuest=false}={}) {
  const send = status=>res.writeHead(status).end();
  if (!['GET','HEAD'].includes(req.method)) return send(405);
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Referrer-Policy','no-referrer');
  try {
    const url = new URL(req.url,'http://127.0.0.1');
    const path = decodeURIComponent(url.pathname);
    const mode=path.slice(1);
    const create=/^\/private\/(coop|versus)$/.exec(path);
    const join=/^\/(invite|watch)\/(coop|versus)\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(path);
    const mapId=url.searchParams.get('map') ?? 'frontenac';
    const variant=url.searchParams.get('variant') ?? 'defusal';
    const match=path==='/chokepoint.html' && modes.has(url.searchParams.get('localMatch'));
    if ((create || join || modes.has(mode) || match) && !supportsMission(mapId,variant)) return send(400);
    if (create || join) {
      const access=create ? 'host' : join[1]==='watch' ? 'watch' : 'join';
      const location=matchURL(create?.[1] ?? join[2],access,join?.[3],url.searchParams.get('lang'),mapId,variant);
      const fair=create?.[1]==='versus' && url.searchParams.get('fair')==='1';
      return res.writeHead(302,{Location:location+(fair?'&fair=1':'')}).end();
    }
    if (!privateOnly && modes.has(mode)) return res.writeHead(302,{Location:matchURL(mode,null,null,null,mapId,variant)}).end();
    const lobby=path==='/' || path==='/private';
    const local = lobby || clientFiles.has(path);
    const root = local ? assets : dist;
    const file = await realpath(resolve(root,lobby ? 'lobby.html' : local ? path.slice('/local/'.length) : '.'+path));
    if (!file.startsWith(root+sep)) return send(403);
    if (remoteGuest && file!==resolve(root,local ? path.slice('/local/'.length) : '.'+path)) return send(403);
    const info = await stat(file);
    if (!info.isFile()) return send(404);
    if (remoteGuest && path!=='/chokepoint.html') {
      // Revalidate cached textures/audio with the live grant before reuse.
      // A reload needn't redownload the entire build during seat recovery.
      const tag='W/"'+info.size+'-'+Math.floor(info.mtimeMs)+'"';
      res.setHeader('Cache-Control','private, no-cache');
      res.setHeader('ETag',tag);
      if (req.headers['if-none-match']===tag) return send(304);
    }
    res.setHeader('Content-Type',types[extname(file)] ?? 'application/octet-stream');
    // Only the local host gets the public invitation origin. It comes
    // from the server configuration, never from a forwarded HTTP header.
    const internet=guestOrigin ? '<meta name="chokepoint-invitations" content="'+guestOrigin+'">' : '';
    const version='<meta name="chokepoint-network" content="'+protocol+'-'+gameBuild+'">';
    if (lobby) {
      const html=(await readFile(file,'utf8')).replace('<!-- map options -->',()=>mapOptions)
        .replace('id="variant"','id="variant" data-defusal="'+DEFUSAL_MAPS.join(' ')+'" data-rescue="'+RESCUE_MAPS.join(' ')+'"');
      return res.end(html.replace('</head>',version+internet+'</head>'));
    }
    if (match) {
      const privateMatch=remoteGuest || ['host','join','play','watch'].includes(url.searchParams.get('private'));
      if (privateOnly && !privateMatch) return send(404);
      const page = await readFile(file,'utf8');
      const marker=privateMatch ? '<meta name="chokepoint-private" content="1"><link rel="stylesheet" href="/local/private.css">' : '';
      const boot = version+internet+marker+'<link rel="stylesheet" href="/local/client.css">\n'+
        '<script type="module" src="/local/client.js"></script>\n';
      return res.end(page.replace('</head>',boot+'</head>'));
    }
    res.setHeader('Content-Length',info.size);
    if (req.method==='HEAD') return res.end();
    const stream = createReadStream(file);
    stream.on('error',()=>res.destroy());
    res.on('close',()=>stream.destroy());
    stream.pipe(res);
  } catch { send(404); }
}
