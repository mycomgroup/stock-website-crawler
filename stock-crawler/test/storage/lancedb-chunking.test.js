import { chunkMarkdown, computeLocalEmbedding } from '../../src/storage/lancedb-page-storage.js';

describe('LanceDB chunking & local embedding', () => {
  test('should split markdown by headings and respect maxChunkChars', () => {
    const md = [
      '# Financial API',
      'Overview text.',
      '## Endpoint A',
      'A'.repeat(200),
      '## Endpoint B',
      'B'.repeat(200)
    ].join('\n');

    const chunks = chunkMarkdown(md, { maxChunkChars: 120, overlapChars: 20 });
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks[0].heading).toBe('Financial API');
    expect(chunks.some(c => c.heading === 'Endpoint A')).toBe(true);
    expect(chunks.some(c => c.heading === 'Endpoint B')).toBe(true);
  });

  test('should produce normalized fixed-dimension deterministic local embeddings', () => {
    const v1 = computeLocalEmbedding('GET /api/v1/stock/candle symbol resolution', 64);
    const v2 = computeLocalEmbedding('GET /api/v1/stock/candle symbol resolution', 64);
    expect(v1).toHaveLength(64);
    expect(v1).toEqual(v2);

    const norm = Math.sqrt(v1.reduce((acc, x) => acc + x * x, 0));
    expect(norm).toBeCloseTo(1, 3);
  });
  test('clamps overlapChars >= maxChunkChars without infinite loop', () => {
    const text = '# Long\n' + 'A'.repeat(250);
    const chunks = chunkMarkdown(text, { maxChunkChars: 100, overlapChars: 150 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.length).toBeLessThan(20);
  });
});
