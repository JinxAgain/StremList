import { Request, Response } from 'express';
import { loadConfig } from '../config.js';
import { ScraperAggregator } from '../services/scraper/aggregator.js';
import { OpenListClient } from '../services/openlist/client.js';

export async function handleStream(req: Request, res: Response) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Expose-Headers', 'X-StremList-Cache-Pending');
  res.setHeader('Content-Type', 'application/json');

  try {
    const { type, id: rawId, config: configParam } = req.params;
    const cleanId = (rawId || '').replace(/\.json$/, '');

    if (!cleanId || !type) {
      return res.json({ streams: [] });
    }

    const config = loadConfig(configParam);
    const openlistClient = new OpenListClient(config.openlistUrl, config.openlistToken);
    const aggregator = new ScraperAggregator(
      config.torrentioUrl,
      config.cometUrl,
      openlistClient,
      config.defaultDrive
    );

    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.get('host') || `127.0.0.1:${config.port}`;
    const baseUrl = `${protocol}://${host}`;
    const waitForCache = req.header('x-harbor-wait-cache') === '1';

    console.log(`[Stream] 🎬 Stream discovery request for ${type}: "${cleanId}"${waitForCache ? ' (wait-cache)' : ''}`);
    const { streams, cachePending } = await aggregator.fetchStreamsWithMeta(
      type,
      cleanId,
      baseUrl,
      configParam,
      { waitForCache }
    );
    if (cachePending) {
      res.setHeader('X-StremList-Cache-Pending', '1');
    }
    console.log(`[Stream] ✅ Aggregated ${streams.length} unique streams for "${cleanId}"${cachePending ? ' (cache-pending)' : ''}`);

    return res.json({ streams });
  } catch (error) {
    return res.json({ streams: [] });
  }
}
