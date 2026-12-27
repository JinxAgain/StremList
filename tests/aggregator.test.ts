import { describe, it, expect, vi } from 'vitest';
import { ScraperAggregator } from '../src/services/scraper/aggregator.js';
import { TorrentioScraper } from '../src/services/scraper/torrentio.js';
import { CometScraper } from '../src/services/scraper/comet.js';

describe('Scraper Aggregator Service', () => {
  it('deduplicates streams by infoHash and rewrites stream URLs to /play/:hash', async () => {
    const aggregator = new ScraperAggregator('https://torrentio.strem.fun', 'https://comet.test');

    const testHash = '0123456789abcdef0123456789abcdef01234567';

    vi.spyOn(TorrentioScraper.prototype, 'fetchStreams').mockResolvedValue([
      {
        infoHash: testHash,
        name: 'Torrentio\n1080p',
        title: 'Movie 1080p\n👤 50',
        fileIdx: 0
      }
    ]);

    vi.spyOn(CometScraper.prototype, 'fetchStreams').mockResolvedValue([
      {
        infoHash: testHash.toUpperCase(), // Test case-insensitive deduplication
        name: 'Comet\n1080p',
        title: 'Movie 1080p\n👤 100',
        fileIdx: 0
      }
    ]);

    const streams = await aggregator.fetchStreams('movie', 'tt1234567', 'http://127.0.0.1:7000');

    expect(streams).toHaveLength(1);
    expect(streams[0].url).toContain(`http://127.0.0.1:7000/play/${testHash}`);
    expect(streams[0].url).toContain('type=movie');
    expect(streams[0].url).toContain('id=tt1234567');
    expect(streams[0].name).toContain('StremList');
  });

  it('includes configPath in rewritten play URL if provided', async () => {
    const aggregator = new ScraperAggregator('https://torrentio.strem.fun', 'https://comet.test');
    const testHash = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd';

    vi.spyOn(TorrentioScraper.prototype, 'fetchStreams').mockResolvedValue([
      {
        infoHash: testHash,
        name: 'Torrentio\n4K',
        title: 'Movie 4K',
        fileIdx: 0
      }
    ]);
    vi.spyOn(CometScraper.prototype, 'fetchStreams').mockResolvedValue([]);

    const streams = await aggregator.fetchStreams('movie', 'tt1234567', 'http://127.0.0.1:7000', 'custom_config_123');

    expect(streams).toHaveLength(1);
    expect(streams[0].url).toContain(`http://127.0.0.1:7000/custom_config_123/play/${testHash}`);
  });

  it('tolerates scraper failure and returns streams from healthy scrapers', async () => {
    const aggregator = new ScraperAggregator('https://torrentio.strem.fun', 'https://comet.test');
    const testHash = '1111111111222222222233333333334444444444';

    vi.spyOn(TorrentioScraper.prototype, 'fetchStreams').mockResolvedValue([
      {
        infoHash: testHash,
        name: 'Torrentio',
        title: 'Healthy Stream',
        fileIdx: 0
      }
    ]);
    vi.spyOn(CometScraper.prototype, 'fetchStreams').mockRejectedValue(new Error('Network timeout'));

    const streams = await aggregator.fetchStreams('movie', 'tt1234567', 'http://127.0.0.1:7000');

    expect(streams).toHaveLength(1);
    expect(streams[0].url).toContain(testHash);
  });

  it('correctly labels cached streams with ⚡ and uncached with ⬇️ based on OpenList', async () => {
    const cachedHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const uncachedHash = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    const mockOpenListClient = {
      getAllCachedHashes: vi.fn().mockResolvedValue(new Set([cachedHash]))
    } as any;

    const aggregator = new ScraperAggregator(
      'https://torrentio.strem.fun',
      'https://comet.test',
      mockOpenListClient,
      '115'
    );

    vi.spyOn(TorrentioScraper.prototype, 'fetchStreams').mockResolvedValue([
      {
        infoHash: uncachedHash,
        name: 'Torrentio 1080p',
        title: 'Uncached Movie 1080p',
        fileIdx: 0
      },
      {
        infoHash: cachedHash,
        name: 'Torrentio 1080p',
        title: 'Cached Movie 1080p',
        fileIdx: 0
      }
    ]);
    vi.spyOn(CometScraper.prototype, 'fetchStreams').mockResolvedValue([]);

    const streams = await aggregator.fetchStreams('movie', 'tt1234567', 'http://127.0.0.1:7000');

    expect(streams).toHaveLength(2);
    // Cached stream sorted first, with ⚡
    expect(streams[0].url).toContain(cachedHash);
    expect(streams[0].name).toContain('[115⚡]');

    // Uncached stream sorted second, with 🧲
    expect(streams[1].url).toContain(uncachedHash);
    expect(streams[1].name).toContain('[115🧲]');
  });

  it('preserves Comet description and behaviorHints', async () => {
    const testHash = 'cccccccccccccccccccccccccccccccccccccccc';
    const aggregator = new ScraperAggregator('https://torrentio.strem.fun', 'https://comet.test');

    vi.spyOn(TorrentioScraper.prototype, 'fetchStreams').mockResolvedValue([]);
    vi.spyOn(CometScraper.prototype, 'fetchStreams').mockResolvedValue([
      {
        infoHash: testHash,
        name: 'Comet 2160p',
        title: 'Full Title from Comet\n💾 15 GB 👤 500',
        description: 'Full Title from Comet\n💾 15 GB 👤 500',
        behaviorHints: {
          filename: 'Movie.2024.2160p.mkv',
          videoSize: 16106127360
        }
      }
    ]);

    const streams = await aggregator.fetchStreams('movie', 'tt1234567', 'http://127.0.0.1:7000');

    expect(streams).toHaveLength(1);
    expect(streams[0].title).toBe('Full Title from Comet\n💾 15 GB 👤 500');
    expect(streams[0].behaviorHints?.filename).toBe('Movie.2024.2160p.mkv');
    expect(streams[0].behaviorHints?.videoSize).toBe(16106127360);
  });

  it('does not label streams with ⚡ if the hash folder exists but contains 0 files', async () => {
    const emptyHash = 'dddddddddddddddddddddddddddddddddddddddd';

    const mockOpenListClient = {
      getAllCachedHashes: vi.fn().mockResolvedValue(new Set([emptyHash])),
      hasCachedContent: vi.fn().mockResolvedValue(false) // Folder exists but has 0 files
    } as any;

    const aggregator = new ScraperAggregator(
      'https://torrentio.strem.fun',
      'https://comet.test',
      mockOpenListClient,
      '115'
    );

    vi.spyOn(TorrentioScraper.prototype, 'fetchStreams').mockResolvedValue([
      {
        infoHash: emptyHash,
        name: 'Torrentio 1080p',
        title: 'Empty Folder Movie 1080p',
        fileIdx: 0
      }
    ]);
    vi.spyOn(CometScraper.prototype, 'fetchStreams').mockResolvedValue([]);

    const streams = await aggregator.fetchStreams('movie', 'tt1234567', 'http://127.0.0.1:7000');
    expect(streams).toHaveLength(1);
    // Crucially: marked with 🧲 (uncached), NEVER ⚡!
    expect(streams[0].name).toContain('[115🧲]');
    expect(streams[0].name).not.toContain('⚡');
  });

  it('times out slow OpenList cache checks after 3.5s so stream discovery never hangs', async () => {
    vi.useFakeTimers();
    try {
      ScraperAggregator.clearRawScrapeCache();
      const slowHash = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
      const mockOpenListClient = {
        getAllCachedHashes: vi.fn().mockImplementation(
          () => new Promise((resolve) => setTimeout(() => resolve(new Set([slowHash])), 10000))
        )
      } as any;

      const aggregator = new ScraperAggregator(
        'https://torrentio.strem.fun',
        'https://comet.test',
        mockOpenListClient,
        'pikpak'
      );

      vi.spyOn(TorrentioScraper.prototype, 'fetchStreams').mockResolvedValue([
        {
          infoHash: slowHash,
          name: 'Torrentio 1080p',
          title: 'Fast Fallback Stream 1080p',
          fileIdx: 0
        }
      ]);
      vi.spyOn(CometScraper.prototype, 'fetchStreams').mockResolvedValue([]);

      const fetchPromise = aggregator.fetchStreamsWithMeta('movie', 'tt1234567', 'http://127.0.0.1:7000');
      await vi.advanceTimersByTimeAsync(3600);
      const res = await fetchPromise;

      expect(res.cachePending).toBe(true);
      expect(res.streams).toHaveLength(1);
      expect(res.streams[0].name).toContain('[PikPak🧲]');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports fast drive cached items even when another drive stalls past timeout', async () => {
    vi.useFakeTimers();
    try {
      ScraperAggregator.clearRawScrapeCache();
      const pikpakHash = '1234567890123456789012345678901234567890';
      const mockOpenListClient = {
        getCachedHashDrives: vi.fn().mockImplementation(
          async (_forceRefresh: boolean, onDriveSettled?: (drive: string, hashes: Set<string>) => void) => {
            // PikPak responds quickly
            onDriveSettled?.('PikPak', new Set([pikpakHash]));
            // 115 stalls past 3.5s
            await new Promise((resolve) => setTimeout(resolve, 8000));
            return new Map([[pikpakHash, new Set(['PikPak'])]]);
          }
        ),
        hasCachedContent: vi.fn().mockResolvedValue(true)
      } as any;

      const aggregator = new ScraperAggregator(
        'https://torrentio.strem.fun',
        'https://comet.test',
        mockOpenListClient,
        'pikpak'
      );

      vi.spyOn(TorrentioScraper.prototype, 'fetchStreams').mockResolvedValue([
        {
          infoHash: pikpakHash,
          name: 'Torrentio 1080p',
          title: 'Friends S06E01 1080p',
          fileIdx: 0
        }
      ]);
      vi.spyOn(CometScraper.prototype, 'fetchStreams').mockResolvedValue([]);

      const p = aggregator.fetchStreamsWithMeta('series', 'tt0108778:6:1', 'http://127.0.0.1:7000');
      await vi.advanceTimersByTimeAsync(3600);
      const res = await p;

      expect(res.cachePending).toBe(true);
      expect(res.streams[0].name).toContain('[PikPak⚡]');
      expect(mockOpenListClient.hasCachedContent).toHaveBeenCalledWith(
        pikpakHash,
        expect.any(Set)
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses raw scrape cache on waitForCache follow-up and returns updated cached status', async () => {
    vi.useFakeTimers();
    try {
      ScraperAggregator.clearRawScrapeCache();
      const targetHash = 'abababababababababababababababababababab';
      let scanFinished = false;
      const mockOpenListClient = {
        getCachedHashDrives: vi.fn().mockImplementation(async () => {
          if (scanFinished) return new Map([[targetHash, new Set(['PikPak'])]]);
          await new Promise((resolve) => setTimeout(resolve, 4200));
          scanFinished = true;
          return new Map([[targetHash, new Set(['PikPak'])]]);
        }),
        hasCachedContent: vi.fn().mockResolvedValue(true)
      } as any;

      const aggregator = new ScraperAggregator(
        'https://torrentio.strem.fun',
        'https://comet.test',
        mockOpenListClient,
        'pikpak'
      );

      const torrentioSpy = vi.spyOn(TorrentioScraper.prototype, 'fetchStreams').mockResolvedValue([
        {
          infoHash: targetHash,
          name: 'Torrentio 1080p',
          title: 'Followup Test 1080p',
          fileIdx: 0
        }
      ]);
      const cometSpy = vi.spyOn(CometScraper.prototype, 'fetchStreams').mockResolvedValue([]);

      const firstPromise = aggregator.fetchStreamsWithMeta('series', 'tt9999999:1:1', 'http://127.0.0.1:7000');
      await vi.advanceTimersByTimeAsync(3600);
      const first = await firstPromise;
      expect(first.cachePending).toBe(true);
      expect(first.streams[0].name).toContain('[PikPak🧲]');
      expect(torrentioSpy).toHaveBeenCalledTimes(1);
      expect(cometSpy).toHaveBeenCalledTimes(1);

      const followupPromise = aggregator.fetchStreamsWithMeta(
        'series',
        'tt9999999:1:1',
        'http://127.0.0.1:7000',
        undefined,
        { waitForCache: true }
      );
      await vi.advanceTimersByTimeAsync(5000);
      const followup = await followupPromise;

      expect(followup.cachePending).toBe(false);
      expect(followup.streams[0].name).toContain('[PikPak⚡]');
      // Follow-up reused raw scrape cache instead of re-scraping Torrentio/Comet
      expect(torrentioSpy).toHaveBeenCalledTimes(1);
      expect(cometSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses SWR peekCachedContent fallback when cache check times out', async () => {
    vi.useFakeTimers();
    try {
      ScraperAggregator.clearRawScrapeCache();
      const swrHash = 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd';
      const mockOpenListClient = {
        getCachedHashDrives: vi.fn().mockImplementation(
          () => new Promise((resolve) => setTimeout(() => resolve(new Map([[swrHash, new Set(['PikPak'])]])), 9000))
        ),
        peekStaleCachedHashDrives: vi.fn().mockReturnValue(new Map([[swrHash, new Set(['PikPak'])]])),
        peekCachedContent: vi.fn().mockReturnValue(true),
        hasCachedContent: vi.fn().mockResolvedValue(true)
      } as any;

      const aggregator = new ScraperAggregator(
        'https://torrentio.strem.fun',
        'https://comet.test',
        mockOpenListClient,
        'pikpak'
      );

      vi.spyOn(TorrentioScraper.prototype, 'fetchStreams').mockResolvedValue([
        {
          infoHash: swrHash,
          name: 'Torrentio 1080p',
          title: 'SWR Movie 1080p',
          fileIdx: 0
        }
      ]);
      vi.spyOn(CometScraper.prototype, 'fetchStreams').mockResolvedValue([]);

      const p = aggregator.fetchStreamsWithMeta('movie', 'tt7777777', 'http://127.0.0.1:7000');
      await vi.advanceTimersByTimeAsync(3600);
      const res = await p;

      expect(res.cachePending).toBe(true);
      expect(res.streams[0].name).toContain('[PikPak⚡]');
    } finally {
      vi.useRealTimers();
    }
  });
});
