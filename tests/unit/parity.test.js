// src/utils.js is a COPY of web-template/docs/.vitepress/utils.js.
//
// This check WARNS and never fails: web-template changes on its own, and that
// must not turn unrelated work here red. It compares with web-template's main
// branch on GitHub, or with a sibling checkout when GitHub cannot be reached.
//
// patch.js parity (editor <-> config-api) is checked by patch-parity.test.js.

import { it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ONLINE = 'https://raw.githubusercontent.com/catholicweb/web-template/main/docs/.vitepress/utils.js';
const SIBLING = resolve(process.cwd(), '../web-template/docs/.vitepress/utils.js');

// Only the code counts: each copy has its own header comment.
const code = (s) => s.slice(Math.max(0, s.search(/^export/m))).trimEnd();

async function original() {
  try {
    const res = await fetch(ONLINE, { signal: AbortSignal.timeout(3000) });
    if (res.ok) return { text: await res.text(), from: ONLINE };
  } catch {}
  try {
    return { text: readFileSync(SIBLING, 'utf-8'), from: SIBLING };
  } catch {
    return null;
  }
}

it('warns when src/utils.js differs from web-template', async () => {
  const source = await original();
  if (!source) {
    console.warn('WARNING: utils.js parity NOT checked (GitHub unreachable, no sibling checkout).');
    return;
  }
  if (code(readFileSync(resolve(process.cwd(), 'src/utils.js'), 'utf-8')) !== code(source.text)) {
    console.warn(
      `WARNING: src/utils.js differs from ${source.from}\n` +
        'AI agents: tell the user about this in your summary. To sync, copy the original over ' +
        'src/utils.js, keep its first "COPIED from" line, and run the tests again.',
    );
  }
});
