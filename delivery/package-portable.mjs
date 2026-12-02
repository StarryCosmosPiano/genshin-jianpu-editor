#!/usr/bin/env node
/** Assemble already-built artifacts. Uses only Node standard-library modules. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReadStream } from 'node:fs';
import { access, chmod, copyFile, cp, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELP = `Assemble the Yuanqin portable browser edition (does not build or download).

node delivery/package-portable.mjs --output PATH [options]
  --editor PATH                Editor source directory (default: project root, one level above delivery/)
  --dist PATH                  Fresh Vite production build (default: EDITOR/dist)
  --qq-adapter PATH            Include built QQ conversion/render adapter
  --windows-runtime PATH      Official Windows x64 node.exe; omitted for Node-on-PATH edition
  --runtime-license PATH      Complete Node.js license; required with --windows-runtime
  --runtime-verification PATH Runtime provenance/checksum JSON (optional)
  --runtime-version VERSION   Runtime version, also read from verification JSON
  --output PATH               New output directory; existing directories are never replaced

Before packaging, run npm run build in the editor source directory (project root by default),
and in the QQ adapter directory if --qq-adapter is supplied.
The Windows runtime is included only in this product directory, never in the source tree.
`;

function parseArgs(argv) {
  const out = {};
  const allowed = new Set(['editor', 'dist', 'qq-adapter', 'windows-runtime', 'runtime-license', 'runtime-verification', 'runtime-version', 'output']);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--help' || argv[i] === '-h') return null;
    const key = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || !allowed.has(key) || !argv[i + 1] || argv[i + 1].startsWith('--') || key in out) {
      throw new Error(`Unknown, duplicate, or incomplete argument: ${argv[i]}`);
    }
    out[key] = argv[++i];
  }
  if (!out.output) throw new Error('--output is required.');
  out.editor = path.resolve(out.editor || path.join(HERE, '..'));
  out.dist = path.resolve(out.dist || path.join(out.editor, 'dist'));
  for (const key of ['output', 'qq-adapter', 'windows-runtime', 'runtime-license', 'runtime-verification']) {
    if (out[key]) out[key] = path.resolve(out[key]);
  }
  if (out['windows-runtime'] && !out['runtime-license']) throw new Error('--runtime-license is required with --windows-runtime.');
  if (!out['windows-runtime'] && (out['runtime-license'] || out['runtime-verification'] || out['runtime-version'])) {
    throw new Error('Runtime metadata requires --windows-runtime.');
  }
  return out;
}

async function exists(file) {
  try { await access(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function requireFile(file) {
  if (!(await stat(file)).isFile()) throw new Error(`Expected a regular file: ${file}`);
}
async function copyInto(source, destination) {
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(source, destination, { recursive: true, dereference: true, errorOnExist: true, force: false });
}
async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Preserve the license texts shipped by installed packages, including nested dependencies.
async function collectDependencyLicenses(nodeModules, destination, group, records) {
  if (!(await exists(nodeModules))) return;
  const licenseName = /^(?:LICEN[CS]ES?(?:[._-].*)?|COPYING(?:[._-].*)?|NOTICE(?:[._-].*)?|THIRD[-_]?PARTY.*NOTICE.*)$/i;
  const seen = new Set();
  async function packageDirectory(directory) {
    const packageFile = path.join(directory, 'package.json');
    if (!(await exists(packageFile))) return;
    const pkg = JSON.parse(await readFile(packageFile, 'utf8'));
    const id = `${pkg.name || path.basename(directory)}@${pkg.version || 'unknown'}`;
    const safeId = id.replace(/[^a-zA-Z0-9._@+-]/g, '_');
    if (seen.has(safeId)) {
      await modulesDirectory(path.join(directory, 'node_modules'));
      return;
    }
    seen.add(safeId);
    const files = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!licenseName.test(entry.name)) continue;
      const relative = `${group}/${safeId}/${entry.name}`;
      await copyInto(path.join(directory, entry.name), path.join(destination, relative));
      files.push(relative);
    }
    records.push({ group, name: pkg.name || path.basename(directory), version: pkg.version || null, license: pkg.license || null, files });
    await modulesDirectory(path.join(directory, 'node_modules'));
  }
  async function modulesDirectory(directory) {
    if (!(await exists(directory))) return;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const child = path.join(directory, entry.name);
      if (entry.name.startsWith('@')) {
        for (const scoped of await readdir(child, { withFileTypes: true })) {
          if (scoped.isDirectory() || scoped.isSymbolicLink()) await packageDirectory(path.join(child, scoped.name));
        }
      } else await packageDirectory(child);
    }
  }
  await modulesDirectory(nodeModules);
}

async function assemble(options) {
  const output = options.output;
  if (await exists(output)) throw new Error(`Output already exists; choose a new directory: ${output}`);
  const distRelative = path.relative(options.dist, output);
  if (distRelative === '' || (!distRelative.startsWith(`..${path.sep}`) && distRelative !== '..' && !path.isAbsolute(distRelative))) {
    throw new Error('Output must be outside the input dist directory.');
  }
  const index = await readFile(path.join(options.dist, 'index.html'), 'utf8');
  const modules = [...index.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)].map(match => match[1]);
  if (!modules.some(src => /^\/?(?:\.\/)?assets\/[^?#]+\.js(?:[?#].*)?$/.test(src))) {
    throw new Error('Expected a Vite build with base "/" or "./". Rebuild editor without a deployment subpath.');
  }
  const editorPackage = JSON.parse(await readFile(path.join(options.editor, 'package.json'), 'utf8'));
  let verification = null;
  let runtime = null;
  if (options['windows-runtime']) {
    const handle = await open(options['windows-runtime'], 'r');
    try {
      const magic = Buffer.alloc(2);
      await handle.read(magic, 0, 2, 0);
      if (magic.toString('ascii') !== 'MZ') throw new Error('The Windows runtime is not a Windows executable.');
    } finally { await handle.close(); }
    await requireFile(options['runtime-license']);
    if ((await stat(options['runtime-license'])).size < 1000) throw new Error('The runtime license appears incomplete.');
    if (options['runtime-verification']) verification = JSON.parse(await readFile(options['runtime-verification'], 'utf8'));
    const hash = await sha256(options['windows-runtime']);
    if (verification?.sha256 && hash !== verification.sha256.toLowerCase()) throw new Error('Runtime SHA-256 does not match the supplied verification record.');
    if (options['runtime-version'] && verification?.version && options['runtime-version'] !== verification.version) throw new Error('Runtime versions disagree.');
    runtime = { platform: verification?.platform || 'windows', version: options['runtime-version'] || verification?.version || null, sha256: hash, bytes: (await stat(options['windows-runtime'])).size };
  }
  if (options['qq-adapter']) {
    for (const item of ['cli.mjs', 'render-browser.js', 'render.mjs', 'render-settings.json', 'package.json', 'upstream/LICENSE',
      'score-video.mjs', 'video-score.mjs', 'video-audio.mjs', 'video-frames.mjs', 'video-process.mjs', 'video-canvas.html']) {
      await requireFile(path.join(options['qq-adapter'], item));
    }
    for (const name of ['playwright', 'playwright-core', 'fflate']) await requireFile(path.join(options['qq-adapter'], 'node_modules', name, 'package.json'));
  }
  await mkdir(path.dirname(output), { recursive: true });
  const staging = `${output}.assembling-${process.pid}`;
  await mkdir(staging); // Do not replace an interrupted run's directory.
  try {
    const excludedDevelopmentFiles = [];
    await cp(options.dist, path.join(staging, 'web'), {
      recursive: true, dereference: true,
      filter(source) {
        const relative = path.relative(options.dist, source);
        const skip = !relative.includes(path.sep) && (/-check\.mjs$/.test(relative) || /^midi-.*-fixture\.mid$/.test(relative) || /^midi-(?:gbk|square)-title\.mid$/.test(relative));
        if (skip) excludedDevelopmentFiles.push(relative);
        return !skip;
      },
    });
    for (const file of ['portable-server.mjs', 'start-unix.sh', 'README-portable.txt']) await copyFile(path.join(HERE, file), path.join(staging, file));
    const windowsLauncher = await readFile(path.join(HERE, 'start-windows.cmd'), 'utf8');
    await writeFile(path.join(staging, 'start-windows.cmd'), windowsLauncher.replace(/\r?\n/g, '\r\n'));
    await chmod(path.join(staging, 'start-unix.sh'), 0o755);
    await chmod(path.join(staging, 'portable-server.mjs'), 0o755);
    await copyInto(path.join(options.editor, 'LICENSE'), path.join(staging, 'LICENSE'));
    await copyInto(path.join(options.editor, 'THIRD_PARTY_NOTICES.md'), path.join(staging, 'THIRD_PARTY_NOTICES.md'));
    await mkdir(path.join(staging, 'licenses'), { recursive: true });
    if (await exists(path.join(HERE, 'licenses'))) await copyInto(path.join(HERE, 'licenses'), path.join(staging, 'licenses', 'additional'));
    const licenseRecords = [];
    await collectDependencyLicenses(path.join(options.editor, 'node_modules'), path.join(staging, 'licenses'), 'editor-dependencies', licenseRecords);
    let adapter = null;
    if (options['qq-adapter']) {
      const qqRoot = options['qq-adapter'];
      const qqDestination = path.join(staging, 'qq-score-editor');
      for (const file of ['cli.mjs', 'render-browser.js', 'render.mjs', 'render-settings.json', 'package.json', 'package-lock.json', 'README.md', 'upstream/LICENSE', 'public/redist',
        'score-video.mjs', 'video-score.mjs', 'video-audio.mjs', 'video-frames.mjs', 'video-process.mjs', 'video-canvas.html']) {
        await copyInto(path.join(qqRoot, file), path.join(qqDestination, file));
      }
      const dependencies = {};
      for (const name of ['playwright', 'playwright-core', 'fflate']) {
        await copyInto(path.join(qqRoot, 'node_modules', name), path.join(qqDestination, 'node_modules', name));
        const pkg = JSON.parse(await readFile(path.join(qqRoot, 'node_modules', name, 'package.json'), 'utf8'));
        dependencies[name] = pkg.version;
      }
      await collectDependencyLicenses(path.join(qqRoot, 'node_modules'), path.join(staging, 'licenses'), 'qq-adapter-dependencies', licenseRecords);
      const pkg = JSON.parse(await readFile(path.join(qqRoot, 'package.json'), 'utf8'));
      adapter = { name: pkg.name, version: pkg.version, dependencies, requiresInstalledBrowser: true, includesHostBot: false,
        includesVideoRenderer: true, videoRenderer: 'standalone-local',
        videoExternalDependencies: ['FluidSynth', 'FFmpeg', 'FFprobe', 'user-provided SF2'] };
    }
    if (runtime) {
      await copyInto(options['windows-runtime'], path.join(staging, 'runtime', 'node.exe'));
      await copyInto(options['runtime-license'], path.join(staging, 'runtime', 'NODE-LICENSE.txt'));
      if (verification) await copyInto(options['runtime-verification'], path.join(staging, 'runtime', 'node-runtime-verification.json'));
    }
    await writeFile(path.join(staging, 'licenses', 'dependency-license-index.json'), `${JSON.stringify(licenseRecords, null, 2)}\n`);
    const info = {
      product: '原琴助手编辑器', edition: 'portable-browser', version: editorPackage.version,
      createdAt: new Date().toISOString(), server: { host: '127.0.0.1', defaultPort: 1420, npmDependencies: [] },
      nodeRuntime: runtime, qqAdapter: adapter, excludedDevelopmentFiles,
      limits: ['Requires a local Chrome/Edge browser for full file access features.', 'The original QQ host is not included. Standalone video export requires separately installed FluidSynth/FFmpeg/FFprobe and a user-provided SF2.', 'This package is a browser edition; the native Tauri installer is delivered separately.'],
    };
    await writeFile(path.join(staging, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`);
    await rename(staging, output);
    console.log(`Portable package assembled: ${output}`);
    console.log(`Edition: ${info.edition}; editor ${info.version}; bundled runtime: ${runtime ? `Node.js ${runtime.version || '(version unspecified)'}` : 'none (requires Node.js on PATH)'}`);
    if (excludedDevelopmentFiles.length) console.log(`Excluded ${excludedDevelopmentFiles.length} regression-check artifacts; use a fresh npm run build for the final package.`);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

try {
  const options = parseArgs(process.argv.slice(2));
  if (!options) console.log(HELP);
  else await assemble(options);
} catch (error) {
  console.error(`Package assembly failed: ${error.message}`);
  process.exitCode = 1;
}
