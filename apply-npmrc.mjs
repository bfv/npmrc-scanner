#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import process from 'node:process';

const execFileAsync = promisify(execFile);
const GH = 'gh';
const NPMRC = 'ignore-scripts=true\nmin-release-age=3\n';

const RULES = {
  'ignore-scripts': 'true',
  'min-release-age': '3',
};

function mergeNpmrc(content) {
  const trimmed = content.trim();
  if (trimmed === '') return NPMRC;
  const keys = Object.keys(RULES);
  const present = new Set();
  const lines = content.split(/\r?\n/).map((line) => {
    const eq = line.indexOf('=');
    if (eq === -1) return line;
    const key = line.slice(0, eq).trim();
    if (keys.includes(key)) {
      present.add(key);
      return `${key}=${RULES[key]}`;
    }
    return line;
  });
  for (const key of keys) {
    if (!present.has(key)) lines.push(`${key}=${RULES[key]}`);
  }
  return lines.join('\n').replace(/\n?$/, '\n');
}

async function gh(args) {
  const { stdout } = await execFileAsync(GH, args, { maxBuffer: 10 * 1024 * 1024 });
  return stdout;
}

function parseArgs(argv) {
  const cfg = { input: 'repos.json', commit: false, concurrency: 8 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--input') cfg.input = argv[++i];
    else if (a === '--commit') cfg.commit = true;
    else if (a === '--concurrency') cfg.concurrency = Number(argv[++i]);
  }
  return cfg;
}

async function getRepoInfo(fullName) {
  try {
    const raw = await gh(['api', `/repos/${fullName}?_=${Date.now()}`, '--jq', '{archived: .archived, default_branch: .default_branch}']);
    return JSON.parse(raw);
  } catch (err) {
    if (err.stderr && err.stderr.includes('Not Found')) return { archived: true, default_branch: 'main' };
    if (err.message && err.message.includes('Not Found')) return { archived: true, default_branch: 'main' };
    throw err;
  }
}

async function getExistingNpmrc(fullName) {
  try {
    const raw = await gh(['api', `/repos/${fullName}/contents/.npmrc`, '--jq', '{sha,content}']);
    const data = JSON.parse(raw);
    const content = data.content ? Buffer.from(data.content, 'base64').toString('utf8') : '';
    return { sha: data.sha, content };
  } catch (err) {
    if (err.stderr && err.stderr.includes('Not Found')) return null;
    if (err.message && err.message.includes('Not Found')) return null;
    throw err;
  }
}

async function requiresSignedCommits(fullName, branch) {
  try {
    const raw = await gh(['api', `/repos/${fullName}/branches/${branch}/protection/required_signatures?_=${Date.now()}`, '--jq', '.enabled']);
    return JSON.parse(raw) === true;
  } catch (err) {
    if (err.stderr && (err.stderr.includes('HTTP 404') || err.stderr.includes('HTTP 403') || err.stderr.includes('Not Found'))) return false;
    if (err.message && (err.message.includes('HTTP 404') || err.message.includes('HTTP 403') || err.message.includes('Not Found'))) return false;
    throw err;
  }
}

async function putNpmrc(fullName, sha, content) {
  const base64 = Buffer.from(content).toString('base64');
  const args = [
    'api',
    `/repos/${fullName}/contents/.npmrc`,
    '--method', 'PUT',
    '-f', 'message=chore: harden .npmrc for npm supply-chain',
    '-f', `content=${base64}`,
  ];
  if (sha) args.push('-f', `sha=${sha}`);
  await gh(args);
}

async function runInBatches(items, fn, limit) {
  const results = [];
  for (let i = 0; i < items.length; i += limit) {
    const chunk = items.slice(i, i + limit);
    const chunkResults = await Promise.all(chunk.map(fn));
    results.push(...chunkResults);
  }
  return results;
}

async function main() {
  const cfg = parseArgs(process.argv);
  const report = JSON.parse(await fs.readFile(cfg.input, 'utf8'));
  const repos = (Array.isArray(report.repos) ? report.repos : []).filter(r => r.hasPackageJson);

  const actions = { created: 0, updated: 0, unchanged: 0, errors: [] };

  const results = await runInBatches(
    repos,
    async (repo) => {
      try {
        const info = await getRepoInfo(repo.full_name);
        if (info.archived) {
          return null;
        }
        if (await requiresSignedCommits(repo.full_name, info.default_branch)) {
          return null;
        }
        const existing = await getExistingNpmrc(repo.full_name);
        if (!existing) {
          if (cfg.commit) await putNpmrc(repo.full_name, null, NPMRC);
          console.log(`[CREATE] ${repo.full_name}`);
          actions.created++;
          return { full_name: repo.full_name, action: 'create' };
        }
        const merged = mergeNpmrc(existing.content);
        if (merged === existing.content) {
          console.log(`[UNCHANGED] ${repo.full_name}`);
          actions.unchanged++;
          return { full_name: repo.full_name, action: 'unchanged' };
        }
        if (cfg.commit) await putNpmrc(repo.full_name, existing.sha, merged);
        console.log(`[UPDATE] ${repo.full_name}`);
        actions.updated++;
        return { full_name: repo.full_name, action: 'update' };
      } catch (err) {
        const message = err.stderr || err.message || String(err);
        console.error(`[ERROR] ${repo.full_name}: ${message.trim()}`);
        actions.errors.push({ full_name: repo.full_name, error: message.trim() });
        return { full_name: repo.full_name, action: 'error', error: message.trim() };
      }
    },
    cfg.concurrency
  );

  const visible = results.filter(r => r !== null);

  const mode = cfg.commit ? 'Committed' : 'Dry-run';
  console.log(`\n${mode} summary:`);
  console.log(`  create:    ${actions.created}`);
  console.log(`  update:    ${actions.updated}`);
  console.log(`  unchanged: ${actions.unchanged}`);
  console.log(`  errors:    ${actions.errors.length}`);

  if (!cfg.commit) {
    console.log('\nThis was a dry-run. Add --commit to apply the changes.');
  }

  await fs.writeFile('apply-npmrc-report.json', JSON.stringify({ mode: cfg.commit ? 'commit' : 'dry-run', summary: actions, results: visible }, null, 2));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
