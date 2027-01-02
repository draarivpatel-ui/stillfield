import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localPath } from '../src/node/ffmpeg.ts';

test('ffmpeg input names are made local without changing absolute or Windows paths', () => {
  assert.equal(localPath('v1:a.mp4'), './v1:a.mp4');
  assert.equal(localPath('plain.mp4'), './plain.mp4');
  assert.equal(localPath('-dash.mp4'), './-dash.mp4');
  assert.equal(localPath('./v1:a.mp4'), './v1:a.mp4');
  assert.equal(localPath('../v1:a.mp4'), '../v1:a.mp4');
  assert.equal(localPath('.\\v1:a.mp4'), '.\\v1:a.mp4');
  assert.equal(localPath('..\\v1:a.mp4'), '..\\v1:a.mp4');
  assert.equal(localPath('/tmp/v1:a.mp4'), '/tmp/v1:a.mp4');
  assert.equal(localPath('C:/x/v1:a.mp4'), 'C:/x/v1:a.mp4');
  assert.equal(localPath('C:\\x\\v1:a.mp4'), 'C:\\x\\v1:a.mp4');
  assert.equal(localPath('\\\\server\\share\\v1:a.mp4'), '\\\\server\\share\\v1:a.mp4');
  assert.equal(localPath('C:clip.mp4', 'win32'), 'C:clip.mp4');
  assert.equal(localPath('C:clip.mp4', 'linux'), './C:clip.mp4');
});
