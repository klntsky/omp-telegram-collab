import { execFile } from 'node:child_process';
import path from 'node:path';
import type { AppConfig } from '../../shared/contracts.js';
import { ompArguments } from './arguments.js';
import { childEnvironment } from './environment.js';

// bash dispatch precedes profile bootstrap and env.ts. Run the path-only protocol
// inside the configured launcher, not our environment (wrappers may change HOME).
// https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/cli.ts#L500
const DIRECTORY_PROTOCOL = String.raw`
// Profile activation and refresh retain the selected profile across dotenv loads:
// https://github.com/can1357/oh-my-pi/blob/main/packages/utils/src/dirs.ts#L530-L593
// Dotenv parsing/aliasing and project > agent > root > home empty-value filling:
// https://github.com/can1357/oh-my-pi/blob/main/packages/utils/src/env.ts#L273-L299
// https://github.com/can1357/oh-my-pi/blob/main/packages/utils/src/env.ts#L389-L405
(async () => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const { homedir } = require('node:os');
  const { parseEnv } = require('node:util');
  const env = process.env;
  const home = homedir();
  const normalizeProfile = value => {
    const name = value?.trim();
    if (!name || name === 'default') return undefined;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) || name === '.' || name === '..' || name.endsWith('.') || /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i.test(name)) {
      throw new Error('Invalid OMP profile');
    }
    return name;
  };
  const root = profile => path.join(home, env.PI_CONFIG_DIR || '.omp', ...(profile ? ['profiles', profile] : []));
  const explicit = JSON.parse(process.argv[1]);
  let inheritedProfile;
  try { inheritedProfile = normalizeProfile(env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE); }
  catch (error) { if (explicit === null) throw error; }
  let legacyProfile;
  try { legacyProfile = normalizeProfile(env.PI_PROFILE); } catch {}
  let baseline = env.PI_CODING_AGENT_DIR;
  if ((inheritedProfile || legacyProfile) && baseline === path.join(root(inheritedProfile || legacyProfile), 'agent')) baseline = undefined;
  // Explicit flags supersede inherited profile selection, including invalid env.
  const profile = explicit === null ? inheritedProfile : normalizeProfile(explicit);
  if (profile) {
    env.OMP_PROFILE = profile;
    env.PI_PROFILE = profile;
    env.PI_CODING_AGENT_DIR = path.join(root(profile), 'agent');
  } else {
    delete env.OMP_PROFILE;
    delete env.PI_PROFILE;
    if (baseline === undefined) delete env.PI_CODING_AGENT_DIR;
    else env.PI_CODING_AGENT_DIR = baseline;
  }
  const initialRoot = root(profile);
  const initialAgent = profile ? path.join(initialRoot, 'agent') : path.resolve(env.PI_CODING_AGENT_DIR || path.join(initialRoot, 'agent'));
  const files = [path.join(process.cwd(), '.env'), path.join(initialAgent, '.env'), path.join(initialRoot, '.env'), path.join(home, '.env')];
  // env.ts snapshots every file before applying any values; only ENOENT is quiet.
  const parsed = await Promise.all(files.map(async file => {
    let text;
    try { text = await fs.readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    const result = {};
    for (const [key, value] of Object.entries(parseEnv(text))) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !value.includes('\0')) result[key] = value;
    }
    for (const key of Object.keys(result)) if (key.startsWith('OMP_')) result['PI_' + key.slice(4)] = result[key];
    return result;
  }));
  for (const file of parsed) for (const [key, value] of Object.entries(file)) if (!env[key]) env[key] = value;
  const configRoot = root(profile);
  let agentOverride = profile ? undefined : env.PI_CODING_AGENT_DIR;
  let refreshedLegacy;
  try { refreshedLegacy = normalizeProfile(env.PI_PROFILE); } catch {}
  if (refreshedLegacy && agentOverride === path.join(root(refreshedLegacy), 'agent')) agentOverride = undefined;
  const defaultAgent = path.join(configRoot, 'agent');
  // DirResolver gates XDG on the existing app/profile path and default agent.
  // https://github.com/can1357/oh-my-pi/blob/main/packages/utils/src/dirs.ts#L411-L475
  const agent = agentOverride ? path.resolve(agentOverride) : defaultAgent;
  let dataRoot = configRoot;
  if ((process.platform === 'linux' || process.platform === 'darwin') && agent === defaultAgent && env.XDG_DATA_HOME) {
    const candidate = path.join(env.XDG_DATA_HOME, 'omp', ...(profile ? ['profiles', profile] : []));
    try { await fs.stat(candidate); dataRoot = candidate; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  // Only path-related metadata leaves this process, never the loaded dotenv map.
  process.stdout.write(JSON.stringify({ home, platform: process.platform, worktree: env.OMP_WORKTREE_DIR, base: path.join(dataRoot, 'wt') }));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`;

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function resolveWorktreeBase(config: AppConfig, cwd: string, setting: unknown): Promise<string> {
  let profile: string | null = null;
  for (const arg of ompArguments(config.omp.args)) {
    if (arg.flag === '--profile') {
      if (!arg.value) throw new Error('OMP --profile requires a value for worktree directory discovery');
      profile = arg.value;
    }
  }
  const command = `${quote(process.execPath)} -e ${quote(DIRECTORY_PROTOCOL)} ${quote(JSON.stringify(profile))}`;
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(config.omp.executable, ['bash', '-c', command], {
    cwd, env: childEnvironment(), timeout: config.omp.startupTimeoutMs,
    killSignal: 'SIGKILL', maxBuffer: 64 * 1024, encoding: 'utf8',
  }, (error, stdout) => error ? reject(error) : resolve(stdout));
  const result: unknown = JSON.parse(await promise);
  if (!result || typeof result !== 'object' || !('home' in result) || typeof result.home !== 'string'
    || !('base' in result) || typeof result.base !== 'string' || !('platform' in result) || result.platform !== process.platform) {
    throw new Error('OMP returned invalid worktree directory metadata');
  }
  const home = result.home;
  // getWorktreesDir accepts only absolute/~ paths, then falls back to rootSubdir.
  // https://github.com/can1357/oh-my-pi/blob/main/packages/utils/src/dirs.ts#L859-L898
  const absolute = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    let expanded = value.trim();
    if (expanded === '~') expanded = home;
    else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) expanded = home + expanded.slice(1);
    return path.isAbsolute(expanded) ? path.normalize(expanded) : undefined;
  };
  return absolute('worktree' in result ? result.worktree : undefined) ?? absolute(setting) ?? result.base;
}
