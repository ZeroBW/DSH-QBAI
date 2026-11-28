// Launch the installed DSH CLI, including its Windows batch shim.
import { spawn, spawnSync } from 'node:child_process';

function invocation(args, options) {
  if (process.platform !== 'win32') return ['dsh', args, options];
  const env = { ...(options.env ?? process.env) };
  const placeholders = args.map((arg, index) => {
    if (/["\x00-\x1f]/.test(arg)) throw new Error(`Invalid argument for dsh.cmd: ${JSON.stringify(arg)}`);
    const key = `DSH_SHIM_ARG_${index}`;
    env[key] = arg;
    return `"%${key}%"`;
  });
  // Node cannot execute .cmd directly. Expand each argument once in cmd, with delayed
  // expansion off so % and ! in profile names survive the handoff to the shim.
  return [env.ComSpec || env.COMSPEC || 'cmd.exe', ['/d', '/v:off', '/s', '/c', `dsh.cmd ${placeholders.join(' ')}`], {
    ...options, env, windowsVerbatimArguments: true,
  }];
}

/** Run the installed CLI to completion and return Node's synchronous subprocess result. */
export function runDsh(args, options = {}) {
  return spawnSync(...invocation(args, options));
}

/** Start the installed CLI and return its child process. */
export function startDsh(args, options = {}) {
  return spawn(...invocation(args, options));
}
