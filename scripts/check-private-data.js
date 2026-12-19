#!/usr/bin/env node
/**
 * check-private-data.js - Guard against committing personal data
 *
 * Usage:
 *   node scripts/check-private-data.js            # check all tracked files
 *   node scripts/check-private-data.js --staged   # check staged files (pre-commit hook)
 *
 * Exits 1 if any personal file path or sensitive value is found.
 */

const { execSync } = require('child_process');
const fs = require('fs');

const staged = process.argv.includes('--staged');

// Paths that must never be tracked (personal data, credentials, local state)
const FORBIDDEN_PATHS = [
    /^\.env$/,
    /^\.secure-store$/,
    /^data\//,
    /^temp_.*\.json$/,
    /^wisdom\.json$/,
    /^screencaps\//,
    /^Options Tab\.png$/,
    /^images\/Screenshot_/,
    /^examples\/.*\.json$/,
    /^saved_positions\//,
    /^outputs\//,
    /^dist\//,
    /^backups\//,
    /^exports\//,
    /^server_output\.txt$/,
    /\.wheelhouse\.json$/,
    /^wheelhouse_backup.*\.json$/,
    /\.(db|sqlite|sqlite3)(-wal|-shm)?$/,
    /\.log$/,
    /^wheelhouse-streamer\/schwab_token\.json$/,
    /^wheelhouse-streamer\/venv\//
];

// Content patterns that indicate real account data or credentials
const SENSITIVE_CONTENT = [
    { name: 'raw account number', re: /"accountNumber"\s*:\s*"\d{6,}"/ },
    { name: 'account hash', re: /"hashValue"\s*:\s*"[A-Za-z0-9]{10,}"/ },
    { name: 'access token', re: /"accessToken"\s*:\s*"[^"]{20,}"/ },
    { name: 'refresh token', re: /"refresh_token"\s*:\s*"[^"]{10,}"/ },
    { name: 'secret assignment', re: /(SCHWAB_APP_SECRET|SCHWAB_REFRESH_TOKEN|GROK_API_KEY|OPENAI_API_KEY|TELEGRAM_BOT_TOKEN|POLYGON_API_KEY)[ \t]*=[ \t]*[A-Za-z0-9_\-]{12,}/ }
];

const TEXT_EXT = /\.(js|mjs|cjs|json|md|txt|html|css|py|bat|sh|yml|yaml|env|example)$/i;

function git(args) {
    return execSync(`git ${args}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function listFiles() {
    if (staged) {
        return git('diff --cached --name-only --diff-filter=ACMR').split(/\r?\n/).filter(Boolean);
    }
    return git('ls-files').split(/\r?\n/).filter(Boolean);
}

function readContent(file) {
    if (staged) {
        try {
            return git(`show :${JSON.stringify(file)}`);
        } catch {
            return '';
        }
    }
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return '';
    }
}

const files = listFiles();
const problems = [];

for (const file of files) {
    const normalized = file.replace(/\\/g, '/');
    if (FORBIDDEN_PATHS.some(re => re.test(normalized))) {
        problems.push(`FORBIDDEN PATH: ${file}`);
        continue;
    }
    if (!TEXT_EXT.test(normalized) || normalized === 'package-lock.json') continue;
    const content = readContent(file);
    for (const { name, re } of SENSITIVE_CONTENT) {
        if (re.test(content)) {
            problems.push(`SENSITIVE CONTENT (${name}): ${file}`);
        }
    }
}

if (problems.length) {
    console.error('\n[PRIVATE-DATA-GUARD] Blocked: personal data must stay in data/ (gitignored).\n');
    problems.forEach(p => console.error('  - ' + p));
    console.error('\nMove the file into data/ or remove the sensitive value, then try again.\n');
    process.exit(1);
}

console.log(`[PRIVATE-DATA-GUARD] OK - ${files.length} ${staged ? 'staged' : 'tracked'} file(s) checked, no personal data found.`);

