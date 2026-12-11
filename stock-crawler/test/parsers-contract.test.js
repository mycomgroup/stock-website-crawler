import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import ParserManager from '../src/parsers/parser-manager.js';
import ConfigManager from '../src/config-manager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Parser & Config Contract Tests', () => {
  let parserManager;

  beforeAll(async () => {
    parserManager = new ParserManager();
    await parserManager.init();
  });

  test('should dynamically load all parsers and include GenericParser fallback', () => {
    expect(parserManager.parsers.length).toBeGreaterThanOrEqual(40);
    const generic = parserManager.parsers.find(p => p.constructor.name === 'GenericParser');
    expect(generic).toBeDefined();
    expect(generic.getPriority()).toBe(0);
  });

  test('every registered parser should satisfy the BaseParser contract', () => {
    for (const parser of parserManager.parsers) {
      const name = parser.constructor.name;
      expect(typeof parser.matches).toBe('function');
      expect(typeof parser.parse).toBe('function');
      expect(typeof parser.getPriority).toBe('function');

      const priority = parser.getPriority();
      expect(typeof priority).toBe('number');
      expect(Number.isFinite(priority)).toBe(true);

      const sampleMatch = parser.matches('https://example.com/nonexistent-contract-probe');
      expect(typeof sampleMatch).toBe('boolean');

      // Empty string should not throw
      expect(() => parser.matches('')).not.toThrow();
      expect(typeof name).toBe('string');
    }
  });

  test('should validate all site config JSON files under config/', () => {
    const configDir = path.resolve(__dirname, '../config');
    const configFiles = fs.readdirSync(configDir).filter(file => file.endsWith('.json'));
    const configManager = new ConfigManager();

    expect(configFiles.length).toBeGreaterThan(0);

    for (const file of configFiles) {
      const fullPath = path.join(configDir, file);
      expect(() => configManager.loadConfig(fullPath)).not.toThrow();
    }
  });
});
