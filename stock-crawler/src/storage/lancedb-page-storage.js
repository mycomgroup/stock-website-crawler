import fs from 'fs';
import path from 'path';

/**
 * Split Markdown into heading-aware chunks for vector indexing and retrieval.
 * @param {string} markdown
 * @param {Object} options
 * @returns {Array<{chunkIndex: number, heading: string, text: string}>}
 */
export function chunkMarkdown(markdown, options = {}) {
  const maxChunkChars = Math.max(1, options.maxChunkChars || 1500);
  const rawOverlap = options.overlapChars ?? 150;
  const overlapChars = Math.min(Math.max(0, rawOverlap), Math.floor(maxChunkChars / 2));
  const normalized = String(markdown || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return [];
  }

  const sections = [];
  const lines = normalized.split('\n');
  let currentHeading = 'Document';
  let buffer = [];

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch && buffer.length > 0) {
      sections.push({ heading: currentHeading, text: buffer.join('\n').trim() });
      currentHeading = headingMatch[2].trim();
      buffer = [line];
    } else {
      if (headingMatch && buffer.length === 0) {
        currentHeading = headingMatch[2].trim();
      }
      buffer.push(line);
    }
  }
  if (buffer.length > 0) {
    sections.push({ heading: currentHeading, text: buffer.join('\n').trim() });
  }

  const chunks = [];
  let chunkIndex = 0;
  for (const section of sections) {
    if (!section.text) continue;
    if (section.text.length <= maxChunkChars) {
      chunks.push({ chunkIndex: chunkIndex++, heading: section.heading, text: section.text });
      continue;
    }

    let start = 0;
    while (start < section.text.length) {
      const end = Math.min(start + maxChunkChars, section.text.length);
      chunks.push({
        chunkIndex: chunkIndex++,
        heading: section.heading,
        text: section.text.slice(start, end)
      });
      if (end >= section.text.length) break;
      start = Math.max(start + 1, end - overlapChars);
    }
  }

  return chunks;
}

/**
 * Lightweight deterministic local hash-vector embedding fallback (fixed dimension, L2 normalized).
 * Used when no remote embedding API key is configured.
 * @param {string} text
 * @param {number} dim
 * @returns {number[]}
 */
export function computeLocalEmbedding(text, dim = 64) {
  const vec = new Float32Array(dim);
  const tokens = String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

  for (const token of tokens) {
    let hash = 2166136261;
    for (let i = 0; i < token.length; i++) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const idx = Math.abs(hash) % dim;
    vec[idx] += 1;
  }

  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  return Array.from(vec, v => Number((v / norm).toFixed(6)));
}

class LanceDbPageStorage {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.table = null;
    this.chunksTable = null;
    this.db = null;
    this.tableName = config.output?.storage?.lancedb?.table || 'pages';
    this.chunksTableName = config.output?.storage?.lancedb?.chunksTable || `${this.tableName}_chunks`;
    this.uri = config.output?.storage?.lancedb?.uri || 'lancedb';
    this.embeddingConfig = config.output?.storage?.lancedb?.embedding || {};
    this.enableChunking = config.output?.storage?.lancedb?.enableChunking === true;
  }

  async initialize(projectDir) {
    const dbDir = path.resolve(projectDir, this.uri);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    let lancedb;
    try {
      lancedb = await import('@lancedb/lancedb');
    } catch (error) {
      throw new Error(`LanceDB backend unavailable, please install @lancedb/lancedb: ${error.message}`);
    }

    const db = await lancedb.connect(dbDir);
    this.db = db;
    try {
      this.table = await db.openTable(this.tableName);
    } catch {
      try {
        this.table = await db.createTable(this.tableName, []);
      } catch {
        // Real LanceDB may reject empty schema-less table creation; defer to first insert
        this.table = null;
      }
    }

    if (this.enableChunking) {
      try {
        this.chunksTable = await db.openTable(this.chunksTableName);
      } catch {
        try {
          this.chunksTable = await db.createTable(this.chunksTableName, []);
        } catch {
          this.chunksTable = null;
        }
      }
    }

    this.logger.info(`LanceDB storage enabled: ${dbDir}/${this.tableName}`);
  }

  async generateEmbedding(text) {
    const apiKey = this.embeddingConfig.apiKey || process.env.EMBEDDING_API_KEY || process.env.LLM_API_KEY;
    const endpoint = this.embeddingConfig.endpoint || process.env.EMBEDDING_API_ENDPOINT;

    if (apiKey && endpoint) {
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify({
            model: this.embeddingConfig.model || 'text-embedding-3-small',
            input: text.slice(0, 8000)
          })
        });
        if (response.ok) {
          const data = await response.json();
          const vector = data?.data?.[0]?.embedding;
          if (Array.isArray(vector) && vector.length > 0) {
            return vector;
          }
        }
      } catch (error) {
        this.logger?.warn(`Remote embedding failed, using local fallback: ${error.message}`);
      }
    }

    return computeLocalEmbedding(text, this.embeddingConfig.dimensions || 64);
  }

  async persistMarkdown({ filepath, url, title, filename }) {
    const content = fs.readFileSync(filepath, 'utf-8');
    const crawledAt = new Date().toISOString();

    const pageRow = {
      url,
      title: title || 'Untitled',
      filename,
      content,
      contentLength: content.length,
      crawledAt
    };

    if (!this.table && this.db) {
      this.table = await this.db.createTable(this.tableName, [pageRow]);
    } else if (this.table) {
      await this.table.add([pageRow]);
    }

    if (this.enableChunking && (this.chunksTable || this.db)) {
      const chunks = chunkMarkdown(content, {
        maxChunkChars: this.embeddingConfig.maxChunkChars,
        overlapChars: this.embeddingConfig.overlapChars
      });

      if (chunks.length > 0) {
        const rows = [];
        for (const chunk of chunks) {
          const vector = await this.generateEmbedding(`${title || ''}\n${chunk.heading}\n${chunk.text}`);
          rows.push({
            url,
            title: title || 'Untitled',
            filename,
            chunkIndex: chunk.chunkIndex,
            heading: chunk.heading,
            text: chunk.text,
            vector,
            crawledAt
          });
        }
        if (!this.chunksTable && this.db) {
          this.chunksTable = await this.db.createTable(this.chunksTableName, rows);
        } else if (this.chunksTable) {
          await this.chunksTable.add(rows);
        }
      }
    }

    fs.unlinkSync(filepath);
    return `lancedb://${this.tableName}/${filename}`;
  }

  async search(query, { limit = 5 } = {}) {
    if (!this.chunksTable || typeof this.chunksTable.vectorSearch !== 'function') {
      return [];
    }
    const queryVector = await this.generateEmbedding(query);
    return this.chunksTable.vectorSearch(queryVector).limit(limit).toArray();
  }
}

export default LanceDbPageStorage;
