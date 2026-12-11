import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/**
 * ContentChangeDetector - Tracks page content hashes across runs,
 * detects additions/changes, computes concise diffs, and logs changelog entries.
 */
class ContentChangeDetector {
  constructor(projectDir, logger = null) {
    this.projectDir = projectDir;
    this.logger = logger;
    this.manifestPath = path.join(projectDir, 'content-manifest.json');
    this.changelogPath = path.join(projectDir, 'changelog.jsonl');
    this.snapshotsDir = path.join(projectDir, '.snapshots');
    this.manifest = {};
    this.loadManifest();
  }

  loadManifest() {
    if (!fs.existsSync(this.manifestPath)) {
      this.manifest = {};
      return;
    }

    try {
      const raw = fs.readFileSync(this.manifestPath, 'utf-8');
      this.manifest = JSON.parse(raw) || {};
    } catch (error) {
      this.logger?.warn(`Failed to load content manifest: ${error.message}`);
      this.manifest = {};
    }
  }

  saveManifest() {
    if (!fs.existsSync(this.projectDir)) {
      fs.mkdirSync(this.projectDir, { recursive: true });
    }
    fs.writeFileSync(this.manifestPath, JSON.stringify(this.manifest, null, 2), 'utf-8');
  }

  normalizeContent(content) {
    return String(content || '')
      .replace(/\r\n/g, '\n')
      .replace(/^crawl_time:\s*.*$/gm, '')
      .trim();
  }

  computeHash(content) {
    const normalized = this.normalizeContent(content);
    return crypto.createHash('sha256').update(normalized).digest('hex');
  }

  getSnapshotPath(url) {
    const key = crypto.createHash('md5').update(url).digest('hex');
    return path.join(this.snapshotsDir, `${key}.md`);
  }

  computeLineDiff(previousContent = '', currentContent = '', maxPreviewLines = 20) {
    const prevLines = this.normalizeContent(previousContent).split('\n');
    const currLines = this.normalizeContent(currentContent).split('\n');

    const prevSet = new Set(prevLines.map(l => l.trim()).filter(Boolean));
    const currSet = new Set(currLines.map(l => l.trim()).filter(Boolean));

    const added = [];
    const removed = [];

    for (const line of currLines) {
      const trimmed = line.trim();
      if (trimmed && !prevSet.has(trimmed)) {
        added.push(`+ ${trimmed}`);
      }
    }

    for (const line of prevLines) {
      const trimmed = line.trim();
      if (trimmed && !currSet.has(trimmed)) {
        removed.push(`- ${trimmed}`);
      }
    }

    return {
      addedCount: added.length,
      removedCount: removed.length,
      diffPreview: [...removed.slice(0, Math.floor(maxPreviewLines / 2)), ...added.slice(0, Math.ceil(maxPreviewLines / 2))]
    };
  }

  /**
   * Record crawled content and detect whether it was added, changed, or unchanged.
   * @param {Object} params
   * @param {string} params.url
   * @param {string} params.title
   * @param {string} params.filename
   * @param {string} params.content
   */
  record({ url, title = 'Untitled', filename = '', content = '' }) {
    const now = new Date().toISOString();
    const currentHash = this.computeHash(content);
    const previous = this.manifest[url];
    const snapshotPath = this.getSnapshotPath(url);

    if (!fs.existsSync(this.snapshotsDir)) {
      fs.mkdirSync(this.snapshotsDir, { recursive: true });
    }

    if (!previous) {
      this.manifest[url] = {
        url,
        title,
        filename,
        contentHash: currentHash,
        version: 1,
        lastCrawledAt: now,
        lastChangedAt: now
      };
      fs.writeFileSync(snapshotPath, content, 'utf-8');
      this.saveManifest();

      return {
        status: 'added',
        url,
        title,
        version: 1,
        currentHash
      };
    }

    if (previous.contentHash === currentHash) {
      this.manifest[url] = {
        ...previous,
        title: title || previous.title,
        filename: filename || previous.filename,
        lastCrawledAt: now
      };
      this.saveManifest();

      return {
        status: 'unchanged',
        url,
        title: this.manifest[url].title,
        version: previous.version || 1,
        currentHash
      };
    }

    const previousContent = fs.existsSync(snapshotPath)
      ? fs.readFileSync(snapshotPath, 'utf-8')
      : '';
    const diff = this.computeLineDiff(previousContent, content);
    const nextVersion = (previous.version || 1) + 1;

    this.manifest[url] = {
      url,
      title: title || previous.title,
      filename: filename || previous.filename,
      contentHash: currentHash,
      version: nextVersion,
      lastCrawledAt: now,
      lastChangedAt: now
    };
    fs.writeFileSync(snapshotPath, content, 'utf-8');
    this.saveManifest();

    const changeEvent = {
      status: 'changed',
      url,
      title: this.manifest[url].title,
      filename: this.manifest[url].filename,
      version: nextVersion,
      previousHash: previous.contentHash,
      currentHash,
      addedCount: diff.addedCount,
      removedCount: diff.removedCount,
      diffPreview: diff.diffPreview,
      detectedAt: now
    };

    fs.appendFileSync(this.changelogPath, `${JSON.stringify(changeEvent)}\n`, 'utf-8');
    return changeEvent;
  }

  /**
   * Read recent change events from changelog.jsonl
   * @param {number} limit
   * @returns {Array<Object>}
   */
  getRecentChanges(limit = 20) {
    if (!fs.existsSync(this.changelogPath)) {
      return [];
    }

    const lines = fs.readFileSync(this.changelogPath, 'utf-8')
      .split('\n')
      .filter(line => line.trim() !== '');

    return lines
      .slice(-limit)
      .reverse()
      .map(line => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
}

export default ContentChangeDetector;
