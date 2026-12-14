/**
 * WebhookNotifier - Sends non-blocking JSON alerts for doc changes or crawl failures.
 */
class WebhookNotifier {
  constructor(options = {}, logger = null) {
    this.webhookUrl = options.webhookUrl || process.env.CRAWLER_WEBHOOK_URL || null;
    this.timeoutMs = options.timeoutMs || 5000;
    this.logger = logger;
  }

  isEnabled() {
    return Boolean(this.webhookUrl);
  }

  async notify(event, payload = {}) {
    if (!this.isEnabled()) {
      return false;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();

    try {
      const response = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Connection: 'close'
        },
        body: JSON.stringify({
          event,
          timestamp: new Date().toISOString(),
          ...payload
        }),
        signal: controller.signal
      });

      const ok = response.ok;
      const status = response.status;
      await response.body?.cancel().catch(() => {});

      if (!ok) {
        this.logger?.warn(`Webhook notification failed: HTTP ${status}`);
        return false;
      }

      return true;
    } catch (error) {
      this.logger?.warn(`Webhook notification error: ${error.message}`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

export default WebhookNotifier;
