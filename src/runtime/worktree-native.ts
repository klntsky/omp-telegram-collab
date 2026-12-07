import { execFile, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { AppConfig } from '../../shared/contracts.js';
import type { DurableBinding } from './types.js';
import { childEnvironment } from './environment.js';
import { record } from './values.js';

// Own native worktree process protocols and their entire bounded lifetime.
export function createNativeWorktreeCommands(deps: {
  config: AppConfig;
  skillProcesses: Set<ChildProcess>;
}) {
  async function worktreeCli(cwd: string, branch: string, destination: string): Promise<string> {
    const args: string[] = [];
    const env = childEnvironment();
    const configs = env.PI_CONFIG_FILES ? [env.PI_CONFIG_FILES] : [];
    for (let index = 0; index < deps.config.omp.args.length; index++) {
      const value = deps.config.omp.args[index]!;
      if (value === '--alias' || value.startsWith('--alias=')) throw new Error('OMP --alias is not supported for worktree creation');
      if (value === '--profile') args.push(value, deps.config.omp.args[++index]!);
      else if (value.startsWith('--profile=')) args.push(value);
      else if (value === '--config') configs.push(deps.config.omp.args[++index]!);
      else if (value.startsWith('--config=')) configs.push(value.slice('--config='.length));
    }
    if (configs.length) env.PI_CONFIG_FILES = configs.join(path.delimiter);
    args.push('worktree', 'add', '-b', branch, destination);
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const child = execFile(deps.config.omp.executable, args, {
      cwd, env, timeout: deps.config.omp.startupTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      deps.skillProcesses.delete(child);
      if (error) reject(new Error(stderr || stdout || error.message, { cause: error }));
      else resolve(stdout.trim());
    });
    deps.skillProcesses.add(child);
    return await promise;
  }

  async function worktreeRpc(config: string, pin: DurableBinding, args: string[], started: () => void, branch?: string): Promise<{ text: string; state: Record<string, unknown> }> {
    // This temporary process needs no UI, skill, context-file or LSP discovery.
    // Keep extensions: SDK createAgentSession must register extension providers
    // before restoring a session model; --no-tools would disable that registration.
    // https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/sdk.ts
    // Model registry discovery remains enabled: native RPC requires a valid model.
    const child = spawn(deps.config.omp.executable, [
      ...args, '--mode', 'rpc', '--resume', pin.sessionFile,
      '--cwd', pin.cwd, '--config', config, '--no-title',
      '--no-skills', '--no-rules', '--no-context-files', '--no-ui', '--no-lsp',
    ], { cwd: pin.cwd, env: childEnvironment(), stdio: ['pipe', 'pipe', 'pipe'] });
    // Node emits spawn only after successful process creation. An error without
    // spawn (ENOENT/EAGAIN) proves no native command executed and is retryable.
    child.once('spawn', started);
    deps.skillProcesses.add(child);
    let buffer = '';
    let diagnostics = '';
    const outputs: string[] = [];
    let state: Record<string, unknown> | undefined;
    let failure: Error | undefined;
    const { promise: completion, resolve, reject } = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      failure = new Error('OMP worktree command timed out');
      child.kill('SIGKILL');
    }, deps.config.omp.startupTimeoutMs);
    child.once('error', error => { failure = error; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', part => { diagnostics += part; });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', part => {
      buffer += part;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        try {
          const frame = JSON.parse(line) as Record<string, unknown>;
          if (frame.type === 'command_output' && typeof frame.text === 'string') outputs.push(frame.text);
          if (frame.type !== 'response') continue;
          if (frame.success !== true) throw new Error(typeof frame.error === 'string' ? frame.error : 'OMP worktree RPC failed');
          if (frame.id === 'worktree') {
            if (!record(frame.data) || frame.data.agentInvoked !== false) throw new Error('OMP worktree unexpectedly invoked an agent');
            child.stdin.write(`${JSON.stringify({ id: 'state', type: 'get_state' })}\n`);
          } else if (frame.id === 'state') {
            if (!record(frame.data)) throw new Error('Invalid OMP worktree state');
            state = frame.data;
            child.stdin.end();
          }
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error));
          child.stdin.end();
        }
      }
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (failure) {
        const text = outputs.join('\n') || diagnostics;
        if (text && !failure.message.includes(text)) failure.message += `\n${text}`;
        reject(failure);
      }
      else if (code !== 0 || !state) reject(new Error(outputs.join('\n') || diagnostics || 'OMP worktree RPC exited without session state'));
      else resolve();
    });
    child.stdin.on('error', error => { failure ??= error; });
    child.stdin.write(`${JSON.stringify({ id: 'worktree', type: 'prompt', message: `/worktree${branch ? ` ${branch}` : ''}` })}\n`);
    try {
      await completion;
      return { text: outputs.join('\n'), state: state! };
    } finally {
      deps.skillProcesses.delete(child);
    }
  }
  return { worktreeCli, worktreeRpc };
}
