import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const executable = 'textcompare-bonjour';
const run = promisify(execFile);

export function bonjour() {
  const scope = process.env.MARKDOWN_BRIDGE_SERVICE_SCOPE ?? '';
  if (!/^[a-z0-9-]{0,32}$/.test(scope)) throw new Error('联动标识只能包含小写字母、数字和连字符。');
  const helper = process.platform === 'darwin' && [
    process.resourcesPath && join(process.resourcesPath, executable),
    fileURLToPath(new URL(`../build/native/${executable}`, import.meta.url)),
  ].find((candidate) => candidate && existsSync(candidate));
  const name = (role) => scope ? `${scope}-${role}` : role;

  return {
    available: Boolean(helper),
    isolated: Boolean(scope),
    async find(role) {
      if (!helper) return null;
      try {
        const { stdout } = await run(helper, ['resolve', name(role)], { timeout: 1000, maxBuffer: 1024 });
        const port = Number(stdout.trim());
        return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
      } catch {
        return null;
      }
    },
    publish(role, port) {
      if (!helper) return () => {};
      const child = spawn(helper, ['publish', name(role), String(port)], { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', () => {});
      child.stdin.on('error', () => {});
      child.unref();
      return () => child.stdin.destroy();
    },
  };
}
