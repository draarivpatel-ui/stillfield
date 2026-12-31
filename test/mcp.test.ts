// The MCP server, driven by the official MCP TypeScript SDK client over stdio.
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { OUT, writeClip, writeSpatialClip, writeWhiteFlashGif } from './helpers.ts';

test('screen_media over MCP stdio with the SDK client', async () => {
  const fail = await writeClip('fail-full-4hz', '.mp4');
  const pass = await writeClip('pass-full-2hz', '.mp4');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dirname, '..', 'src', 'mcp.ts')],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stillfield-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    assert.equal(client.getServerVersion()?.name, 'stillfield');
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((t) => t.name), ['screen_media']);
    const r1 = await client.callTool({ name: 'screen_media', arguments: { path_or_url: fail } });
    const s1 = r1.structuredContent as { verdict: string; wcag231: string; timeline?: unknown; fieldMean?: string };
    assert.equal(s1.verdict, 'fail');
    assert.equal(s1.fieldMean, 'field');
    assert.equal(s1.timeline, undefined);
    assert.match((r1.content as { text: string }[])[0].text, /FAIL/);
    assert.match((r1.content as { text: string }[])[0].text, /This does not change the result\./);
    const r2 = await client.callTool({ name: 'screen_media', arguments: { path_or_url: pass, area: 'frame' } });
    assert.equal((r2.structuredContent as { verdict: string }).verdict, 'pass');
    const spatial = await writeSpatialClip('.mp4');
    const rs = await client.callTool({ name: 'screen_media', arguments: { path_or_url: spatial } });
    const ss = rs.structuredContent as { verdict: string; wcag231: string; reasons: { code: string; level: string }[] };
    assert.equal(ss.wcag231, 'pass');
    assert.equal(ss.verdict, 'warn');
    assert.ok(ss.reasons.some((x) => x.code === 'general-spatial-flash' && x.level === 'warn'));
    assert.match((rs.content as { text: string }[])[0].text, /WARN[\s\S]*WCAG 2\.3\.1 does not say/);
    const r3 = await client.callTool({ name: 'screen_media', arguments: { path_or_url: '/no/such/file.mp4' } });
    assert.equal(r3.isError, true);
    // a typo in the area rule is refused, not screened under a label it did not use
    const r4 = await client.callTool({ name: 'screen_media', arguments: { path_or_url: pass, area: 'wcga' } });
    assert.equal(r4.isError, true);
    assert.match((r4.content as { text: string }[])[0].text, /area must be/);
    // A numeric display value must be rejected instead of silently using auto.
    const r6 = await client.callTool({
      name: 'screen_media',
      arguments: { path_or_url: pass, display: 1280 },
    });
    assert.equal(r6.isError, true);
    assert.match(
      (r6.content as { text: string }[])[0].text,
      /display must be text/,
    );

    // An invalid display string must use the MCP input name in its error.
    const r7 = await client.callTool({
      name: 'screen_media',
      arguments: { path_or_url: pass, display: '1280*720' },
    });
    assert.equal(r7.isError, true);
    assert.match(
      (r7.content as { text: string }[])[0].text,
      /(?<!--)display must be WIDTHxHEIGHT/,
    );
    // page recordings are capped
    const r5 = await client.callTool({ name: 'screen_media', arguments: { path_or_url: 'https://example.invalid/', duration: 3600 } });
    assert.equal(r5.isError, true);
    assert.match((r5.content as { text: string }[])[0].text, /at most 120/);
    assert.equal((s1 as { complete?: boolean }).complete, true);
    const transparent = join(OUT, 'mcp-transparent.gif');
    writeWhiteFlashGif(transparent);
    const dark = await client.callTool({ name: 'screen_media', arguments: { path_or_url: transparent, display: '200x200' } });
    const report = dark.structuredContent as { reasons: { code: string; message: string }[]; media: { notes: string[] } };
    assert.match(report.reasons.find((x) => x.code === 'flash-on-dark-background')!.message, /command line.*--background ffffff/i);
    assert.match(report.media.notes.find((note) => note.includes('--background'))!, /command line.*--background/i);
  } finally {
    await client.close();
  }
});

test('invalid JSON-RPC values return errors without stopping the server', () => {
  const ping = { jsonrpc: '2.0', id: 7, method: 'ping' };
  const input = [null, 5, 'text', [], ping].map((v) => JSON.stringify(v)).join('\n') + '\n';
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'src', 'mcp.ts')], {
    input, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(r.status, 0, r.stderr);
  const replies = r.stdout.trim().split('\n').map((line) => JSON.parse(line));
  const invalid = { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  assert.deepEqual(replies, [invalid, invalid, invalid, invalid, { jsonrpc: '2.0', id: 7, result: {} }]);
});

test('screen_media refuses invalid area values and unknown settings instead of using defaults', () => {
  const path = join(OUT, 'tool-settings.gif');
  writeWhiteFlashGif(path);
  const input = [{ area: ['frame'] }, { areaRule: 'frame' }, { area: 'frame' }].map((settings, id) =>
    JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: {
      name: 'screen_media', arguments: { path_or_url: path, display: '32x32', ...settings },
    } })).join('\n') + '\n';
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'src', 'mcp.ts')], { input, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const replies = r.stdout.trim().split('\n').map((line) => JSON.parse(line)).sort((a, b) => a.id - b.id);
  assert.equal(replies[2].result.structuredContent.verdict, 'fail');
  assert.deepEqual(replies.map((x) => x.result.isError), [true, true, false]);
  assert.match(replies[0].result.content[0].text, /area must be/);
  assert.match(replies[1].result.content[0].text, /areaRule/);
});

test('ffmpeg can go away while the server runs, and come back', { skip: process.platform === 'win32' && 'needs a POSIX shell' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stillfield-gone-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const video = await writeClip('pass-full-2hz', '.mp4');
  const env = { ...process.env, FFMPEG_PATH: join(root, 'ffmpeg'), FFPROBE_PATH: join(root, 'ffprobe') } as Record<string, string>;
  const install = (name: 'ffmpeg' | 'ffprobe') => {
    writeFileSync(join(root, name), `#!/bin/sh\nexec ${process.env[`${name.toUpperCase()}_PATH`] ?? name} "$@"\n`);
    chmodSync(join(root, name), 0o755);
  };
  install('ffmpeg');
  install('ffprobe');
  const client = new Client({ name: 'stillfield-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, '..', 'src', 'mcp.ts')], env, stderr: 'pipe' }));
  t.after(() => client.close());
  const answer = async () => {
    const r = await client.callTool({ name: 'screen_media', arguments: { path_or_url: video } });
    return (r.content as { text: string }[])[0].text;
  };
  assert.match(await answer(), /PASS/);
  for (const name of ['ffmpeg', 'ffprobe'] as const) {
    rmSync(join(root, name));
    assert.match(await answer(), /ffmpeg and ffprobe are needed/, `${name} is gone`);
    assert.match(await answer(), /ffmpeg and ffprobe are needed/, `${name} is still gone`);
    install(name);
    assert.match(await answer(), /PASS/, `${name} is back`);
  }
});
