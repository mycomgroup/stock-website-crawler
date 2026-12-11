import fs from 'fs';
import os from 'os';
import path from 'path';
import ContentChangeDetector from '../../src/domain/content-change-detector.js';

describe('ContentChangeDetector', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccd-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('should detect added, unchanged, and changed content with line diff and changelog', () => {
    const detector = new ContentChangeDetector(tmpDir);
    const url = 'https://api.example.com/v1/stocks';

    const first = detector.record({
      url,
      title: 'Stocks API',
      filename: 'stocks',
      content: '# Stocks API\n\n- param: symbol\n- param: date\n'
    });
    expect(first.status).toBe('added');
    expect(first.version).toBe(1);

    const second = detector.record({
      url,
      title: 'Stocks API',
      filename: 'stocks',
      content: '# Stocks API\n\n- param: symbol\n- param: date\n'
    });
    expect(second.status).toBe('unchanged');
    expect(second.version).toBe(1);

    const third = detector.record({
      url,
      title: 'Stocks API',
      filename: 'stocks',
      content: '# Stocks API\n\n- param: symbol\n- param: start_date\n- param: end_date\n'
    });
    expect(third.status).toBe('changed');
    expect(third.version).toBe(2);
    expect(third.addedCount).toBe(2);
    expect(third.removedCount).toBe(1);

    const changes = detector.getRecentChanges(10);
    expect(changes).toHaveLength(1);
    expect(changes[0].url).toBe(url);
    expect(changes[0].version).toBe(2);
  });
});
