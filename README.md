# npmrc-scanner

Tools to audit and harden `.npmrc` settings (npm supply-chain protections) across GitHub repos in an org.

Requires the [GitHub CLI](https://cli.github.com/) (`gh`) installed and authenticated (`gh auth login`).

## Commands

### `repo-scanner.mjs`

Scans repos for an owner/org and reports whether each has a `package.json` and a compliant `.npmrc` (`ignore-scripts=true`, `min-release-age=3`). Writes a JSON report used as input for `apply-npmrc.mjs`.

```
node repo-scanner.mjs [owner] [options]
```

**Options:**

| Flag | Description | Default |
|---|---|---|
| `-o, --owner <name>` | GitHub owner/org to scan | `bfv` |
| `-f, --file <path>` | File with repo names to scan, one `owner/repo` per line (overrides `--owner` discovery) | |
| `--output <file>` | Output JSON file path | `repos.json` |
| `--concurrency <n>` | Number of repos to scan in parallel | `8` |
| `--discover-only` | Only list repos, skip `package.json`/`.npmrc` checks | off |
| `--active` | Only scan non-archived repos | off |
| `-h, --help` | Show usage help | |

**Examples:**

```
node repo-scanner.mjs
node repo-scanner.mjs --owner myorg --active
node repo-scanner.mjs -o myorg --output out.json --concurrency 4
node repo-scanner.mjs --file repos.txt
```

`repos.txt` format (plain text, one repo per line):

```
bfv/npmrc-scanner
bfv/some-other-repo
```

**Output** (`repos.json` by default): per-repo `hasPackageJson` and `npmrcOk` flags, plus a summary table printed to the console. `npmrcOk` is only `true`/`false` when `hasPackageJson` is `true`; otherwise it is `--`.

### `apply-npmrc.mjs`

Reads a `repo-scanner.mjs` report and creates/updates `.npmrc` in each repo that has a `package.json`, adding the required rules (`ignore-scripts=true`, `min-release-age=3`) without touching other existing settings. Skips archived repos and repos whose default branch requires signed commits (since the API can't push unsigned commits there).

```
node apply-npmrc.mjs [options]
```

**Options:**

| Flag | Description | Default |
|---|---|---|
| `--input <file>` | Path to the `repo-scanner.mjs` JSON report | `repos.json` |
| `--commit` | Actually write changes to GitHub (otherwise dry-run) | off |
| `--concurrency <n>` | Number of repos to process in parallel | `8` |

**Examples:**

```
node apply-npmrc.mjs                  # dry-run against repos.json
node apply-npmrc.mjs --commit         # apply changes for real
node apply-npmrc.mjs --input out.json --commit --concurrency 4
```

**Output** (`apply-npmrc-report.json`): per-repo action (`create`/`update`/`unchanged`/`error`) plus a summary, and mode (`dry-run` or `commit`).

## Typical workflow

```
node repo-scanner.mjs --owner myorg --active
node apply-npmrc.mjs                 # review dry-run output
node apply-npmrc.mjs --commit        # apply for real
```
