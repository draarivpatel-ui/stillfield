// The MCP server, driven by the official MCP TypeScript SDK client over stdio.
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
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
    const s1 = r1.structuredContent as { verdict: string; wcag231: string; timeline?: unknown };
    assert.equal(s1.verdict, 'fail');
    assert.equal(s1.timeline, undefined);
    assert.match((r1.content as { text: string }[])[0].text, /FAIL/);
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
