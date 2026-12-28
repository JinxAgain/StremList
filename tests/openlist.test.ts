import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OpenListClient } from '../src/services/openlist/client.js';
import { PlaybackResolver, clearPlayUrlCache } from '../src/services/openlist/resolver.js';
import { AppConfig } from '../src/config.js';

const mockConfig: AppConfig = {
  port: 7000,
  openlistUrl: 'http://127.0.0.1:5244',
  openlistToken: 'mock-token',
  defaultDrive: '115',
  pikpakActivateMount: '',
  pikpakPrewarmNext: 1,
  torrentioUrl: '',
  cometUrl: '',
  pollTimeout: 2, // 2 seconds for test speed
  pollInterval: 100, // 100ms for test speed
  subtitleEnabled: false,
  subtitleLang: 'bilingual',
  subtitleSource: 'all',
  subtitleMaxResults: 8,
  subtitleShowOriginal: false,
  subtitleKeepOriginalFormat: false
};

describe('OpenList Client & Playback Resolver', () => {
  beforeEach(() => {
    clearPlayUrlCache();
    OpenListClient.clearRawUrlCache();
    vi.restoreAllMocks();
  });
  it('returns direct link immediately if file is already cached in default drive', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');

    vi.spyOn(client, 'list').mockResolvedValue({
      content: [
        { name: 'Inception.2010.1080p.mkv', size: 10 * 1024 * 1024 * 1024, is_dir: false }
      ]
    });
    vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://115.com/download/direct_inception.mkv');
    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload');

    const resolver = new PlaybackResolver(client, mockConfig);
    const url = await resolver.resolvePlayUrl('testhash123', { type: 'movie' });

    expect(url).toBe('https://115.com/download/direct_inception.mkv');
    expect(addOfflineSpy).not.toHaveBeenCalled();
  });

  it('checks fallback drive if default drive has no cache', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['115', 'PikPak']);

    vi.spyOn(client, 'list').mockImplementation(async (path: string) => {
      if (path.startsWith('/115/')) {
        return { content: [] };
      }
      if (path.toLowerCase().startsWith('/pikpak/')) {
        return {
          content: [
            { name: 'Inception.2010.1080p.mkv', size: 10 * 1024 * 1024 * 1024, is_dir: false }
          ]
        };
      }
      return { content: [] };
    });
    vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://pikpak.me/download/direct_inception.mkv');
    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload');

    const resolver = new PlaybackResolver(client, mockConfig);
    const url = await resolver.resolvePlayUrl('testhash123', { type: 'movie' });

    expect(url).toBe('https://pikpak.me/download/direct_inception.mkv');
    expect(addOfflineSpy).not.toHaveBeenCalled();
  });

  it('triggers offline task and polls until video appears on cache miss', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['115']);

    let pollCount = 0;
    vi.spyOn(client, 'list').mockImplementation(async () => {
      pollCount++;
      if (pollCount < 4) {
        return { content: [] };
      }
      return {
        content: [
          { name: 'Oppenheimer.2023.1080p.mkv', size: 8 * 1024 * 1024 * 1024, is_dir: false }
        ]
      };
    });

    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload').mockResolvedValue(true);
    vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://115.com/download/oppenheimer.mkv');

    const resolver = new PlaybackResolver(client, mockConfig);
    const url = await resolver.resolvePlayUrl('oppenheimerhash', { type: 'movie' });

    expect(addOfflineSpy).toHaveBeenCalledWith(
      '/115/StremList/oppenheimerhash',
      ['magnet:?xt=urn:btih:oppenheimerhash'],
      '115'
    );
    expect(url).toBe('https://115.com/download/oppenheimer.mkv');
  });

  it('throws OFFLINE_DOWNLOAD_TIMEOUT if video does not appear before timeout', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');

    vi.spyOn(client, 'list').mockResolvedValue({ content: [] });
    vi.spyOn(client, 'addOfflineDownload').mockResolvedValue(true);

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      pollTimeout: 0.3, // 300ms
      pollInterval: 50
    });

    await expect(resolver.resolvePlayUrl('slowdownloadhash', { type: 'movie' }))
      .rejects
      .toThrow('OFFLINE_DOWNLOAD_TIMEOUT');
  });

  it('aborts polling immediately when abort callback is triggered', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');

    vi.spyOn(client, 'list').mockResolvedValue({ content: [] });
    vi.spyOn(client, 'addOfflineDownload').mockResolvedValue(true);

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      pollTimeout: 5,
      pollInterval: 100
    });

    let triggerAbort: (() => void) | undefined;
    const playPromise = resolver.resolvePlayUrl(
      'aborthash',
      { type: 'movie' },
      (abortFn) => {
        triggerAbort = abortFn;
      }
    );

    // Trigger client abort after 150ms
    setTimeout(() => {
      if (triggerAbort) triggerAbort();
    }, 150);

    await expect(playPromise).rejects.toThrow('CLIENT_ABORTED');
  });

  it('getRawUrl for 115 returns OpenList /d/ proxy stream link with sign', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');

    vi.spyOn(client as any, 'request').mockResolvedValue({
      code: 200,
      message: 'success',
      data: {
        raw_url: 'https://cdnfhnfile.115cdn.net/123/movie.mkv?k=test',
        sign: 'mocksig123'
      }
    });

    const url = await client.getRawUrl('/115/StremList/hash/movie.mkv');
    expect(url).toBe('http://127.0.0.1:5244/d/115/StremList/hash/movie.mkv?sign=mocksig123');
  });

  it('getRawUrl prepends baseUrl if raw_url is a relative path', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');

    vi.spyOn(client as any, 'request').mockResolvedValue({
      code: 200,
      message: 'success',
      data: {
        raw_url: '/d/PikPak/StremList/hash/movie.mkv?sign=mocksig456',
        sign: 'mocksig456'
      }
    });

    const url = await client.getRawUrl('/PikPak/StremList/hash/movie.mkv');
    expect(url).toBe('http://127.0.0.1:5244/d/PikPak/StremList/hash/movie.mkv?sign=mocksig456');
  });

  it('automatically attempts token refresh when receiving 401 from OpenList', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'expired-token');
    const refreshSpy = vi.spyOn(client, 'refreshToken').mockResolvedValue('refreshed-new-token');

    let callCount = 0;
    vi.spyOn((client as any).http, 'post').mockImplementation(async () => {
      callCount++;
      if (callCount <= 2) {
        return { data: { code: 401, message: 'token is expired' } };
      }
      return {
        data: {
          code: 200,
          data: { content: [{ name: 'test.mkv', size: 1000, is_dir: false }] }
        }
      };
    });

    const res = await client.list('/115');
    expect(refreshSpy).toHaveBeenCalled();
    expect(res.content?.length).toBe(1);
    expect(res.content?.[0].name).toBe('test.mkv');
  });

  it('caches resolved play URLs to avoid duplicate API calls on subsequent requests', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'list').mockResolvedValue({
      content: [{ name: 'Movie.2024.mkv', size: 1000, is_dir: false }]
    });
    const getRawSpy = vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://115.com/direct/movie.mkv');

    const resolver = new PlaybackResolver(client, mockConfig);
    const url1 = await resolver.resolvePlayUrl('cachetest1', { type: 'movie' });
    const url2 = await resolver.resolvePlayUrl('cachetest1', { type: 'movie' });

    expect(url1).toBe('https://115.com/direct/movie.mkv');
    expect(url2).toBe('https://115.com/direct/movie.mkv');
    expect(getRawSpy).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent in-flight resolution requests into a single OpenList call', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'list').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return { content: [{ name: 'Concurrent.2024.mkv', size: 1000, is_dir: false }] };
    });
    const getRawSpy = vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://115.com/direct/concurrent.mkv');

    const resolver = new PlaybackResolver(client, mockConfig);
    const [url1, url2, url3] = await Promise.all([
      resolver.resolvePlayUrl('inflighttest', { type: 'movie' }),
      resolver.resolvePlayUrl('inflighttest', { type: 'movie' }),
      resolver.resolvePlayUrl('inflighttest', { type: 'movie' })
    ]);

    expect(url1).toBe('https://115.com/direct/concurrent.mkv');
    expect(url2).toBe('https://115.com/direct/concurrent.mkv');
    expect(url3).toBe('https://115.com/direct/concurrent.mkv');
    expect(getRawSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to live refresh when a recent offline task exists to prevent duplicate offline downloads', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['115']);

    let fileReadyInCloud = false;
    vi.spyOn(client, 'list').mockImplementation(async (_path: string, refresh?: boolean) => {
      if (!fileReadyInCloud || !refresh) {
        return { content: [] };
      }
      return {
        content: [{ name: 'Below.S01E03.2160p.mkv', size: 5 * 1024 * 1024 * 1024, is_dir: false }]
      };
    });

    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload').mockResolvedValue(true);
    vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://115.com/direct/below_e03.mkv');

    const fastResolver = new PlaybackResolver(client, {
      ...mockConfig,
      pollTimeout: 0.15,
      pollInterval: 50
    });

    // 1st attempt: submits offline download and times out before file is ready
    await expect(
      fastResolver.resolvePlayUrl('belowhash123', { type: 'series', season: 1, episode: 3 })
    ).rejects.toThrow('OFFLINE_DOWNLOAD_TIMEOUT');
    expect(addOfflineSpy).toHaveBeenCalledTimes(1);

    // Cloud completes download right after; 2nd request should force refresh parent + targetPath and hit cache immediately
    fileReadyInCloud = true;
    const url = await fastResolver.resolvePlayUrl('belowhash123', { type: 'series', season: 1, episode: 3 });

    expect(url).toBe('https://115.com/direct/below_e03.mkv');
    expect(addOfflineSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps in-flight polling alive for remaining subscribers when the first subscriber disconnects', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    vi.spyOn(client, 'addOfflineDownload').mockResolvedValue(true);
    vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://pikpak.me/direct/episode4.mkv');

    let hashFolderVisible = false;
    const listedPaths: Array<{ path: string; refresh: boolean }> = [];
    vi.spyOn(client, 'list').mockImplementation(async (path: string, refresh = false) => {
      listedPaths.push({ path, refresh });
      if (path === '/PikPak/StremList' && refresh) {
        hashFolderVisible = true;
        return {
          content: [{ name: '88513d3f9b08044cc1269cbce9a97f42fae4dd1d', size: 0, is_dir: true }]
        };
      }
      if (
        path === '/PikPak/StremList/88513d3f9b08044cc1269cbce9a97f42fae4dd1d' &&
        refresh &&
        hashFolderVisible &&
        listedPaths.filter((p) => p.path === path && p.refresh).length >= 2
      ) {
        return {
          content: [{ name: 'Show.S02E04.1080p.mkv', size: 2 * 1024 * 1024 * 1024, is_dir: false }]
        };
      }
      return { content: [] };
    });

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'pikpak',
      pollTimeout: 3,
      pollInterval: 80
    });

    let abortProbeClient: (() => void) | undefined;
    const probePromise = resolver.resolvePlayUrl(
      '88513d3f9b08044cc1269cbce9a97f42fae4dd1d',
      { type: 'series', season: 2, episode: 4 },
      (fn) => {
        abortProbeClient = fn;
      }
    );

    let abortMpvClient: (() => void) | undefined;
    const mpvPromise = resolver.resolvePlayUrl(
      '88513d3f9b08044cc1269cbce9a97f42fae4dd1d',
      { type: 'series', season: 2, episode: 4 },
      (fn) => {
        abortMpvClient = fn;
      }
    );

    // Disconnect probe client #1 after 90ms (during first poll)
    setTimeout(() => {
      abortProbeClient?.();
    }, 90);

    await expect(probePromise).rejects.toThrow('CLIENT_ABORTED');
    const mpvUrl = await mpvPromise;
    expect(mpvUrl).toBe('https://pikpak.me/direct/episode4.mkv');
    expect(abortMpvClient).toBeDefined();

    // Verify parent /PikPak/StremList was refreshed before target hash folder succeeded
    const firstParentRefreshIdx = listedPaths.findIndex(
      (p) => p.path === '/PikPak/StremList' && p.refresh === true
    );
    expect(firstParentRefreshIdx).toBeGreaterThanOrEqual(0);
  });

  it('shares static mountedDrivesCache and cachedHashesCache across OpenListClient instances and updates via markHashCached', async () => {
    const client1 = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    const client2 = new OpenListClient('http://127.0.0.1:5244', 'mock-token');

    const hashA = '1111111111111111111111111111111111111111';
    const hashB = '2222222222222222222222222222222222222222';

    const listSpy1 = vi.spyOn(client1, 'list').mockImplementation(async (path: string) => {
      if (path === '/') {
        return { content: [{ name: 'PikPak', size: 0, is_dir: true }] };
      }
      if (path === '/PikPak/StremList') {
        return { content: [{ name: hashA, size: 0, is_dir: true }] };
      }
      return { content: [] };
    });
    const listSpy2 = vi.spyOn(client2, 'list');

    const hashes1 = await client1.getAllCachedHashes();
    expect(hashes1.has(hashA)).toBe(true);
    expect(listSpy1).toHaveBeenCalled();

    // Second instance should hit static cache without calling list()
    const hashes2 = await client2.getAllCachedHashes();
    expect(hashes2.has(hashA)).toBe(true);
    expect(listSpy2).not.toHaveBeenCalled();

    // markHashCached on client2 should immediately reflect in static cache
    client2.markHashCached(hashB);
    const hashes3 = await client1.getAllCachedHashes();
    expect(hashes3.has(hashB)).toBe(true);
  });

  it('skips duplicate addOfflineDownload if called again for the same infoHash within recent window', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    vi.spyOn(client, 'list').mockResolvedValue({ content: [] });
    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload').mockResolvedValue(true);

    const fastTimeoutResolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'PikPak',
      pollTimeout: 0.2,
      pollInterval: 50
    });

    // First attempt times out
    await expect(fastTimeoutResolver.resolvePlayUrl('dupetest123', { type: 'movie' })).rejects.toThrow(
      'OFFLINE_DOWNLOAD_TIMEOUT'
    );
    expect(addOfflineSpy).toHaveBeenCalledTimes(1);

    // Second attempt (retry after timeout) should NOT dispatch addOfflineDownload again
    await expect(fastTimeoutResolver.resolvePlayUrl('dupetest123', { type: 'movie' })).rejects.toThrow(
      'OFFLINE_DOWNLOAD_TIMEOUT'
    );
    expect(addOfflineSpy).toHaveBeenCalledTimes(1);
  });

  it('selects full movie in subdirectory over ad video file in root folder', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);

    vi.spyOn(client, 'list').mockImplementation(async (path: string) => {
      if (path === '/PikPak/StremList/adtesthash') {
        return {
          content: [
            {
              name: '【更多无水印高清电影请访问 www.HDBTHD.com】【更多无水印高清电影请访问 www.HDBTHD.com】.MKV',
              size: 636976,
              is_dir: false
            },
            {
              name: '【高清影视之家发布 www.HDBTHD.com】速度与激情',
              size: 0,
              is_dir: true
            }
          ]
        };
      }
      if (path === '/PikPak/StremList/adtesthash/【高清影视之家发布 www.HDBTHD.com】速度与激情') {
        return {
          content: [
            {
              name: 'The.Fast.and.the.Furious.2001.2160p.UHD.BluRay.x265.10bit.mkv',
              size: 19 * 1024 * 1024 * 1024,
              is_dir: false
            }
          ]
        };
      }
      return { content: [] };
    });

    vi.spyOn(client, 'getRawUrl').mockImplementation(async (path: string) => {
      return `https://pikpak.me/download${path}`;
    });

    const resolver = new PlaybackResolver(client, { ...mockConfig, defaultDrive: 'PikPak' });
    const resolvedUrl = await resolver.resolvePlayUrl('adtesthash', { type: 'movie' });

    expect(resolvedUrl).toContain('The.Fast.and.the.Furious.2001.2160p.UHD.BluRay.x265.10bit.mkv');
    expect(resolvedUrl).not.toContain('更多无水印高清电影请访问');
  });

  it('waits past partial PikPak listings (S01..S08 + Featurettes) and skips Featurettes directory until S04E12 appears', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    vi.spyOn(client, 'addOfflineDownload').mockResolvedValue(true);
    vi.spyOn(client, 'getRawUrl').mockImplementation(async (p: string) => `https://pikpak.me/download${p}`);

    const hash = '0164aa7264de848818d66cbbd2d8bc4c6915a472';
    const seasonFolder = 'Community (2009) Season 4 S04 + Extras (1080p BluRay x265 HEVC 10bit AAC 5.1 RCVR)';
    const hashPath = `/PikPak/StremList/${hash}`;
    const seasonPath = `${hashPath}/${seasonFolder}`;

    const listedPaths: Array<{ path: string; refresh: boolean }> = [];
    let seasonPollCount = 0;

    vi.spyOn(client, 'list').mockImplementation(async (path: string, refresh = false) => {
      listedPaths.push({ path, refresh });
      if (!refresh) return { content: [] };

      if (path === '/PikPak/StremList') {
        return { content: [{ name: hash, size: 0, is_dir: true }] };
      }
      if (path === hashPath) {
        return { content: [{ name: seasonFolder, size: 0, is_dir: true }] };
      }
      if (path === seasonPath) {
        seasonPollCount++;
        const epCount = seasonPollCount === 1 ? 8 : 13;
        return {
          content: [
            { name: 'Featurettes', size: 0, is_dir: true },
            ...Array.from({ length: epCount }, (_, i) => {
              const ep = String(i + 1).padStart(2, '0');
              const epName =
                ep === '12'
                  ? 'Community (2009) - S04E12 - Heroic Origins (1080p BluRay x265 RCVR).mkv'
                  : `Community (2009) - S04E${ep} - Ep${ep} (1080p BluRay x265 RCVR).mkv`;
              return { name: epName, size: 660 * 1024 * 1024, is_dir: false };
            })
          ]
        };
      }
      return { content: [] };
    });

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'PikPak',
      pollTimeout: 3,
      pollInterval: 40
    });

    const url = await resolver.resolvePlayUrl(hash, {
      type: 'series',
      season: 4,
      episode: 12,
      fileIdx: 11,
      filename: 'Community (2009) - S04E12 - Heroic Origins (1080p BluRay x265 RCVR).mkv'
    });

    expect(url).toContain('Community (2009) - S04E12 - Heroic Origins (1080p BluRay x265 RCVR).mkv');
    expect(listedPaths.some((p) => p.path.includes('Featurettes'))).toBe(false);
    expect(seasonPollCount).toBeGreaterThanOrEqual(2);
  });

  it('auto-refreshes stale partial folder on subsequent playback after restart without calling addOfflineDownload', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload');
    vi.spyOn(client, 'getRawUrl').mockImplementation(async (p: string) => `https://pikpak.me/download${p}`);

    const hash = '0164aa7264de848818d66cbbd2d8bc4c6915a472';
    const seasonFolder = 'Community (2009) Season 4 S04 + Extras (1080p BluRay x265 HEVC 10bit AAC 5.1 RCVR)';
    const hashPath = `/PikPak/StremList/${hash}`;
    const seasonPath = `${hashPath}/${seasonFolder}`;

    vi.spyOn(client, 'list').mockImplementation(async (path: string, refresh = false) => {
      if (path === hashPath) {
        return { content: [{ name: seasonFolder, size: 0, is_dir: true }] };
      }
      if (path === seasonPath) {
        const epCount = refresh ? 13 : 8;
        return {
          content: [
            { name: 'Featurettes', size: 0, is_dir: true },
            ...Array.from({ length: epCount }, (_, i) => {
              const ep = String(i + 1).padStart(2, '0');
              const epName =
                ep === '12'
                  ? 'Community (2009) - S04E12 - Heroic Origins (1080p BluRay x265 RCVR).mkv'
                  : `Community (2009) - S04E${ep} - Ep${ep} (1080p BluRay x265 RCVR).mkv`;
              return { name: epName, size: 660 * 1024 * 1024, is_dir: false };
            })
          ]
        };
      }
      return { content: [] };
    });

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'PikPak'
    });

    const url = await resolver.resolvePlayUrl(hash, {
      type: 'series',
      season: 4,
      episode: 12,
      fileIdx: 11,
      filename: 'Community (2009) - S04E12 - Heroic Origins (1080p BluRay x265 RCVR).mkv'
    });

    expect(url).toContain('S04E12 - Heroic Origins');
    expect(addOfflineSpy).not.toHaveBeenCalled();
  });

  it('auto-refreshes when drivePath cache is empty but hash folder exists in /StremList parent cache', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload');
    vi.spyOn(client, 'getRawUrl').mockImplementation(async (p: string) => `https://pikpak.me/download${p}`);

    const hash = 'abc123abc123abc123abc123abc123abc123abc1';
    const hashPath = `/PikPak/StremList/${hash}`;

    vi.spyOn(client, 'list').mockImplementation(async (path: string, refresh = false) => {
      if (path === '/PikPak/StremList') {
        return { content: [{ name: hash, size: 0, is_dir: true }] };
      }
      if (path === hashPath && refresh) {
        return {
          content: [{ name: 'Show.S04E12.1080p.mkv', size: 800 * 1024 * 1024, is_dir: false }]
        };
      }
      return { content: [] };
    });

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'PikPak'
    });

    const url = await resolver.resolvePlayUrl(hash, {
      type: 'series',
      season: 4,
      episode: 12
    });

    expect(url).toContain('Show.S04E12.1080p.mkv');
    expect(addOfflineSpy).not.toHaveBeenCalled();
  });

  it('short-polls without duplicate offline download and throws EPISODE_NOT_FOUND when existing folder still lacks target episode', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload');

    const hash = 'missingephash123';
    vi.spyOn(client, 'list').mockImplementation(async (path: string) => {
      if (path === `/PikPak/StremList/${hash}`) {
        return {
          content: [
            { name: 'Show.S04E01.1080p.mkv', size: 700 * 1024 * 1024, is_dir: false },
            { name: 'Show.S04E02.1080p.mkv', size: 700 * 1024 * 1024, is_dir: false }
          ]
        };
      }
      return { content: [] };
    });

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'PikPak',
      pollTimeout: 0.25,
      pollInterval: 50
    });

    await expect(
      resolver.resolvePlayUrl(hash, {
        type: 'series',
        season: 4,
        episode: 12
      })
    ).rejects.toThrow('EPISODE_NOT_FOUND');
    expect(addOfflineSpy).not.toHaveBeenCalled();
  });

  it('recovers during short-poll when missing episode appears on second refresh without calling addOfflineDownload', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload');
    vi.spyOn(client, 'getRawUrl').mockImplementation(async (p: string) => `https://pikpak.me/download${p}`);

    const hash = 'shortpollrecoverhash123';
    let refreshCount = 0;

    vi.spyOn(client, 'list').mockImplementation(async (path: string, refresh = false) => {
      if (path === `/PikPak/StremList/${hash}`) {
        if (refresh) refreshCount++;
        const items = [{ name: 'Show.S04E01.1080p.mkv', size: 700 * 1024 * 1024, is_dir: false }];
        if (refreshCount >= 2) {
          items.push({ name: 'Show.S04E12.1080p.mkv', size: 700 * 1024 * 1024, is_dir: false });
        }
        return { content: items };
      }
      return { content: [] };
    });

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'PikPak',
      pollTimeout: 2,
      pollInterval: 40
    });

    const url = await resolver.resolvePlayUrl(hash, {
      type: 'series',
      season: 4,
      episode: 12
    });

    expect(url).toContain('Show.S04E12.1080p.mkv');
    expect(addOfflineSpy).not.toHaveBeenCalled();
    expect(refreshCount).toBeGreaterThanOrEqual(2);
  });

  it('caches proxyChecked in ensure115WebProxy even when 115 storage already has web_proxy enabled', async () => {
    (OpenListClient as any).proxyChecked = false;
    try {
      const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
      const getSpy = vi.spyOn((client as any).http, 'get').mockResolvedValue({
        data: {
          code: 200,
          data: {
            content: [
              { id: 1, driver: '115 Cloud', mount_path: '/115', web_proxy: true, webdav_policy: 'native_proxy' }
            ]
          }
        }
      });

      await client.ensure115WebProxy();
      await client.ensure115WebProxy();

      expect(getSpy).toHaveBeenCalledTimes(1);
    } finally {
      (OpenListClient as any).proxyChecked = false;
    }
  });

  it('does not latch proxyChecked when 115 storage update fails', async () => {
    (OpenListClient as any).proxyChecked = false;
    try {
      const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
      vi.spyOn((client as any).http, 'get').mockImplementation(async (url: string) => {
        if (url === '/api/admin/storage/list') {
          return {
            data: {
              code: 200,
              data: {
                content: [{ id: 1, driver: '115 Cloud', mount_path: '/115', web_proxy: false, webdav_policy: '302_redirect' }]
              }
            }
          };
        }
        return { data: { code: 200, data: { id: 1, web_proxy: false, webdav_policy: '302_redirect' } } };
      });
      vi.spyOn((client as any).http, 'post').mockResolvedValue({
        data: { code: 500, message: 'update failed' }
      });

      const ok = await client.ensure115WebProxy();
      expect(ok).toBe(false);
      expect((OpenListClient as any).proxyChecked).toBe(false);
    } finally {
      (OpenListClient as any).proxyChecked = false;
    }
  });

  it('invokes onDriveSettled immediately for fast drives without waiting for slow drives', async () => {
    vi.useFakeTimers();
    try {
      OpenListClient.clearRawUrlCache();
      const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
      const pikpakHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const drive115Hash = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

      vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['115', 'PikPak']);
      vi.spyOn(client, 'list').mockImplementation(async (dirPath: string) => {
        if (dirPath === '/PikPak/StremList') {
          return { content: [{ name: pikpakHash, size: 0, is_dir: true }] };
        }
        if (dirPath === '/115/StremList') {
          await new Promise((resolve) => setTimeout(resolve, 5000));
          return { content: [{ name: drive115Hash, size: 0, is_dir: true }] };
        }
        return { content: [] };
      });

      const settled: Array<{ drive: string; hashes: string[] }> = [];
      const scanPromise = client.getCachedHashDrives(false, (drive, hashes) => {
        settled.push({ drive, hashes: Array.from(hashes) });
      });

      await vi.advanceTimersByTimeAsync(10);
      expect(settled).toEqual([{ drive: 'PikPak', hashes: [pikpakHash] }]);

      await vi.advanceTimersByTimeAsync(5000);
      const map = await scanPromise;
      expect(map.get(pikpakHash)?.has('PikPak')).toBe(true);
      expect(map.get(drive115Hash)?.has('115')).toBe(true);
    } finally {
      OpenListClient.clearRawUrlCache();
      vi.useRealTimers();
    }
  });

  it('hasCachedContent probes only candidateDrives in parallel and caches positive hits', async () => {
    OpenListClient.clearRawUrlCache();
    try {
      const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
      const hash = 'cccccccccccccccccccccccccccccccccccccccc';
      const listSpy = vi.spyOn(client, 'list').mockImplementation(async (dirPath: string) => {
        if (dirPath === `/PikPak/StremList/${hash}`) {
          return { content: [{ name: 'episode.mkv', size: 1024, is_dir: false }] };
        }
        throw new Error('Should not query unrelated drive');
      });

      const first = await client.hasCachedContent(hash, ['PikPak']);
      const second = await client.hasCachedContent(hash, ['PikPak']);

      expect(first).toBe(true);
      expect(second).toBe(true);
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(listSpy).toHaveBeenCalledWith(`/PikPak/StremList/${hash}`, false);
      expect(client.peekCachedContent(hash)).toBe(true);
    } finally {
      OpenListClient.clearRawUrlCache();
    }
  });

  it('pre-creates target folder and refreshes parent before addOfflineDownload without immediate parent refresh on first poll', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    const hash = 'racefixhash11111111111111111111111111111';
    const parentDir = '/PikPak/StremList';
    const targetPath = `${parentDir}/${hash}`;
    const events: string[] = [];
    let targetCreated = false;
    let offlineSubmitted = false;

    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    vi.spyOn(client, 'getOfflineTaskState').mockResolvedValue('none');
    vi.spyOn(client, 'mkdir').mockImplementation(async (dirPath: string) => {
      events.push(`mkdir:${dirPath}`);
      if (dirPath === targetPath) {
        targetCreated = true;
      }
      return true;
    });
    vi.spyOn(client, 'list').mockImplementation(async (dirPath: string, refresh = false) => {
      events.push(`list:${dirPath}:refresh=${refresh}`);
      if (dirPath === parentDir && refresh && targetCreated) {
        return { content: [{ name: hash, size: 0, is_dir: true }] };
      }
      if (dirPath === targetPath && refresh && offlineSubmitted) {
        return {
          content: [{ name: 'Chilled.2026.1080p.mkv', size: 2 * 1024 * 1024 * 1024, is_dir: false }]
        };
      }
      return { content: [] };
    });
    vi.spyOn(client, 'addOfflineDownload').mockImplementation(async () => {
      events.push(`addOfflineDownload:${targetPath}`);
      offlineSubmitted = true;
      return true;
    });
    vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://pikpak.me/direct/chilled.mkv');

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'PikPak',
      pollTimeout: 2,
      pollInterval: 40
    });

    const url = await resolver.resolvePlayUrl(hash, { type: 'movie' });
    expect(url).toBe('https://pikpak.me/direct/chilled.mkv');

    const mkdirTargetIdx = events.indexOf(`mkdir:${targetPath}`);
    const parentRefreshIdx = events.indexOf(`list:${parentDir}:refresh=true`);
    const addOfflineIdx = events.indexOf(`addOfflineDownload:${targetPath}`);

    expect(mkdirTargetIdx).toBeGreaterThanOrEqual(0);
    expect(parentRefreshIdx).toBeGreaterThan(mkdirTargetIdx);
    expect(addOfflineIdx).toBeGreaterThan(parentRefreshIdx);

    const postSubmitEvents = events.slice(addOfflineIdx + 1);
    const firstTargetPollIdx = postSubmitEvents.indexOf(`list:${targetPath}:refresh=true`);
    const postSubmitParentRefreshIdx = postSubmitEvents.indexOf(`list:${parentDir}:refresh=true`);

    expect(firstTargetPollIdx).toBeGreaterThanOrEqual(0);
    expect(postSubmitParentRefreshIdx === -1 || postSubmitParentRefreshIdx > firstTargetPollIdx).toBe(true);
  });

  it('still refreshes parent before addOfflineDownload when mkdir(targetPath) returns false', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    const hash = 'mkdirfalsehash22222222222222222222222222';
    const parentDir = '/PikPak/StremList';
    const targetPath = `${parentDir}/${hash}`;
    const events: string[] = [];
    let offlineSubmitted = false;

    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    vi.spyOn(client, 'getOfflineTaskState').mockResolvedValue('none');
    vi.spyOn(client, 'mkdir').mockImplementation(async (dirPath: string) => {
      events.push(`mkdir:${dirPath}`);
      return dirPath === parentDir;
    });
    vi.spyOn(client, 'list').mockImplementation(async (dirPath: string, refresh = false) => {
      events.push(`list:${dirPath}:refresh=${refresh}`);
      if (dirPath === parentDir && refresh) {
        return { content: [{ name: hash, size: 0, is_dir: true }] };
      }
      if (dirPath === targetPath && refresh && offlineSubmitted) {
        return {
          content: [{ name: 'Healed.2026.1080p.mkv', size: 2 * 1024 * 1024 * 1024, is_dir: false }]
        };
      }
      return { content: [] };
    });
    vi.spyOn(client, 'addOfflineDownload').mockImplementation(async () => {
      events.push(`addOfflineDownload:${targetPath}`);
      offlineSubmitted = true;
      return true;
    });
    vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://pikpak.me/direct/healed.mkv');

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'PikPak',
      pollTimeout: 2,
      pollInterval: 40
    });

    const url = await resolver.resolvePlayUrl(hash, { type: 'movie' });
    expect(url).toBe('https://pikpak.me/direct/healed.mkv');

    const mkdirTargetIdx = events.indexOf(`mkdir:${targetPath}`);
    const parentRefreshIdx = events.indexOf(`list:${parentDir}:refresh=true`);
    const addOfflineIdx = events.indexOf(`addOfflineDownload:${targetPath}`);

    expect(mkdirTargetIdx).toBeGreaterThanOrEqual(0);
    expect(parentRefreshIdx).toBeGreaterThan(mkdirTargetIdx);
    expect(addOfflineIdx).toBeGreaterThan(parentRefreshIdx);
  });

  it('recovers from an empty orphan hash folder when no offline task is active', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    const hash = 'orphanhash333333333333333333333333333333';
    const parentDir = '/PikPak/StremList';
    const targetPath = `${parentDir}/${hash}`;
    const events: string[] = [];
    let offlineSubmitted = false;

    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    vi.spyOn(client, 'getOfflineTaskState').mockResolvedValue('failed');
    const mkdirSpy = vi.spyOn(client, 'mkdir').mockImplementation(async (dirPath: string) => {
      events.push(`mkdir:${dirPath}`);
      return true;
    });
    vi.spyOn(client, 'list').mockImplementation(async (dirPath: string, refresh = false) => {
      events.push(`list:${dirPath}:refresh=${refresh}`);
      if (dirPath === parentDir) {
        return { content: [{ name: hash, size: 0, is_dir: true }] };
      }
      if (dirPath === targetPath && refresh && offlineSubmitted) {
        return {
          content: [{ name: 'Recovered.2026.1080p.mkv', size: 2 * 1024 * 1024 * 1024, is_dir: false }]
        };
      }
      return { content: [] };
    });
    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload').mockImplementation(async () => {
      events.push(`addOfflineDownload:${targetPath}`);
      offlineSubmitted = true;
      return true;
    });
    vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://pikpak.me/direct/recovered.mkv');

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'PikPak',
      pollTimeout: 2,
      pollInterval: 40
    });

    const url = await resolver.resolvePlayUrl(hash, { type: 'movie' });
    expect(url).toBe('https://pikpak.me/direct/recovered.mkv');
    expect(addOfflineSpy).toHaveBeenCalledTimes(1);
    expect(mkdirSpy).not.toHaveBeenCalledWith(targetPath);

    const parentRefreshIdx = events.indexOf(`list:${parentDir}:refresh=true`);
    const addOfflineIdx = events.indexOf(`addOfflineDownload:${targetPath}`);
    expect(parentRefreshIdx).toBeGreaterThanOrEqual(0);
    expect(addOfflineIdx).toBeGreaterThan(parentRefreshIdx);
  });

  it('does not submit duplicate addOfflineDownload when an empty folder has a running OpenList task', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    const hash = 'runninghash44444444444444444444444444444';
    const parentDir = '/PikPak/StremList';
    const targetPath = `${parentDir}/${hash}`;
    let targetRefreshCount = 0;

    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    vi.spyOn(client, 'getOfflineTaskState').mockResolvedValue('running');
    vi.spyOn(client, 'mkdir').mockResolvedValue(true);
    vi.spyOn(client, 'list').mockImplementation(async (dirPath: string, refresh = false) => {
      if (dirPath === parentDir) {
        return { content: [{ name: hash, size: 0, is_dir: true }] };
      }
      if (dirPath === targetPath && refresh) {
        targetRefreshCount++;
        if (targetRefreshCount >= 3) {
          return {
            content: [{ name: 'StillRunning.2026.1080p.mkv', size: 2 * 1024 * 1024 * 1024, is_dir: false }]
          };
        }
      }
      return { content: [] };
    });
    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload').mockResolvedValue(true);
    vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://pikpak.me/direct/stillrunning.mkv');

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'PikPak',
      pollTimeout: 2,
      pollInterval: 40
    });

    const url = await resolver.resolvePlayUrl(hash, { type: 'movie' });
    expect(url).toBe('https://pikpak.me/direct/stillrunning.mkv');
    expect(addOfflineSpy).not.toHaveBeenCalled();
  });

  it('clears recentOfflineTasks dedup lock and re-submits when the recent OpenList task failed', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    const hash = 'failedretryhash5555555555555555555555555';
    const parentDir = '/PikPak/StremList';
    const targetPath = `${parentDir}/${hash}`;
    let submitCount = 0;

    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    vi.spyOn(client, 'getOfflineTaskState').mockResolvedValue('failed');
    vi.spyOn(client, 'mkdir').mockResolvedValue(true);
    vi.spyOn(client, 'list').mockImplementation(async (dirPath: string, refresh = false) => {
      if (dirPath === parentDir && submitCount >= 1) {
        return { content: [{ name: hash, size: 0, is_dir: true }] };
      }
      if (dirPath === targetPath && refresh && submitCount >= 2) {
        return {
          content: [{ name: 'Retried.2026.1080p.mkv', size: 2 * 1024 * 1024 * 1024, is_dir: false }]
        };
      }
      return { content: [] };
    });
    const addOfflineSpy = vi.spyOn(client, 'addOfflineDownload').mockImplementation(async () => {
      submitCount++;
      return true;
    });
    vi.spyOn(client, 'getRawUrl').mockResolvedValue('https://pikpak.me/direct/retried.mkv');

    const resolver = new PlaybackResolver(client, {
      ...mockConfig,
      defaultDrive: 'PikPak',
      pollTimeout: 0.2,
      pollInterval: 40
    });

    await expect(resolver.resolvePlayUrl(hash, { type: 'movie' })).rejects.toThrow(
      'OFFLINE_DOWNLOAD_TIMEOUT'
    );
    expect(addOfflineSpy).toHaveBeenCalledTimes(1);

    const url = await resolver.resolvePlayUrl(hash, { type: 'movie' });
    expect(url).toBe('https://pikpak.me/direct/retried.mkv');
    expect(addOfflineSpy).toHaveBeenCalledTimes(2);
  });

  it('OpenListClient.getOfflineTaskState classifies running, failed, stale failed, succeeded, and unknown states', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    const hash = '85a8aa79cd4c3a31a8206d09c1a5d723dc41bb16';
    const httpGetSpy = vi.spyOn((client as any).http, 'get');

    // running
    httpGetSpy.mockImplementation(async (endpoint: string) => {
      if (endpoint === '/api/task/offline_download/undone') {
        return {
          data: {
            code: 200,
            data: [{ name: `download magnet:?xt=urn:btih:${hash.toUpperCase()}`, state: 1, error: '' }]
          }
        };
      }
      return { data: { code: 200, data: [] } };
    });
    expect(await client.getOfflineTaskState(hash)).toBe('running');

    // failed (state 7)
    const now = Date.now();
    httpGetSpy.mockImplementation(async (endpoint: string) => {
      if (endpoint === '/api/task/offline_download/undone') {
        return { data: { code: 200, data: [] } };
      }
      return {
        data: {
          code: 200,
          data: [
            {
              name: `download magnet:?xt=urn:btih:${hash}`,
              state: 7,
              error: 'ErrorCode: 3 ,Error: file_duplicated_name',
              start_time: new Date(now).toISOString(),
              end_time: new Date(now + 300).toISOString()
            }
          ]
        }
      };
    });
    expect(await client.getOfflineTaskState(hash, now - 1000)).toBe('failed');

    // stale failed strictly older than sinceTimestamp - 5000
    expect(await client.getOfflineTaskState(hash, now + 10000)).toBe('none');

    // succeeded (state 2, empty error)
    httpGetSpy.mockImplementation(async (endpoint: string) => {
      if (endpoint === '/api/task/offline_download/undone') {
        return { data: { code: 200, data: [] } };
      }
      return {
        data: {
          code: 200,
          data: [
            {
              name: `download magnet:?xt=urn:btih:${hash}`,
              state: 2,
              error: '',
              end_time: new Date(now).toISOString()
            }
          ]
        }
      };
    });
    expect(await client.getOfflineTaskState(hash, now - 1000)).toBe('succeeded');

    // unknown on non-200 code
    httpGetSpy.mockResolvedValue({ data: { code: 401, message: 'unauthorized' } });
    expect(await client.getOfflineTaskState(hash)).toBe('unknown');

    // unknown on network error
    httpGetSpy.mockRejectedValue(new Error('network error'));
    expect(await client.getOfflineTaskState(hash)).toBe('unknown');
  });
});
