#!/usr/bin/env node
/**
 * Increments the patch version (+0.0.1) across package.json, backend/package.json,
 * src/app/consts.ts, and backend/consts.js.
 *
 * Usage:
 *   node scripts/bump-version.js          # bumps patch by +0.0.1
 *   node scripts/bump-version.js --set 0.2.1
 */
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const pkgPath = path.join(repoRoot, 'package.json');
const backendPkgPath = path.join(repoRoot, 'backend', 'package.json');
const frontendConstsPath = path.join(repoRoot, 'src', 'app', 'consts.ts');
const backendConstsPath = path.join(repoRoot, 'backend', 'consts.js');

const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const currentVersion = pkg.version || '0.2.0';

let nextVersion;
const setIdx = process.argv.indexOf('--set');
if (setIdx !== -1 && process.argv[setIdx + 1]) {
    nextVersion = process.argv[setIdx + 1].replace(/^v/, '');
} else {
    const parts = currentVersion.split('.').map(n => parseInt(n, 10));
    if (parts.length !== 3 || parts.some(Number.isNaN)) {
        throw new Error(`Invalid semantic version in package.json: ${currentVersion}`);
    }
    parts[2] += 1;
    nextVersion = parts.join('.');
}

const nextTag = `v${nextVersion}`;

pkg.version = nextVersion;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

const backendPkg = JSON.parse(fs.readFileSync(backendPkgPath, 'utf8'));
backendPkg.version = nextVersion;
fs.writeFileSync(backendPkgPath, JSON.stringify(backendPkg, null, 2) + '\n');

const frontendConsts = fs.readFileSync(frontendConstsPath, 'utf8')
    .replace(/CURRENT_VERSION\s*=\s*['"][^'"]+['"]/, `CURRENT_VERSION = '${nextTag}'`);
fs.writeFileSync(frontendConstsPath, frontendConsts);

const backendConsts = fs.readFileSync(backendConstsPath, 'utf8')
    .replace(/CURRENT_VERSION\s*=\s*['"][^'"]+['"]/, `CURRENT_VERSION = '${nextTag}'`);
fs.writeFileSync(backendConstsPath, backendConsts);

console.log(`Version updated: v${currentVersion} -> ${nextTag}`);
