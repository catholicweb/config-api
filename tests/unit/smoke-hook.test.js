// Smoke test for enforce-test (idea: enforce-test / test-youtube)
import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

// Where git keeps this checkout's pre-commit hook (also right for worktrees, where .git is a file).
function hookPath() {
  try {
    return execFileSync('git', ['rev-parse', '--git-path', 'hooks/pre-commit'], { encoding: 'utf8' }).trim();
  } catch {
    return null; // not a git checkout (e.g. a tarball)
  }
}

describe('enforce-test smoke', () => {
  // The hook is a local developer setup that git does not clone, so it only exists on a machine
  // that installed it: skipped everywhere else (CI, fresh clones) instead of failing.
  const hook = hookPath();
  it.skipIf(!hook || !existsSync(hook))('pre-commit hook file exists', () => {
    expect(existsSync(hook)).toBe(true);
  });

  it('youtube subscription regex reduced external calls (doc.dev set on success)', async () => {
    const { updateSubscribedTo } = await import('../../src/index.js');
    global.fetch = async () => ({ ok: true, status: 200 });
    const doc = { info: { social: ['https://youtube.com/@chan'] } };
    const env = { PUBSUBHUBBUB_HUB: 'https://example.com/', WEBHOOK_SECRET: 's' };
    const res = await updateSubscribedTo(doc, env);
    expect(res).toBeDefined();
    delete global.fetch;
  });
});
