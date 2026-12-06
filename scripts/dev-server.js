// Zero-dependency local dev server: serves public/ and routes /api/party to the
// Vercel function. Usage: npm run dev   (PORT env var, default 3000)

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import handler from '../api/party.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Add the bits of Vercel's req/res helpers the API uses. */
function shim(req, res, url, rawBody) {
  req.query = Object.fromEntries(url.searchParams);
  if (rawBody !== undefined) {
    const ct = req.headers['content-type'] || '';
    if (ct.includes('application/json')) {
      // Mimic Vercel: req.body getter throws on malformed JSON.
      let parsed;
      let error = null;
      try {
        parsed = rawBody ? JSON.parse(rawBody) : undefined;
      } catch (e) {
        error = e;
      }
      Object.defineProperty(req, 'body', {
        get() {
          if (error) throw error;
          return parsed;
        },
      });
    } else {
      req.body = rawBody;
    }
  }
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (obj) => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(obj));
    return res;
  };
  res.send = (body) => {
    if (body !== null && typeof body === 'object' && !Buffer.isBuffer(body)) return res.json(body);
    res.end(body);
    return res;
  };
}

async function tryFile(file) {
  try {
    const s = await stat(file);
    return s.isFile() ? file : null;
  } catch {
    return null;
  }
}

async function resolveStatic(pathname) {
  if (pathname === '/' || /^\/p\/[^/]+\/?$/.test(pathname)) return tryFile(path.join(PUBLIC, 'index.html'));
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const file = path.resolve(PUBLIC, '.' + path.posix.normalize(decoded));
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) return null;
  return (
    (await tryFile(file)) ||
    (await tryFile(file + '.html')) || // cleanUrls
    (await tryFile(path.join(file, 'index.html')))
  );
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/party' || url.pathname === '/api/party/') {
      const rawBody = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readRawBody(req);
      shim(req, res, url, rawBody);
      await handler(req, res);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' }).end('Method not allowed');
      return;
    }
    const file = await resolveStatic(url.pathname);
    if (!file) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    const content = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : content);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Internal error');
  } finally {
    console.log(`${req.method} ${req.url} -> ${res.statusCode}`);
  }
});

server.listen(PORT, () => {
  console.log(`Zetamac 1v1 dev server: http://localhost:${PORT}`);
});
