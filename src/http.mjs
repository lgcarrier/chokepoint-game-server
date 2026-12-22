import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dist, modes, seed } from './game.mjs';

const assets = fileURLToPath(new URL('../public',import.meta.url));
const clientFiles = new Set(['/local/client.js','/local/client.css','/local/view.js','/local/reconciliation.js']);
const types = {'.js':'text/javascript','.json':'application/json','.html':'text/html','.css':'text/css',
  '.webp':'image/webp','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml',
  '.ogg':'audio/ogg','.wav':'audio/wav','.mp3':'audio/mpeg','.woff2':'font/woff2','.woff':'font/woff'};

function matchURL(mode) {
  const params = new URLSearchParams({map:'frontenac',variant:'defusal',localMatch:mode,seed,dbg:1,
    spectator:1,manual:1,cam:'fpv',q:'high',dynres:0,rules:'chokepoint',
    bots:'tactical',policy:'scripted',layer:'coastal-wind',hour:12});
  return '/chokepoint.html?'+params;
}

export async function serve(req,res) {
  const send = status=>res.writeHead(status).end();
  if (!['GET','HEAD'].includes(req.method)) return send(405);
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Frame-Options','DENY');
  try {
    const url = new URL(req.url,'http://127.0.0.1');
    const path = decodeURIComponent(url.pathname);
    const mode = path==='/' ? 'coop' : path.slice(1);
    if (modes.has(mode)) return res.writeHead(302,{Location:matchURL(mode)}).end();
    const local = clientFiles.has(path);
    const root = local ? assets : dist;
    const file = await realpath(resolve(root,local ? path.slice('/local/'.length) : '.'+path));
    if (!file.startsWith(root+sep)) return send(403);
    const info = await stat(file);
    if (!info.isFile()) return send(404);
    res.setHeader('Content-Type',types[extname(file)] ?? 'application/octet-stream');
    if (path==='/chokepoint.html' && modes.has(url.searchParams.get('localMatch'))) {
      // Keep the official bundle untouched. Only our two local URLs load the controller.
      const page = await readFile(file,'utf8');
      const boot = '<link rel="stylesheet" href="/local/client.css">\n'+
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
