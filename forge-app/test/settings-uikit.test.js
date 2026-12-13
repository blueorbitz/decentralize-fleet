import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// The settings page renders with UI Kit (render: native). Its reconciler only
// knows @forge/react components, so a raw HTML tag such as <b> or <div> makes
// the whole page fail with "encountered unknown component".
test('settings page uses only UI Kit components, no raw HTML tags', () => {
  const src = fs.readFileSync(new URL('../src/static/settings/index.jsx', import.meta.url), 'utf8');
  const code = src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const raw = [...code.matchAll(/<([a-z][a-z0-9]*)(?=[\s>/])/g)].map((m) => m[1]);
  assert.deepEqual(raw, [], `raw HTML tags found: ${raw.join(', ')}`);
});