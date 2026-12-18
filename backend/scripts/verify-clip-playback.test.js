import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { parseTimedTranscript } from '../src/services/clipEvidence.js';
import { renderVerticalClipFile } from '../src/services/mediaClipperService.js';

const run = promisify(execFile);

test('renders playable vertical video and audio with clip-relative source captions', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'marketing-clip-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.mp4');
  const outputPath = join(dir, 'clip.mp4');
  await run('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '3', '-c:v', 'libx264', '-c:a', 'aac', source,
  ]);
  const segments = parseTimedTranscript([
    '[0.00s-0.50s] Outside the trim.',
    '[1.25s-1.75s] Source caption.',
  ].join('\n'));

  await renderVerticalClipFile({ source, outputPath, start: 1, duration: 1, segments });

  const { stdout: probe } = await run('ffprobe', [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', outputPath,
  ]);
  const { streams, format } = JSON.parse(probe);
  const video = streams.find((stream) => stream.codec_type === 'video');
  assert.deepEqual([video.codec_name, video.width, video.height], ['h264', 1080, 1920]);
  assert.equal(streams.find((stream) => stream.codec_type === 'audio').codec_name, 'aac');
  assert.ok(Math.abs(Number(format.duration) - 1) < 0.08);

  const { stdout: captions } = await run('ffmpeg', [
    '-v', 'error', '-i', outputPath, '-map', '0:s:0', '-f', 'srt', '-',
  ]);
  assert.match(captions, /00:00:00,250 --> 00:00:00,750\s+Source caption\./);
  assert.doesNotMatch(captions, /Outside the trim/);
  await run('ffmpeg', [
    '-v', 'error', '-xerror', '-i', outputPath, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-',
  ]);
});
