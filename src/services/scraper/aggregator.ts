import { StremioStream } from '../../types/stremio.js';
import { ScrapedStream } from '../../types/scraper.js';
import { TorrentioScraper } from './torrentio.js';
import { CometScraper } from './comet.js';
import { sortStreams, extractResolution, extractSeeders, hasExplicitSeeders } from './sorter.js';
import { OpenListClient } from '../openlist/client.js';
import { normalizeDriveName } from '../openlist/resolver.js';

export interface FetchStreamsOptions {
  waitForCache?: boolean;
  cacheTimeoutMs?: number;
}

export interface FetchStreamsResult {
  streams: StremioStream[];
  cachePending: boolean;
}

const DEFAULT_CACHE_TIMEOUT_MS = 3500;
const WAIT_CACHE_TIMEOUT_MS = 10000;
const RAW_SCRAPE_CACHE_TTL_MS = 15000;
const RAW_SCRAPE_CACHE_MAX_ENTRIES = 50;

export class ScraperAggregator {
  private torrentio: TorrentioScraper;
  private comet: CometScraper;
  private static rawScrapeCache = new Map<string, { streams: ScrapedStream[]; expiresAt: number }>();

  static clearRawScrapeCache(): void {
    ScraperAggregator.rawScrapeCache.clear();
  }

  constructor(
    torrentioUrl: string,
    cometUrl: string,
    private openlistClient?: OpenListClient,
    private defaultDrive: string = '115'
  ) {
    this.torrentio = new TorrentioScraper(torrentioUrl);
    this.comet = new CometScraper(cometUrl);
  }

  async fetchStreams(
    type: string,
    id: string,
    baseUrl: string,
    configPath?: string
  ): Promise<StremioStream[]> {
    const result = await this.fetchStreamsWithMeta(type, id, baseUrl, configPath);
    return result.streams;
  }

  async fetchStreamsWithMeta(
    type: string,
    id: string,
    baseUrl: string,
    configPath?: string,
    options?: FetchStreamsOptions
  ): Promise<FetchStreamsResult> {
    const waitForCache = options?.waitForCache === true;
    const timeoutMs =
      options?.cacheTimeoutMs ?? (waitForCache ? WAIT_CACHE_TIMEOUT_MS : DEFAULT_CACHE_TIMEOUT_MS);
    const scrapeKey = `${type}:${id}`;

    // Start OpenList hash discovery in parallel with upstream scraping so directory
    // refreshes overlap with Torrentio/Comet network latency.
    const liveHashDrives = new Map<string, Set<string>>();
    const verifiedHashes = new Set<string>();
    const explicitlyUnverified = new Set<string>();
    const queuedVerify = new Set<string>();
    const verifyPromises: Promise<void>[] = [];
    let uniqueStreamsRef: ScrapedStream[] | null = null;
    let uniqueHashSet: Set<string> | null = null;

    const mergeHashDrives = (hash: string, drives?: Iterable<string>) => {
      const lower = hash.toLowerCase();
      let set = liveHashDrives.get(lower);
      if (!set) {
        set = new Set<string>();
        liveHashDrives.set(lower, set);
      }
      if (drives) {
        for (const d of drives) {
          if (d) set.add(d);
        }
      }
    };

    const queueVerifyForHash = (hash: string) => {
      if (!this.openlistClient || queuedVerify.has(hash)) return;
      if (uniqueHashSet && !uniqueHashSet.has(hash)) return;
      queuedVerify.add(hash);

      const drives = liveHashDrives.get(hash);
      const p = (async () => {
        if (typeof this.openlistClient!.hasCachedContent === 'function') {
          const hasContent = await this.openlistClient!.hasCachedContent(
            hash,
            drives && drives.size > 0 ? drives : undefined
          );
          if (hasContent) verifiedHashes.add(hash);
          else explicitlyUnverified.add(hash);
        } else {
          verifiedHashes.add(hash);
        }
      })().catch(() => {});
      verifyPromises.push(p);
    };

    const queueVerifyAllKnown = () => {
      if (!uniqueStreamsRef || !this.openlistClient) return;
      for (const s of uniqueStreamsRef) {
        if (liveHashDrives.has(s.infoHash)) {
          queueVerifyForHash(s.infoHash);
        }
      }
    };

    const startHashDiscovery = (): Promise<void> | null => {
      if (!this.openlistClient) return null;
      if (typeof this.openlistClient.getCachedHashDrives === 'function') {
        return this.openlistClient
          .getCachedHashDrives(false, (drive, hashes) => {
            for (const h of hashes) {
              mergeHashDrives(h, [drive]);
              if (uniqueHashSet?.has(h)) {
                queueVerifyForHash(h);
              }
            }
          })
          .then((map) => {
            for (const [h, drives] of map) {
              mergeHashDrives(h, drives);
            }
          })
          .catch(() => {});
      }
      return this.openlistClient
        .getAllCachedHashes()
        .then((hashes) => {
          for (const h of hashes) {
            mergeHashDrives(h);
          }
        })
        .catch(() => {});
    };

    const hashDiscoveryPromise = startHashDiscovery();

    // Reuse recent scraped results on silent Harbor follow-up requests so we do
    // not hammer Torrentio/Comet twice for the same episode.
    let uniqueStreams: ScrapedStream[];
    const now = Date.now();
    const cachedScrape = waitForCache ? ScraperAggregator.rawScrapeCache.get(scrapeKey) : undefined;
    if (cachedScrape && cachedScrape.expiresAt > now) {
      uniqueStreams = cachedScrape.streams;
    } else {
      const results = await Promise.allSettled([
        this.torrentio.fetchStreams(type, id),
        this.comet.fetchStreams(type, id)
      ]);

      const allStreams: ScrapedStream[] = [];
      for (const r of results) {
        if (r.status === 'fulfilled' && Array.isArray(r.value)) {
          allStreams.push(...r.value);
        }
      }

      // Deduplicate by lowercased infoHash while merging behaviorHints and seeders
      const streamMap = new Map<string, ScrapedStream>();
      for (const stream of allStreams) {
        const hash = stream.infoHash.toLowerCase();
        const normalizedStream = { ...stream, infoHash: hash };
        if (!streamMap.has(hash)) {
          streamMap.set(hash, normalizedStream);
        } else {
          const existing = streamMap.get(hash)!;
          const mergedHints = {
            ...(existing.behaviorHints || {}),
            ...(normalizedStream.behaviorHints || {})
          };

          const existingSeeders =
            existing.seeders ?? extractSeeders(`${existing.title} ${existing.description || ''}`);
          const streamSeeders =
            stream.seeders ?? extractSeeders(`${stream.title} ${stream.description || ''}`);
          const bestSeeders = Math.max(existingSeeders, streamSeeders);

          // Prefer stream with richer information (longer title) or Comet RTN badges
          const baseStream =
            stream.title.length > existing.title.length ? normalizedStream : existing;

          let enrichedTitle = baseStream.title;
          let enrichedDesc = baseStream.description || baseStream.title;

          // If chosen stream lacks explicit seeders or had 👤 0, update with the best seeders count
          if (bestSeeders > 0) {
            if (/👤\s*0\b/.test(enrichedTitle)) {
              enrichedTitle = enrichedTitle.replace(/👤\s*0\b/, `👤 ${bestSeeders}`);
            } else if (!hasExplicitSeeders(enrichedTitle)) {
              if (enrichedTitle.includes('💾')) {
                enrichedTitle = enrichedTitle.replace('💾', `👤 ${bestSeeders} 💾`);
              } else {
                enrichedTitle = `${enrichedTitle}\n👤 ${bestSeeders}`;
              }
            }

            if (enrichedDesc) {
              if (/👤\s*0\b/.test(enrichedDesc)) {
                enrichedDesc = enrichedDesc.replace(/👤\s*0\b/, `👤 ${bestSeeders}`);
              } else if (!hasExplicitSeeders(enrichedDesc)) {
                if (enrichedDesc.includes('💾')) {
                  enrichedDesc = enrichedDesc.replace('💾', `👤 ${bestSeeders} 💾`);
                } else {
                  enrichedDesc = `${enrichedDesc}\n👤 ${bestSeeders}`;
                }
              }
            }
          }

          streamMap.set(hash, {
            ...baseStream,
            title: enrichedTitle,
            description: enrichedDesc,
            seeders: bestSeeders > 0 ? bestSeeders : baseStream.seeders,
            behaviorHints: mergedHints
          });
        }
      }

      uniqueStreams = Array.from(streamMap.values());
      if (uniqueStreams.length > 0) {
        if (ScraperAggregator.rawScrapeCache.size >= RAW_SCRAPE_CACHE_MAX_ENTRIES) {
          const oldestKey = ScraperAggregator.rawScrapeCache.keys().next().value;
          if (oldestKey !== undefined) ScraperAggregator.rawScrapeCache.delete(oldestKey);
        }
        ScraperAggregator.rawScrapeCache.set(scrapeKey, {
          streams: uniqueStreams,
          expiresAt: Date.now() + RAW_SCRAPE_CACHE_TTL_MS
        });
      }
    }

    uniqueStreamsRef = uniqueStreams;
    uniqueHashSet = new Set(uniqueStreams.map((s) => s.infoHash));
    queueVerifyAllKnown();

    let cachePending = false;
    if (this.openlistClient && hashDiscoveryPromise) {
      let timeoutId: NodeJS.Timeout | null = null;
      let cacheDone = false;

      const checkCachePromise = (async () => {
        await hashDiscoveryPromise;
        queueVerifyAllKnown();
        await Promise.allSettled(verifyPromises);
        // Pick up any verification promises queued after a late drive settled
        if (verifyPromises.length > 0) {
          await Promise.allSettled(verifyPromises);
        }
        cacheDone = true;
      })();

      // Keep the background check alive cleanly if we time out early.
      checkCachePromise.catch(() => {});

      try {
        await Promise.race([
          checkCachePromise,
          new Promise<void>((resolve) => {
            timeoutId = setTimeout(resolve, timeoutMs);
          })
        ]);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

      if (!cacheDone) {
        cachePending = true;
        // Apply SWR fallback for previously verified cached items while the refresh finishes.
        const staleMap =
          typeof this.openlistClient.peekStaleCachedHashDrives === 'function'
            ? this.openlistClient.peekStaleCachedHashDrives()
            : null;
        if (typeof this.openlistClient.peekCachedContent === 'function') {
          for (const s of uniqueStreams) {
            if (verifiedHashes.has(s.infoHash) || explicitlyUnverified.has(s.infoHash)) continue;
            const inLiveOrStale = liveHashDrives.has(s.infoHash) || Boolean(staleMap?.has(s.infoHash));
            if (inLiveOrStale && this.openlistClient.peekCachedContent(s.infoHash) === true) {
              verifiedHashes.add(s.infoHash);
            }
          }
        }
        console.warn(
          `[Stream] ⏳ OpenList cache check timed out after ${timeoutMs}ms for "${id}" (verified=${verifiedHashes.size}); continuing in background`
        );
      }
    }

    uniqueStreams = uniqueStreams.map((s) => ({
      ...s,
      isCached: verifiedHashes.has(s.infoHash)
    }));

    // Sort streams according to Comet / RTN ranking standards
    const sortedStreams = sortStreams(uniqueStreams);

    const driveLabel = normalizeDriveName(this.defaultDrive || '115');

    // Rewrite stream URLs to StremList /play endpoint
    const formatted = sortedStreams.map((item) => {
      const playRoute = configPath ? `/${configPath}/play/${item.infoHash}` : `/play/${item.infoHash}`;
      const params = new URLSearchParams();
      params.set('type', type);
      params.set('id', id);
      if (item.fileIdx !== undefined) {
        params.set('fileIdx', String(item.fileIdx));
      }
      if (item.title) {
        params.set('title', item.title.split('\n')[0]);
      }
      if (item.behaviorHints?.filename) {
        params.set('filename', item.behaviorHints.filename);
      }

      const streamUrl = `${baseUrl.replace(/\/+$/, '')}${playRoute}?${params.toString()}`;

      // Format name to match Comet:
      // Cached streams get ⚡ (e.g. "[115⚡] StremList 2160p") -> Harbor matches /[⚡✅]/ and marks CACHED
      // Uncached streams get 🧲 (e.g. "[115🧲] StremList 2160p") -> matches Comet source code for torrents and avoids Harbor's UNCACHED_EMOJI_RX trust filter rejection
      const icon = item.isCached ? '⚡' : '🧲';
      const res = extractResolution(`${item.name} ${item.title} ${item.description || ''}`).label;
      const resSuffix = res ? ` ${res}` : '';
      const prefix = `[${driveLabel}${icon}] StremList${resSuffix}`;
      const cleanItemName = (item.name || 'P2P').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();

      const behaviorHints: Record<string, any> = {
        bingeGroup: `stremlist-${item.infoHash}`
      };
      if (item.behaviorHints?.filename) {
        behaviorHints.filename = item.behaviorHints.filename;
      }
      if (
        typeof item.behaviorHints?.videoSize === 'number' &&
        item.behaviorHints.videoSize > 0
      ) {
        behaviorHints.videoSize = Math.floor(item.behaviorHints.videoSize);
      }

      return {
        name: `${prefix}\n${cleanItemName}`,
        title: item.title,
        url: streamUrl,
        behaviorHints
      };
    });

    return { streams: formatted, cachePending };
  }
}
