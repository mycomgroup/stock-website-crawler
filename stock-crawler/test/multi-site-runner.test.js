import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import { parseRunnerArgs, discoverConfigFiles, runMultiSiteCrawl } from '../src/multi-site-runner.js';

describe('multi-site-runner', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-'));
    fs.writeFileSync(path.join(tmpDir, 'finnhub.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'tushare-pro.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'example.json'), '{}');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('should parse CLI arguments and filter config files', () => {
    const opts = parseRunnerArgs(['--config-dir', tmpDir, '--concurrency', '3', '--include', 'finnhub']);
    expect(opts.concurrency).toBe(3);
    const files = discoverConfigFiles(opts);
    expect(files).toHaveLength(1);
    expect(path.basename(files[0])).toBe('finnhub.json');
  });

  test('should run discovered sites and report success/failure summary', async () => {
    const opts = parseRunnerArgs(['--config-dir', tmpDir, '--concurrency', '2']);
    const results = await runMultiSiteCrawl(opts, () => ({
      initialize: jest.fn().mockResolvedValue(undefined),
      start: jest.fn().mockResolvedValue(undefined),
      generateStats: jest.fn().mockReturnValue({ crawledUrls: 2, failedUrls: 0 })
    }));

    expect(results).toHaveLength(2);
    expect(results.every(r => r.status === 'success')).toBe(true);
  });
});
