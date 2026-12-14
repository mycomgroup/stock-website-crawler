import fs from 'fs';
import path from 'path';
import ConfigManager from '../config-manager.js';
import LinkManager from '../link-manager.js';
import BrowserManager from '../browser-manager.js';
import LoginHandler from '../login-handler.js';
import LinkFinder from '../link-finder.js';
import PageParser from '../page-parser.js';
import MarkdownGenerator from '../parsers/markdown-generator.js';
import Logger from '../logger.js';
import StatsTracker from '../stats-tracker.js';
import PageStorage from '../storage/page-storage.js';
import LLMDataExtractor from '../parsers/llm-data-extractor.js';
import CrawlJobService from './crawl-job-service.js';
import UrlProcessingService from './url-processing-service.js';
import LoginOrchestrationService from './login-orchestration-service.js';
import SessionService from './session-service.js';
import BrowserCrawlProcessor from './browser-crawl-processor.js';
import MetricsAdapter from '../infrastructure/metrics-adapter.js';
import ContentChangeDetector from '../domain/content-change-detector.js';
import WebhookNotifier from '../infrastructure/webhook-notifier.js';

function escapeCsvCell(value) {
  const str = value == null ? '' : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

class CrawlerBootstrapService {
  async createLinkStorage(config, projectDir, logger) {
    const requestedType = config.crawler?.linkStorage || 'file';
    if (requestedType !== 'sqlite') {
      return {
        storage: null,
        linksFile: `${projectDir}/links.txt`
      };
    }

    try {
      const { default: SqliteLinkStorageRow } = await import('../storage/sqlite-link-storage-row.js');
      const sqliteFile = `${projectDir}/links.db`;
      logger.info(`SQLite link storage enabled: ${sqliteFile}`);
      return {
        storage: new SqliteLinkStorageRow(),
        linksFile: sqliteFile
      };
    } catch (error) {
      logger.warn(`SQLite link storage unavailable (${error.message}), falling back to links.txt`);
      return {
        storage: null,
        linksFile: `${projectDir}/links.txt`
      };
    }
  }

  async initialize(configPath) {
    const configManager = new ConfigManager();
    const config = configManager.loadConfig(configPath);

    const projectDir = `${config.output.directory}/${config.name}`;
    const logsDir = `${projectDir}/logs`;

    if (!fs.existsSync(projectDir)) {
      fs.mkdirSync(projectDir, { recursive: true });
    }
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }

    const logger = new Logger(logsDir, config.crawler.logLevel || 'INFO');
    const statsTracker = new StatsTracker();

    const timestamp = logger.getTimestamp();
    const pagesDir = `${projectDir}/pages-${timestamp}`;
    if (!fs.existsSync(pagesDir)) {
      fs.mkdirSync(pagesDir, { recursive: true });
    }

    logger.info(`Loaded configuration: ${config.name}`);

    const { storage: linkStorage, linksFile } = await this.createLinkStorage(config, projectDir, logger);
    const linkManager = new LinkManager({ storage: linkStorage });
    linkManager.loadLinks(linksFile);
    logger.info(`Loaded ${linkManager.links.length} links from ${linksFile}`);

    if (linkManager.links.length === 0 && config.seedUrls && config.seedUrls.length > 0) {
      logger.info(`Initializing with ${config.seedUrls.length} seed URLs`);
      config.seedUrls.forEach(url => {
        try {
          linkManager.addLink(url, 'unfetched');
        } catch (error) {
          logger.error(`Failed to add seed URL ${url}: ${error.message}`);
        }
      });
      linkManager.saveLinks(linksFile, linkManager.links);
    }

    const browserManager = new BrowserManager();
    const loginHandler = new LoginHandler();
    const linkFinder = new LinkFinder();
    const pageParser = new PageParser();
    const markdownGenerator = new MarkdownGenerator();
    const pageStorage = new PageStorage(config, logger);
    await pageStorage.initialize(projectDir);
    const llmDataExtractor = new LLMDataExtractor(config.llmExtraction || {}, logger);
    const crawlJobService = new CrawlJobService({
      linkManager,
      config
    });
    const urlProcessingService = new UrlProcessingService(
      linkManager,
      logger,
      config.crawler.maxRetries || 3,
      linksFile
    );
    const metricsAdapter = new MetricsAdapter(logger);
    const loginOrchestrationService = new LoginOrchestrationService({
      browserManager,
      loginHandler,
      logger,
      config
    });
    const sessionService = new SessionService({
      browserManager,
      loginHandler,
      loginOrchestrationService,
      logger,
      config,
      metricsAdapter
    });
    const contentChangeDetector = config.crawler?.incremental === false
      ? null
      : new ContentChangeDetector(projectDir, logger);
    const webhookNotifier = new WebhookNotifier(config.notifications || {}, logger);

    const discoverAndStoreLinks = async (page, url) => {
      let newLinks = [];
      const parser = pageParser.parserManager
        ? await pageParser.parserManager.selectParser(url)
        : null;

      if (parser && typeof parser.supportsLinkDiscovery === 'function' && parser.supportsLinkDiscovery()) {
        logger.info('Using parser-based link discovery');
        newLinks = await parser.discoverLinks(page);
      } else {
        newLinks = await linkFinder.extractLinks(page, config.urlRules, {
          fetchMethod: config.crawler.fetchMethod,
          baseUrl: url
        });
      }

      if (newLinks.length > 0) {
        const beforeCount = linkManager.links.length;
        newLinks.forEach(link => {
          linkManager.addLink(link, 'unfetched');
        });
        const addedCount = Math.max(0, linkManager.links.length - beforeCount);
        if (addedCount > 0) {
          logger.info(`Found ${addedCount} new links`);
          statsTracker.addNewLinks(addedCount);
          linkManager.saveLinks(linksFile, linkManager.links);
        }
      }
    };

    const saveTablesAsCsv = async (pageData, url) => {
      const savedFiles = [];
      const tables = Array.isArray(pageData.tables) ? pageData.tables : [];
      const baseFilename = markdownGenerator.safeFilename(pageData.title || 'table', url);

      tables.forEach((table, index) => {
        const lines = [];
        if (Array.isArray(table.headers) && table.headers.length > 0) {
          lines.push(table.headers.map(escapeCsvCell).join(','));
        }
        if (Array.isArray(table.rows) && table.rows.length > 0) {
          table.rows.forEach(row => {
            if (Array.isArray(row)) {
              lines.push(row.map(escapeCsvCell).join(','));
            }
          });
        }
        const csvPath = path.join(pagesDir, `${baseFilename}_table_${index + 1}.csv`);
        fs.writeFileSync(csvPath, lines.join('\n'), 'utf-8');
        savedFiles.push(csvPath);
      });

      return savedFiles;
    };

    const logError = (url, error, duration = null) => {
      const suffix = duration !== null ? ` (${duration}s)` : '';
      logger.error(`Error processing ${url}${suffix}`, error);
    };

    const browserCrawlProcessor = new BrowserCrawlProcessor({
      config,
      logger,
      browserManager,
      loginHandler,
      loginOrchestrationService,
      sessionService,
      contentChangeDetector,
      webhookNotifier,
      linkFinder,
      pageParser,
      markdownGenerator,
      pagesDir,
      statsTracker,
      pageStorage,
      llmDataExtractor,
      urlProcessingService,
      metricsAdapter,
      discoverAndStoreLinks,
      saveTablesAsCsv,
      logError
    });

    logger.info(`Project directory: ${projectDir}`);
    logger.info(`Pages directory: ${pagesDir}`);
    logger.info(`Logs directory: ${logsDir}`);
    logger.info('Crawler initialized successfully');

    return {
      config,
      projectDir,
      logsDir,
      linksFile,
      pagesDir,
      logger,
      statsTracker,
      linkManager,
      browserManager,
      loginHandler,
      linkFinder,
      pageParser,
      markdownGenerator,
      pageStorage,
      llmDataExtractor,
      crawlJobService,
      urlProcessingService,
      metricsAdapter,
      loginOrchestrationService,
      sessionService,
      contentChangeDetector,
      webhookNotifier,
      browserCrawlProcessor
    };
  }
}

export default CrawlerBootstrapService;
