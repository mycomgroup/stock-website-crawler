#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import CrawlerMain from './crawler-main.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function parseRunnerArgs(argv = []) {
  const options = {
    configDir: path.resolve(__dirname, '../config'),
    concurrency: 2,
    rounds: 1,
    include: [],
    exclude: ['example.json']
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--config-dir' && argv[i + 1]) {
      options.configDir = path.resolve(argv[++i]);
    } else if (arg === '--concurrency' && argv[i + 1]) {
      options.concurrency = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
    } else if (arg === '--rounds' && argv[i + 1]) {
      options.rounds = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
    } else if (arg === '--include' && argv[i + 1]) {
      options.include.push(...argv[++i].split(',').map(s => s.trim()).filter(Boolean));
    } else if (arg === '--exclude' && argv[i + 1]) {
      options.exclude.push(...argv[++i].split(',').map(s => s.trim()).filter(Boolean));
    }
  }

  return options;
}

export function discoverConfigFiles(options) {
  if (!fs.existsSync(options.configDir)) {
    return [];
  }

  return fs.readdirSync(options.configDir)
    .filter(file => file.endsWith('.json'))
    .filter(file => !options.exclude.includes(file))
    .filter(file => options.include.length === 0 || options.include.some(inc => file.includes(inc)))
    .sort()
    .map(file => path.join(options.configDir, file));
}

export async function runMultiSiteCrawl(options, crawlerFactory = () => new CrawlerMain()) {
  const configFiles = discoverConfigFiles(options);
  const results = [];

  for (let round = 1; round <= options.rounds; round++) {
    let index = 0;
    const workerCount = Math.min(options.concurrency, Math.max(1, configFiles.length));

    const runWorker = async () => {
      while (index < configFiles.length) {
        const configPath = configFiles[index++];
        const name = path.basename(configPath, '.json');
        const startedAt = Date.now();
        const crawler = crawlerFactory();

        try {
          await crawler.initialize(configPath);
          await crawler.start();
          results.push({
            round,
            name,
            status: 'success',
            durationSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
            stats: crawler.generateStats ? crawler.generateStats() : null
          });
        } catch (error) {
          results.push({
            round,
            name,
            status: 'failed',
            durationSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
            error: error.message
          });
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const options = parseRunnerArgs(process.argv.slice(2));
  runMultiSiteCrawl(options)
    .then(results => {
      console.log('\n=== Multi-Site Crawl Summary ===');
      console.table(results.map(r => ({
        round: r.round,
        site: r.name,
        status: r.status,
        durationSec: r.durationSec,
        crawled: r.stats?.crawledUrls ?? 0,
        failed: r.stats?.failedUrls ?? 0,
        error: r.error || ''
      })));
      const hasFailure = results.some(r => r.status === 'failed');
      process.exit(hasFailure ? 1 : 0);
    })
    .catch(error => {
      console.error('Multi-site runner failed:', error.message);
      process.exit(1);
    });
}
