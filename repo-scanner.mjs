#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify, inspect } from 'node:util';
import process from 'node:process';

// Displays as a bare `--` (no quotes) in console.table, unlike a plain string.
const NOT_APPLICABLE = { [inspect.custom]: () => '--' };

const execFileAsync = promisify(execFile);
const GH = 'gh';

const REQUIRED_NPMRC_RULES = {
  'ignore-scripts': 'true',
  'min-release-age': '3',
};

async function gh(args) {
  const { stdout } = await execFileAsync(GH, args, { maxBuffer: 10 * 1024 * 1024 });
  return stdout;
}

const USAGE = `Usage: repo-scanner [owner] [options]

Scans GitHub repos for an owner/org and reports whether each has a
package.json and a compliant .npmrc.

Options:
  -o, --owner <name>     GitHub owner/org to scan (default: bfv)
  -f, --file <path>      File containing repo names to scan (one per line,
                          format "owner/repo"). Overrides --owner discovery.
  --output <file>        Output JSON file path (default: repos.json)
  --concurrency <n>      Number of repos to scan in parallel (default: 8)
  --discover-only        Only list repos, skip package.json/.npmrc checks
  --active               Only scan non-archived repos
  -h, --help             Show this help message

Examples:
  repo-scanner
  repo-scanner --owner myorg --active
  repo-scanner -o myorg --output out.json --concurrency 4
  repo-scanner --file repos.txt
`;

function parseArgs(argv) {
  const cfg = { owner: 'bfv', file: null, output: 'repos.json', concurrency: 8, discoverOnly: false, active: false, help: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--owner' || a === '-o') cfg.owner = argv[++i];
    else if (a === '--file' || a === '-f') cfg.file = argv[++i];
    else if (a === '--output') cfg.output = argv[++i];
    else if (a === '--concurrency') cfg.concurrency = Number(argv[++i]);
    else if (a === '--discover-only') cfg.discoverOnly = true;
    else if (a === '--active') cfg.active = true;
    else if (a === '--help' || a === '-h') cfg.help = true;
    else if (!a.startsWith('-') && !argv.slice(2, i).some(x => x === a)) cfg.owner = a;
  }
  return cfg;
}

async function listRepos(owner) {
  const raw = await gh(['repo', 'list', owner, '--limit', '9999', '--json', 'name,isArchived,isPrivate']);
  const all = JSON.parse(raw);
  if (!Array.isArray(all)) throw new Error('Unexpected output from gh repo list');
  return all.map(r => ({ name: r.name, full_name: `${owner}/${r.name}`, private: r.isPrivate, archived: r.isArchived }));
}

async function reposFromFile(filePath, concurrency) {
  const raw = await fs.readFile(filePath, 'utf8');
  const entries = raw
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));

  return runInBatches(entries, async (fullName) => {
    if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) {
      throw new Error(`Invalid repo entry "${fullName}", expected format "owner/repo"`);
    }
    const raw = await gh(['repo', 'view', fullName, '--json', 'name,owner,isArchived,isPrivate']);
    const info = JSON.parse(raw);
    return { name: info.name, full_name: `${info.owner.login}/${info.name}`, private: info.isPrivate, archived: info.isArchived };
  }, concurrency);
}

function isNotFoundError(err) {
  const text = `${err.stderr || ''}${err.message || ''}`;
  return text.includes('Not Found') || text.includes('HTTP 404') || text.includes('repository is empty');
}

async function hasPackageJson(fullName) {
  try {
    await gh(['api', `/repos/${fullName}/contents/package.json`, '--jq', '.path']);
    return true;
  } catch (err) {
    if (isNotFoundError(err)) return false;
    throw err;
  }
}

function npmrcSatisfiesRules(content) {
  const found = {};
  for (const line of content.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    found[key] = value;
  }
  return Object.entries(REQUIRED_NPMRC_RULES).every(([key, value]) => found[key] === value);
}

async function isNpmOk(fullName) {
  try {
    const raw = await gh(['api', `/repos/${fullName}/contents/.npmrc`, '--jq', '.content']);
    const content = Buffer.from(raw.replace(/\s+/g, ''), 'base64').toString('utf8');
    return npmrcSatisfiesRules(content);
  } catch (err) {
    if (isNotFoundError(err)) return false;
    throw err;
  }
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
  if (cfg.help) {
    console.log(USAGE);
    return;
  }
  const allRepos = cfg.file ? await reposFromFile(cfg.file, cfg.concurrency) : await listRepos(cfg.owner);
  const repos = cfg.active ? allRepos.filter(r => !r.archived) : allRepos;
  const source = cfg.file ? `file ${cfg.file}` : cfg.owner;

  const output = {
    owner: cfg.file ? null : cfg.owner,
    sourceFile: cfg.file || undefined,
    generatedAt: new Date().toISOString(),
    discoverOnly: cfg.discoverOnly,
    count: repos.length,
    repos: cfg.discoverOnly ? repos : await runInBatches(
      repos,
      async (repo) => {
        const hasPackageJsonResult = await hasPackageJson(repo.full_name);
        const npmrcOk = hasPackageJsonResult ? await isNpmOk(repo.full_name) : '--';
        return { ...repo, hasPackageJson: hasPackageJsonResult, npmrcOk };
      },
      cfg.concurrency
    ),
  };

  await fs.writeFile(cfg.output, JSON.stringify(output, null, 2));

  if (cfg.discoverOnly) {
    console.log(`Found ${repos.length} repos for ${source}:`);
    console.table(repos.map(r => ({ name: r.name, full_name: r.full_name, private: r.private, archived: r.archived })));
  } else {
    const nonArchived = output.repos.filter(r => !r.archived);
    const withPkg = nonArchived.filter(r => r.hasPackageJson).length;
    const npmOkCount = nonArchived.filter(r => r.npmrcOk === true).length;
    console.log(`Found ${repos.length} repos for ${source} (${nonArchived.length} non-archived); ${withPkg} have package.json; ${npmOkCount} are npm ok:`);
    console.table(output.repos.map(r => ({ name: r.name, archived: r.archived, hasPackageJson: r.hasPackageJson, npmrcOk: r.npmrcOk === '--' ? NOT_APPLICABLE : r.npmrcOk })));
  }
  console.log(`Report written to ${cfg.output}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
