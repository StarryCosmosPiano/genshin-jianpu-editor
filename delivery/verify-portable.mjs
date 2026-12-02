#!/usr/bin/env node
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { startServer } from './portable-server.mjs';

const temporary = await mkdtemp(path.join(os.tmpdir(), 'yuanqin-portable-'));
const root = path.join(temporary, '中文目录 有空格', 'web');
const servers = [];
let assertions = 0;
const check = (actual, expected, message) => { assert.equal(actual, expected, message); assertions++; };
function request(port, target, { method = 'GET', host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: target, method, headers: { Host: host }, agent: false }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}
try {
  await mkdir(path.join(root, 'assets'), { recursive: true });
  await writeFile(path.join(root, 'index.html'), '<!doctype html><h1>原琴助手</h1>');
  await writeFile(path.join(root, '中文 空格.txt'), '路径测试');
  await writeFile(path.join(root, 'assets', 'test.js'), 'export default 1;');
  await writeFile(path.join(root, 'assets', 'test.wasm'), Buffer.from([0, 97, 115, 109]));
  await writeFile(path.join(root, 'assets', 'test.woff2'), 'font');
  await writeFile(path.join(temporary, 'private.txt'), 'outside document root');
  await symlink(path.join(temporary, 'private.txt'), path.join(root, 'escape.txt'));
  const first = await startServer({ root, port: 0 });
  servers.push(first.server);
  check(first.server.address().address, '127.0.0.1', 'loopback binding');
  const html = await request(first.port, '/');
  check(html.status, 200, 'index status');
  check(html.body, '<!doctype html><h1>原琴助手</h1>', 'UTF-8 index body');
  check(html.headers['content-type'], 'text/html; charset=utf-8', 'HTML MIME');
  check(html.headers['cross-origin-opener-policy'], 'same-origin', 'COOP');
  check(html.headers['cross-origin-embedder-policy'], 'require-corp', 'COEP');
  check(html.headers['x-content-type-options'], 'nosniff', 'nosniff');
  const unicode = await request(first.port, `/${encodeURIComponent('中文 空格.txt')}?x=1`);
  check(unicode.status, 200, 'unicode/space path');
  check(unicode.body, '路径测试', 'unicode/space body');
  const head = await request(first.port, '/', { method: 'HEAD' });
  check(head.status, 200, 'HEAD status');
  check(head.body, '', 'HEAD no body');
  check(head.headers['content-length'], String(Buffer.byteLength(html.body)), 'HEAD full content length');
  for (const [suffix, mime] of [['js', 'text/javascript; charset=utf-8'], ['wasm', 'application/wasm'], ['woff2', 'font/woff2']]) {
    const result = await request(first.port, `/assets/test.${suffix}`);
    check(result.status, 200, `${suffix} status`);
    check(result.headers['content-type'], mime, `${suffix} MIME`);
  }
  for (const target of ['/../private.txt', '/%2e%2e/private.txt', '/assets/%2e%2e/%2e%2e/private.txt', '/%5c..%5cprivate.txt', '/%00', '/C:%5cprivate.txt', '/escape.txt']) {
    check((await request(first.port, target)).status, 403, `blocked path: ${target}`);
  }
  check((await request(first.port, '/%zz')).status, 400, 'invalid escape');
  check((await request(first.port, '//example.com/file')).status, 400, 'absolute/authority request target');
  check((await request(first.port, '/missing-file.js')).status, 404, 'unknown files are not replaced with HTML');
  check((await request(first.port, '/', { host: 'untrusted.example' })).status, 403, 'untrusted Host');
  check((await request(first.port, '/', { host: `localhost:${first.port}` })).status, 200, 'localhost Host');
  const post = await request(first.port, '/', { method: 'POST' });
  check(post.status, 405, 'read-only methods');
  check(post.headers.allow, 'GET, HEAD', 'Allow header');
  const second = await startServer({ root, port: first.port });
  servers.push(second.server);
  check(second.port === first.port, false, 'occupied port fallback');
  check((await request(second.port, '/')).status, 200, 'fallback server usable');
  await assert.rejects(startServer({ root, port: -1 }), /Port must/); assertions++;
  console.log(`PASS: ${assertions} portable-server assertions (loopback, occupied port, UTF-8 paths, MIME, HEAD, traversal/symlinks, Host and methods).`);
} finally {
  await Promise.all(servers.map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); })));
  await rm(temporary, { recursive: true, force: true });
}
