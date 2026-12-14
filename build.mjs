#!/usr/bin/env node
/**
 * Zero-dependency production bundler for the Nifty 50 24-Factor Option Scanner.
 * Bundles ES modules from web/src/ + CSS from web/styles/ into content-hashed dist/ assets.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(ROOT, 'web');
const DIST_DIR = path.join(ROOT, 'dist');
const ASSETS_DIR = path.join(DIST_DIR, 'assets');

fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(ASSETS_DIR, { recursive: true });

// 1. Validate individual ES modules first
const modules = ['api.js', 'twin-navigation.js', 'chart.js', 'payoff.js', 'signal-audit.js', 'customize.js', 'app.js'];
for (const mod of modules) {
  const full = path.join(WEB_DIR, 'src', mod);
  execFileSync(process.execPath, ['--check', full], { stdio: 'inherit' });
}

// 2. Concatenate ES modules in dependency order (stripping local import/export statements)
const bundledParts = modules.map((mod) => {
  let code = fs.readFileSync(path.join(WEB_DIR, 'src', mod), 'utf8');
  code = code.replace(/^import\s+[\s\S]*?from\s+['"]\.\/[^'"]+['"];\s*$/gm, '');
  code = code.replace(/^export\s+(async\s+)?(function|const|let|var|class)\s+/gm, '$1$2 ');
  return `/* --- ${mod} --- */\n${code.trim()}`;
});

const jsBundle = `(() => {\n'use strict';\n${bundledParts.join('\n\n')}\n})();\n`;
const jsHash = crypto.createHash('sha256').update(jsBundle).digest('hex').slice(0, 8);
const jsFile = `app.${jsHash}.js`;
const jsOutPath = path.join(ASSETS_DIR, jsFile);
fs.writeFileSync(jsOutPath, jsBundle, 'utf8');

// Syntax-verify final production bundle
execFileSync(process.execPath, ['--check', jsOutPath], { stdio: 'inherit' });

// 3. Process & hash CSS
const rawCss = fs.readFileSync(path.join(WEB_DIR, 'styles', 'main.css'), 'utf8');
const cssBundle = rawCss.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\n{3,}/g, '\n\n').trim() + '\n';
const cssHash = crypto.createHash('sha256').update(cssBundle).digest('hex').slice(0, 8);
const cssFile = `app.${cssHash}.css`;
fs.writeFileSync(path.join(ASSETS_DIR, cssFile), cssBundle, 'utf8');

// 4. Emit production dist/index.html
const htmlTemplate = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
const htmlOut = htmlTemplate
  .replace('__CSS_PATH__', `/assets/${cssFile}`)
  .replace('__JS_PATH__', `/assets/${jsFile}`)
  .replace('type="module" ', '');
fs.writeFileSync(path.join(DIST_DIR, 'index.html'), htmlOut, 'utf8');

console.log(`[build] dist/index.html (${(htmlOut.length / 1024).toFixed(1)} KB)`);
console.log(`[build] dist/assets/${cssFile} (${(cssBundle.length / 1024).toFixed(1)} KB)`);
console.log(`[build] dist/assets/${jsFile} (${(jsBundle.length / 1024).toFixed(1)} KB)`);
console.log('[build] Production bundle verified and ready.');
