import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../..');
const HOMELAB_DIR = path.join(REPO_ROOT, 'deploy/selfhost/homelab');

interface HarnessOptions {
  freeGb?: number;
  activeSandboxContainers?: string;
  currentSha?: string;
  currentMigHash?: string;
  remoteSha?: string;
  remoteDigest?: string;
  remoteMigHash?: string;
  remoteReqKeys?: string;
  hostConfEnv?: string;
  hostAppEnv?: string;
  upgradeExitCode?: number;
}

function createHarness(opts: HarnessOptions = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-auto-upgrade-'));
  const homeDir = path.join(tmpDir, 'compass-lan-test');
  const binDir = path.join(homeDir, 'bin');
  const mockBinDir = path.join(tmpDir, 'mock-bin');
  const sbxRoot = path.join(homeDir, 'sbx/root');
  const logFile = path.join(tmpDir, 'calls.log');

  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(mockBinDir, { recursive: true });
  fs.mkdirSync(sbxRoot, { recursive: true });
  fs.mkdirSync(path.join(homeDir, 'state'), { recursive: true });

  // Copy real auto-upgrade.sh
  fs.copyFileSync(
    path.join(HOMELAB_DIR, 'bin/auto-upgrade.sh'),
    path.join(binDir, 'auto-upgrade.sh'),
  );
  fs.chmodSync(path.join(binDir, 'auto-upgrade.sh'), 0o755);

  // Stub upgrade.sh to record arguments & exit code
  const upgradeExit = opts.upgradeExitCode ?? 0;
  fs.writeFileSync(
    path.join(binDir, 'upgrade.sh'),
    `#!/usr/bin/env bash
echo "upgrade.sh $*" >> "${logFile}"
exit ${upgradeExit}
`,
    { mode: 0o755 },
  );

  // Write host env files (key names only tested)
  fs.writeFileSync(
    path.join(homeDir, 'app.conf.env'),
    opts.hostConfEnv ?? 'COMPASS_ENV=production\nAUTH_URL=https://compass.ts.net\n',
  );
  fs.writeFileSync(
    path.join(homeDir, 'app.env'),
    opts.hostAppEnv ?? 'AUTH_SECRET=x\nMIGRATION_SECRET=x\nDATABASE_URL=x\nDATABASE_MIGRATION_URL=x\n',
  );

  const freeGb = opts.freeGb ?? 20;
  fs.writeFileSync(
    path.join(mockBinDir, 'df'),
    `#!/usr/bin/env bash
printf 'Avail\\n%sG\\n' "${freeGb}"
`,
    { mode: 0o755 },
  );

  const currentSha = opts.currentSha ?? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const currentMigHash = opts.currentMigHash ?? 'mig-hash-1';
  const remoteSha = opts.remoteSha ?? 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const remoteDigest =
    opts.remoteDigest ??
    'ghcr.io/rbcodelabs/compass@sha256:1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
  const remoteMigHash = opts.remoteMigHash ?? 'mig-hash-1';
  const remoteReqKeys = opts.remoteReqKeys ?? 'AUTH_SECRET,COMPASS_ENV';
  const activeSbx = opts.activeSandboxContainers ?? '';

  fs.writeFileSync(
    path.join(mockBinDir, 'podman'),
    `#!/usr/bin/env bash
echo "podman $*" >> "${logFile}"
if [ "$1" = "--root" ]; then
  printf '%s' "${activeSbx}"
  exit 0
fi
if [ "$1" = "pull" ]; then
  exit 0
fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  ref="$3"
  fmt="$5"
  if [ "$ref" = "localhost/compass-lan-test:current" ]; then
    case "$fmt" in
      *compass.git-sha*) echo "${currentSha}" ;;
      *compass.migrations-sha256*) echo "${currentMigHash}" ;;
      *) echo "" ;;
    esac
    exit 0
  fi
  case "$fmt" in
    *compass.git-sha*) echo "${remoteSha}" ;;
    *compass.migrations-sha256*) echo "${remoteMigHash}" ;;
    *compass.required-env-keys*) echo "${remoteReqKeys}" ;;
    *RepoDigests*) echo "${remoteDigest}" ;;
    *) echo "" ;;
  esac
  exit 0
fi
exit 0
`,
    { mode: 0o755 },
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    COMPASS_HOME: homeDir,
    SBX_ROOT: sbxRoot,
    SBX_RUNROOT: path.join(tmpDir, 'sbx-runroot'),
  };

  return {
    tmpDir,
    homeDir,
    binDir,
    logFile,
    env,
    run(extraEnv: Record<string, string> = {}) {
      return spawnSync('bash', [path.join(binDir, 'auto-upgrade.sh')], {
        env: { ...env, ...extraEnv },
        encoding: 'utf8',
      });
    },
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('homelab auto-upgrade.sh guardrails', () => {
  it('passes bash -n syntax checks on homelab scripts', () => {
    for (const script of ['upgrade.sh', 'auto-upgrade.sh', 'install.sh']) {
      execFileSync('bash', ['-n', path.join(HOMELAB_DIR, 'bin', script)]);
    }
  });

  it('aborts on < 8 GB free disk preflight before pulling', () => {
    const h = createHarness({ freeGb: 7 });
    tempDirs.push(h.tmpDir);

    const res = h.run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('disk preflight failed');
    expect(fs.existsSync(h.logFile)).toBe(false);
  });

  it('defers when an agent sandbox container is in flight', () => {
    const h = createHarness({ activeSandboxContainers: 'abc123456789\n' });
    tempDirs.push(h.tmpDir);

    const res = h.run();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('deferring auto-upgrade');
    const calls = fs.readFileSync(h.logFile, 'utf8');
    expect(calls).not.toContain('podman pull');
    expect(calls).not.toContain('upgrade.sh');
  });

  it('pauses and notifies without upgrading when prisma/migrations changed', () => {
    const h = createHarness({ currentMigHash: 'mig-old', remoteMigHash: 'mig-new' });
    tempDirs.push(h.tmpDir);
    const notifyLog = path.join(h.tmpDir, 'notify.log');

    const res = h.run({
      COMPASS_NOTIFY_CMD: `echo "$COMPASS_PAUSE_REASON:$COMPASS_CANDIDATE_SHA" > "${notifyLog}"`,
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toContain('PAUSED auto-upgrade (migrations_changed)');
    expect(fs.existsSync(path.join(h.homeDir, 'state/paused-upgrade.txt'))).toBe(true);
    expect(fs.readFileSync(notifyLog, 'utf8')).toContain('migrations_changed');
    expect(fs.readFileSync(h.logFile, 'utf8')).not.toContain('upgrade.sh');
  });

  it('pauses and notifies when a new required env key is missing from host env files', () => {
    const h = createHarness({ remoteReqKeys: 'AUTH_SECRET,NEW_REQUIRED_FLAG' });
    tempDirs.push(h.tmpDir);

    const res = h.run();
    expect(res.status).toBe(0);
    expect(res.stderr).toContain('PAUSED auto-upgrade (new_required_env)');
    expect(res.stderr).toContain('NEW_REQUIRED_FLAG');
    const paused = fs.readFileSync(path.join(h.homeDir, 'state/paused-upgrade.txt'), 'utf8');
    expect(paused).toContain('reason=new_required_env');
    expect(fs.readFileSync(h.logFile, 'utf8')).not.toContain('upgrade.sh');
  });

  it('calls upgrade.sh with pinned digest and --no-migrate when all guardrails pass', () => {
    const h = createHarness();
    tempDirs.push(h.tmpDir);

    const res = h.run();
    expect(res.status).toBe(0);
    const calls = fs.readFileSync(h.logFile, 'utf8');
    expect(calls).toContain(
      'upgrade.sh --image ghcr.io/rbcodelabs/compass@sha256:1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef --no-migrate',
    );
    expect(
      fs.readFileSync(path.join(h.homeDir, 'state/last-deployed-sha'), 'utf8').trim(),
    ).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  });

  it('records failed SHA and skips it on subsequent ticks', () => {
    const h = createHarness({ upgradeExitCode: 1 });
    tempDirs.push(h.tmpDir);

    const first = h.run();
    expect(first.status).toBe(1);
    expect(
      fs.readFileSync(path.join(h.homeDir, 'state/last-failed-sha'), 'utf8').trim(),
    ).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    fs.writeFileSync(h.logFile, '');
    const second = h.run();
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('skipping previously failed SHA');
    expect(fs.readFileSync(h.logFile, 'utf8')).not.toContain('upgrade.sh');
  });
});
