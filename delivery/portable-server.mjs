#!/usr/bin/env node
/** Local-only launcher for the prebuilt Yuanqin editor. No npm dependencies. */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.musicxml': 'application/vnd.recordare.musicxml+xml', '.mxl': 'application/vnd.recordare.musicxml',
  '.mid': 'audio/midi', '.midi': 'audio/midi', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.onnx': 'application/octet-stream',
  '.sf2': 'application/octet-stream', '.bin': 'application/octet-stream',
};
const BASE_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-cache',
};
function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function sendText(req, res, status, message, headers = {}) {
  const body = Buffer.from(`${message}\n`);
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length, ...headers });
  res.end(req.method === 'HEAD' ? undefined : body);
}
function openUrl(url) {
  // The URL is generated from a bound loopback port, never from request data.
  let executable, args;
  if (process.platform === 'win32') {
    executable = process.env.ComSpec || 'cmd.exe';
    args = ['/d', '/s', '/c', `start "" "${url}"`];
  } else if (process.platform === 'darwin') {
    executable = 'open'; args = [url];
  } else {
    executable = 'xdg-open'; args = [url];
  }
  const child = spawn(executable, args, {
    detached: true, stdio: 'ignore', windowsHide: true,
    // cmd.exe uses its own quote rules; the only command argument is our fixed numeric-port URL.
    windowsVerbatimArguments: process.platform === 'win32',
  });
  child.on('error', () => console.log(`Please open this URL in Chrome or Edge: ${url}`));
  child.unref();
}

/** Start a read-only static server. Tests may set port=0 and openBrowser=false. */
export async function startServer({ root = path.join(HERE, 'web'), port = 1420, openBrowser = false } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Port must be an integer from 0 through 65535.');
  const webRoot = await realpath(root);
  const indexFile = await realpath(path.join(webRoot, 'index.html'));
  if (!inside(webRoot, indexFile) || !(await stat(indexFile)).isFile()) throw new Error('The web/index.html build is missing or invalid.');
  const server = http.createServer(async (req, res) => {
    try {
      const actualPort = server.address()?.port;
      if (req.headers.host !== `127.0.0.1:${actualPort}` && req.headers.host !== `localhost:${actualPort}`) {
        return sendText(req, res, 403, 'Forbidden host. Open the displayed local URL.');
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(req, res, 405, 'Read-only server.', { Allow: 'GET, HEAD' });
      // Inspect the original request target BEFORE URL parsing can remove dot segments.
      const raw = (req.url || '').split('?')[0];
      if (!raw.startsWith('/') || raw.startsWith('//')) return sendText(req, res, 400, 'Invalid request path.');
      let decoded;
      try { decoded = decodeURIComponent(raw); } catch { return sendText(req, res, 400, 'Invalid path encoding.'); }
      if (decoded.includes('\\') || decoded.includes('\0') || decoded.includes(':') || decoded.split('/').some(part => part === '..' || part === '.')) {
        return sendText(req, res, 403, 'Forbidden path.');
      }
      const requested = path.resolve(webRoot, `.${decoded}`);
      if (!inside(webRoot, requested)) return sendText(req, res, 403, 'Forbidden path.');
      let resolved;
      try {
        resolved = await realpath(requested);
        if (!inside(webRoot, resolved)) return sendText(req, res, 403, 'Forbidden path.');
        const info = await stat(resolved);
        if (info.isDirectory()) {
          resolved = await realpath(path.join(resolved, 'index.html'));
          if (!inside(webRoot, resolved)) return sendText(req, res, 403, 'Forbidden path.');
        }
        const fileInfo = await stat(resolved);
        if (!fileInfo.isFile()) return sendText(req, res, 404, 'Not found.');
        const headers = {
          ...BASE_HEADERS,
          'Content-Type': MIME[path.extname(resolved).toLowerCase()] || 'application/octet-stream',
          'Content-Length': fileInfo.size,
        };
        res.writeHead(200, headers);
        if (req.method === 'HEAD') return res.end();
        const stream = createReadStream(resolved);
        stream.on('error', () => res.destroy());
        res.on('close', () => stream.destroy());
        stream.pipe(res);
      } catch (error) {
        if (res.headersSent) return res.destroy();
        if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) return sendText(req, res, 404, 'Not found.');
        throw error;
      }
    } catch (error) {
      console.error('Request failed:', error.message);
      if (!res.headersSent) sendText(req, res, 500, 'Could not read the requested file.');
      else res.destroy();
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  // Prefer the normal origin, then nearby ports; an OS-assigned free port is the last fallback.
  const candidates = port === 0 ? [0] : [...Array.from({ length: Math.min(10, 65536 - port) }, (_, i) => port + i), 0];
  for (const candidate of candidates) {
    try {
      await new Promise((resolve, reject) => {
        const onError = error => { server.off('listening', onListening); reject(error); };
        const onListening = () => { server.off('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen({ host: '127.0.0.1', port: candidate, exclusive: true });
      });
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || candidate === 0) throw error;
    }
  }
  const actualPort = server.address().port;
  const url = `http://127.0.0.1:${actualPort}/`;
  if (openBrowser) openUrl(url);
  return { server, url, port: actualPort, root: webRoot };
}

function parseArgs(argv) {
  const options = { root: path.join(HERE, 'web'), port: 1420, openBrowser: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-open') options.openBrowser = false;
    else if (arg === '--root' && argv[i + 1]) options.root = path.resolve(argv[++i]);
    else if (arg === '--port' && argv[i + 1] && /^\d+$/.test(argv[i + 1])) options.port = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') return null;
    else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  return options;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (!options) {
      console.log('node portable-server.mjs [--root PATH] [--port 1420] [--no-open]');
    } else {
      const result = await startServer(options);
      console.log('\nYuanqin Editor - portable browser edition');
      console.log(`Open in Chrome / Edge: ${result.url}`);
      console.log('Keep this window open. Press Ctrl+C to stop.\n');
      console.log(`YUANQIN_READY ${JSON.stringify({ url: result.url, port: result.port, host: '127.0.0.1' })}`);
      let closing = false;
      const shutdown = () => {
        if (closing) return;
        closing = true;
        result.server.close(() => process.exit(0));
        result.server.closeIdleConnections?.();
        const timer = setTimeout(() => { result.server.closeAllConnections?.(); process.exit(0); }, 1500);
        timer.unref();
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    }
  } catch (error) {
    console.error(`Could not start Yuanqin Editor: ${error.message}`);
    console.error('Extract the complete archive first; web/index.html must be beside the launcher.');
    process.exitCode = 1;
  }
}
