import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { AppConfig } from '../src/config.js';
import { OpenListClient } from '../src/services/openlist/client.js';
import { PlaybackResolver, clearPlayUrlCache } from '../src/services/openlist/resolver.js';
import {
  ArchiveRestoringError,
  clearArchiveActivatorState,
  prewarmNextEpisodes,
  probePikPakStream
} from '../src/services/openlist/pikpak-archive.js';

function startServer(
  handler: http.RequestListener
): Promise<{ url: string; host: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const host = `127.0.0.1:${port}`;
      resolve({
        url: `http://${host}`,
        host,
        close: () => new Promise<void>((res) => server.close(() => res()))
      });
    });
  });
}

const baseConfig: AppConfig = {
  port: 7000,
  openlistUrl: 'http://127.0.0.1:5244',
  openlistToken: 'mock-token',
  defaultDrive: 'pikpak',
  pikpakActivateMount: '',
  pikpakPrewarmNext: 1,
  torrentioUrl: '',
  cometUrl: '',
  pollTimeout: 2,
  pollInterval: 50,
  subtitleEnabled: false,
  subtitleLang: 'bilingual',
  subtitleSource: 'all',
  subtitleMaxResults: 8,
  subtitleShowOriginal: false,
  subtitleKeepOriginalFormat: false
};

describe('PikPak Archive Auto-Activation & Pre-Warming', () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  beforeEach(() => {
    clearPlayUrlCache();
    clearArchiveActivatorState();
    OpenListClient.clearRawUrlCache();
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await s.close();
    }
  });

  it('probePikPakStream classifies warm, cold-archive, xos-freeze-5, ongoing-restore, and unknown states', async () => {
    const warm = await startServer((_req, res) => {
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': 'bytes 0-1023/500000',
        'X-Oss-Storage-Class': 'Archive',
        'X-Xos-Err-Desc': '0'
      });
      res.end(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    });
    servers.push(warm);

    const coldZeroArchive = await startServer((_req, res) => {
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '0',
        'X-Oss-Storage-Class': 'Archive'
      });
      res.end();
    });
    servers.push(coldZeroArchive);

    const coldErrDesc5 = await startServer((_req, res) => {
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '0',
        'X-Oss-Storage-Class': 'Archive',
        'X-Xos-Err-Desc': '5'
      });
      res.end();
    });
    servers.push(coldErrDesc5);

    const coldOngoing = await startServer((_req, res) => {
      res.writeHead(200, {
        'X-Oss-Storage-Class': 'Archive',
        'X-Oss-Restore': 'ongoing-request="true"'
      });
      res.end('x');
    });
    servers.push(coldOngoing);

    const nonArchiveEmpty = await startServer((_req, res) => {
      res.writeHead(206, { 'Content-Length': '0' });
      res.end();
    });
    servers.push(nonArchiveEmpty);

    expect((await probePikPakStream(`${warm.url}/file`)).state).toBe('warm');
    expect((await probePikPakStream(`${coldZeroArchive.url}/file`)).state).toBe('cold');
    const freezeRes = await probePikPakStream(`${coldErrDesc5.url}/file`);
    expect(freezeRes.state).toBe('cold');
    expect(freezeRes.errDesc).toBe('5');
    expect((await probePikPakStream(`${coldOngoing.url}/file`)).state).toBe('cold');
    expect((await probePikPakStream(`${nonArchiveEmpty.url}/file`)).state).toBe('unknown');
    expect((await probePikPakStream('http://127.0.0.1:1/unreachable', 300)).state).toBe('unknown');
  });

  it('excludes auxiliary disable_media_link=true PikPak mount from getMountedDrives and never updates PikPak storage', async () => {
    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    const postSpy = vi.spyOn((client as any).http, 'post').mockResolvedValue({
      data: { code: 200, message: 'success' }
    });
    vi.spyOn((client as any).http, 'get').mockResolvedValue({
      data: {
        code: 200,
        data: {
          content: [
            {
              id: 1,
              driver: 'PikPak',
              mount_path: '/PikPak',
              disabled: false,
              addition: JSON.stringify({ disable_media_link: false })
            },
            {
              id: 2,
              driver: 'PikPak',
              mount_path: '/PikPak-Activate',
              disabled: false,
              addition: JSON.stringify({ disable_media_link: true })
            }
          ]
        }
      }
    });

    const activateMount = await client.getPikPakActivateMount(undefined, true);
    expect(activateMount).toBe('PikPak-Activate');

    const drives = await client.getMountedDrives(true);
    expect(drives).toEqual(['PikPak']);

    // ensure115WebProxy must never mutate PikPak storages
    await client.ensure115WebProxy();
    expect(postSpy).not.toHaveBeenCalled();

    // Single-mount PikPak with disable_media_link=true must NOT be excluded
    OpenListClient.clearRawUrlCache();
    vi.spyOn((client as any).http, 'get').mockResolvedValue({
      data: {
        code: 200,
        data: {
          content: [
            {
              id: 1,
              driver: 'PikPak',
              mount_path: '/PikPak',
              disabled: false,
              addition: JSON.stringify({ disable_media_link: true })
            }
          ]
        }
      }
    });

    expect(await client.getPikPakActivateMount(undefined, true)).toBeNull();
    expect(await client.getMountedDrives(true)).toEqual(['PikPak']);
  });

  it('triggers activation once within cooldown, skips caching cold URLs, and succeeds once thawed', async () => {
    let thawed = false;
    let activateHits = 0;

    const cdn = await startServer((req, res) => {
      if (req.url?.startsWith('/fetch/')) {
        activateHits += 1;
        res.writeHead(206, {
          'X-Oss-Storage-Class': 'Archive',
          'X-Xos-Err-Desc': '5',
          'Content-Length': '0'
        });
        res.end();
        return;
      }

      if (thawed) {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'X-Oss-Storage-Class': 'Archive',
          'X-Xos-Err-Desc': '0'
        });
        res.end(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
      } else {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'X-Oss-Storage-Class': 'Archive',
          'Content-Length': '0'
        });
        res.end();
      }
    });
    servers.push(cdn);

    // Override hostname check via real loopback URL containing mypikpak host simulation
    const primaryUrl = `${cdn.url}/cache/ep3?fileid=FILE_S03E03`;
    const fetchUrl = `${cdn.url}/fetch/ep3?fileid=FILE_S03E03`;

    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
    vi.spyOn(client, 'getPikPakActivateMount').mockResolvedValue('PikPak-Activate');
    vi.spyOn(client, 'list').mockResolvedValue({
      content: [{ name: 'Show.S03E03.1080p.mkv', size: 500_000_000, is_dir: false }]
    });
    vi.spyOn(client, 'getRawUrl').mockResolvedValue(primaryUrl);
    const getActivateSpy = vi
      .spyOn(client, 'getRawUrlFromActivateMount')
      .mockResolvedValue(fetchUrl);

    // Verify activate path triggers cooldown and returns warm URL after thaw
    const module = await import('../src/services/openlist/pikpak-archive.js');
    vi.spyOn(module, 'isPikPakCdnUrl').mockReturnValue(true);

    const resolver = new PlaybackResolver(client, { ...baseConfig, pikpakPrewarmNext: 0 });

    // 1st attempt: cold -> triggers activation once
    await expect(
      resolver.resolvePlayUrl('coldhash123', { type: 'series', season: 3, episode: 3 })
    ).rejects.toBeInstanceOf(ArchiveRestoringError);
    expect(activateHits).toBe(1);
    expect(getActivateSpy).toHaveBeenCalledTimes(1);

    // 2nd attempt within 90s cooldown -> does NOT re-trigger activation
    await expect(
      resolver.resolvePlayUrl(
        'coldhash123',
        { type: 'series', season: 3, episode: 3 },
        undefined,
        { bypassCache: true }
      )
    ).rejects.toThrow('ARCHIVE_RESTORING');
    expect(activateHits).toBe(1);

    // Once thawed -> returns playable URL immediately
    thawed = true;
    const resolved = await resolver.resolvePlayUrl(
      'coldhash123',
      { type: 'series', season: 3, episode: 3 },
      undefined,
      { bypassCache: true }
    );
    expect(resolved).toBe(primaryUrl);
  });

  it('GET /play/:hash returns 503 with archive headers when triggered or unconfigured', async () => {
    const app = createApp();

    vi.spyOn(PlaybackResolver.prototype, 'resolvePlayUrl').mockRejectedValueOnce(
      new ArchiveRestoringError({
        host: 'dl-a10b-0861.mypikpak.net',
        fileName: 'Show.S03E03.mkv',
        activationTriggered: true,
        hasActivateMount: true,
        retryAfterSec: 15
      })
    );

    const triggeredRes = await request(app)
      .get('/play/archivehash1?type=series&id=tt0369179:3:3')
      .set('X-Harbor-Archive-Probe', '1');

    expect(triggeredRes.status).toBe(503);
    expect(triggeredRes.headers['x-oss-storage-class']).toBe('Archive');
    expect(triggeredRes.headers['x-oss-restore']).toBe('ongoing-request="true"');
    expect(triggeredRes.headers['x-xos-err-desc']).toBe('5');
    expect(triggeredRes.headers['x-archive-host']).toBe('dl-a10b-0861.mypikpak.net');
    expect(triggeredRes.headers['x-archive-activation']).toBe('triggered');
    expect(triggeredRes.headers['retry-after']).toBe('15');
    expect(triggeredRes.headers['cache-control']).toBe('no-store');

    vi.spyOn(PlaybackResolver.prototype, 'resolvePlayUrl').mockRejectedValueOnce(
      new ArchiveRestoringError({
        host: 'dl-a10b-0861.mypikpak.net',
        fileName: 'Show.S03E03.mkv',
        activationTriggered: false,
        hasActivateMount: false,
        retryAfterSec: 15
      })
    );

    const unconfiguredRes = await request(app).get('/play/archivehash2?type=series&id=tt0369179:3:3');
    expect(unconfiguredRes.status).toBe(503);
    expect(unconfiguredRes.headers['x-archive-activation']).toBe('unconfigured');
    expect(unconfiguredRes.headers['retry-after']).toBeUndefined();
    expect(unconfiguredRes.text).toContain('PikPak-Activate');
  });

  it('prewarmNextEpisodes skips warm episodes and activates cold next episode once', async () => {
    let activatedE4 = 0;
    const cdn = await startServer((req, res) => {
      if (req.url?.startsWith('/fetch/e4')) {
        activatedE4 += 1;
        res.writeHead(206, { 'X-Oss-Storage-Class': 'Archive', 'X-Xos-Err-Desc': '5' });
        res.end();
        return;
      }
      if (req.url?.startsWith('/cache/e3')) {
        res.writeHead(206, { 'X-Oss-Storage-Class': 'Archive' });
        res.end(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
        return;
      }
      res.writeHead(206, { 'X-Oss-Storage-Class': 'Archive', 'Content-Length': '0' });
      res.end();
    });
    servers.push(cdn);

    const module = await import('../src/services/openlist/pikpak-archive.js');
    vi.spyOn(module, 'isPikPakCdnUrl').mockReturnValue(true);

    const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
    vi.spyOn(client, 'getPikPakActivateMount').mockResolvedValue('PikPak-Activate');
    vi.spyOn(client, 'getRawUrl').mockImplementation(async (p: string) => {
      if (p.includes('S03E03')) return `${cdn.url}/cache/e3?fileid=E3`;
      if (p.includes('S03E04')) return `${cdn.url}/cache/e4?fileid=E4`;
      return null;
    });
    vi.spyOn(client, 'getRawUrlFromActivateMount').mockResolvedValue(`${cdn.url}/fetch/e4?fileid=E4`);

    const candidates = [
      {
        fullPath: '/PikPak/StremList/hash/Show.S03E02.mkv',
        file: { name: 'Show.S03E02.mkv', size: 500_000_000, is_dir: false }
      },
      {
        fullPath: '/PikPak/StremList/hash/Show.S03E03.mkv',
        file: { name: 'Show.S03E03.mkv', size: 500_000_000, is_dir: false }
      },
      {
        fullPath: '/PikPak/StremList/hash/Show.S03E04.mkv',
        file: { name: 'Show.S03E04.mkv', size: 500_000_000, is_dir: false }
      }
    ];

    await prewarmNextEpisodes({
      client,
      candidates,
      currentTarget: { type: 'series', season: 3, episode: 2, filename: 'Show.S03E02.mkv' },
      prewarmCount: 2,
      isCdnUrl: () => true
    });
    expect(activatedE4).toBe(1);

    // Repeating prewarm within TTL must be deduplicated
    await prewarmNextEpisodes({
      client,
      candidates,
      currentTarget: { type: 'series', season: 3, episode: 2, filename: 'Show.S03E02.mkv' },
      prewarmCount: 2,
      isCdnUrl: () => true
    });
    expect(activatedE4).toBe(1);
  });

  describe('bypassCache CDN host rotation', () => {
    it('rotates away from previous cached host when refresh lands on same host', async () => {
      const serverA = await startServer((_req, res) => {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'X-Oss-Storage-Class': 'Archive',
          'X-Xos-Err-Desc': '0'
        });
        res.end(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
      });
      servers.push(serverA);

      const serverB = await startServer((_req, res) => {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'X-Oss-Storage-Class': 'Archive',
          'X-Xos-Err-Desc': '0'
        });
        res.end(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
      });
      servers.push(serverB);

      const urlA = `${serverA.url}/download/?fileid=f1`;
      const urlB = `${serverB.url}/download/?fileid=f1`;

      const module = await import('../src/services/openlist/pikpak-archive.js');
      vi.spyOn(module, 'isPikPakCdnUrl').mockReturnValue(true);

      const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
      vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
      vi.spyOn(client, 'list').mockResolvedValue({
        content: [{ name: 'Movie.1985.1080p.mkv', size: 7_000_000_000, is_dir: false }]
      });
      const evictSpy = vi.spyOn(client, 'evictRawUrl');
      const getRawUrlSpy = vi
        .spyOn(client, 'getRawUrl')
        .mockResolvedValueOnce(urlA) // initial resolve -> cached
        .mockResolvedValueOnce(urlA) // bypassCache 1st try -> same host as cached urlA
        .mockResolvedValueOnce(urlB); // retry -> rotated host urlB

      const resolver = new PlaybackResolver(client, { ...baseConfig, pikpakPrewarmNext: 0 });
      const first = await resolver.resolvePlayUrl('rotatehash1', { type: 'movie' });
      expect(first).toBe(urlA);
      expect(getRawUrlSpy).toHaveBeenCalledTimes(1);

      const refreshed = await resolver.resolvePlayUrl(
        'rotatehash1',
        { type: 'movie' },
        undefined,
        { bypassCache: true }
      );
      expect(refreshed).toBe(urlB);
      expect(evictSpy).toHaveBeenCalled();
      expect(getRawUrlSpy).toHaveBeenCalledTimes(3);

      // Subsequent normal request must hit the new 10-minute cached urlB
      const cachedAfter = await resolver.resolvePlayUrl('rotatehash1', { type: 'movie' });
      expect(cachedAfter).toBe(urlB);
      expect(getRawUrlSpy).toHaveBeenCalledTimes(3);
    });

    it('caps same-host retry to exactly one extra attempt', async () => {
      const serverA = await startServer((_req, res) => {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'X-Oss-Storage-Class': 'Archive',
          'X-Xos-Err-Desc': '0'
        });
        res.end(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
      });
      servers.push(serverA);

      const urlA = `${serverA.url}/download/?fileid=f2`;
      const module = await import('../src/services/openlist/pikpak-archive.js');
      vi.spyOn(module, 'isPikPakCdnUrl').mockReturnValue(true);

      const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
      vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
      vi.spyOn(client, 'list').mockResolvedValue({
        content: [{ name: 'Movie.1985.1080p.mkv', size: 7_000_000_000, is_dir: false }]
      });
      const getRawUrlSpy = vi.spyOn(client, 'getRawUrl').mockResolvedValue(urlA);

      const resolver = new PlaybackResolver(client, { ...baseConfig, pikpakPrewarmNext: 0 });
      await resolver.resolvePlayUrl('rotatehash2', { type: 'movie' });
      expect(getRawUrlSpy).toHaveBeenCalledTimes(1);

      const refreshed = await resolver.resolvePlayUrl(
        'rotatehash2',
        { type: 'movie' },
        undefined,
        { bypassCache: true }
      );
      expect(refreshed).toBe(urlA);
      // 1 initial + 1 bypass attempt + 1 same-host retry = 3 total
      expect(getRawUrlSpy).toHaveBeenCalledTimes(3);
    });

    it('skips extra retry when refresh immediately returns a different host', async () => {
      const serverA = await startServer((_req, res) => {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'X-Oss-Storage-Class': 'Archive',
          'X-Xos-Err-Desc': '0'
        });
        res.end(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
      });
      servers.push(serverA);

      const serverB = await startServer((_req, res) => {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'X-Oss-Storage-Class': 'Archive',
          'X-Xos-Err-Desc': '0'
        });
        res.end(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
      });
      servers.push(serverB);

      const urlA = `${serverA.url}/download/?fileid=f3`;
      const urlB = `${serverB.url}/download/?fileid=f3`;

      const module = await import('../src/services/openlist/pikpak-archive.js');
      vi.spyOn(module, 'isPikPakCdnUrl').mockReturnValue(true);

      const client = new OpenListClient('http://127.0.0.1:5244', 'mock-token');
      vi.spyOn(client, 'getMountedDrives').mockResolvedValue(['PikPak']);
      vi.spyOn(client, 'list').mockResolvedValue({
        content: [{ name: 'Movie.1985.1080p.mkv', size: 7_000_000_000, is_dir: false }]
      });
      const getRawUrlSpy = vi
        .spyOn(client, 'getRawUrl')
        .mockResolvedValueOnce(urlA)
        .mockResolvedValueOnce(urlB);

      const resolver = new PlaybackResolver(client, { ...baseConfig, pikpakPrewarmNext: 0 });
      await resolver.resolvePlayUrl('rotatehash3', { type: 'movie' });
      const refreshed = await resolver.resolvePlayUrl(
        'rotatehash3',
        { type: 'movie' },
        undefined,
        { bypassCache: true }
      );
      expect(refreshed).toBe(urlB);
      expect(getRawUrlSpy).toHaveBeenCalledTimes(2);
    });
  });
});
