/* eslint-env es6 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { enc } from '../src/av2bv.js';
import { Video as SDKVideo } from '@renmu/bili-api';

test('the Bilibili button is independent of resolver matching', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const [button, card] = manifest.browser.anchors;
  assert.equal(card.mounts[0].showOn, 'hover');
  assert.equal(card.mounts[0].all, true);
  assert.equal(card.tooltip, '下载视频');
  assert.match(card.style, /--icon-color: #fff/);
  assert.match(button.style, /--icon-color: currentColor/);
  assert.equal(card.source.attribute, 'href');
  assert.equal(button.mounts[0].showOn, undefined);
  assert.equal(button.id, 'video');
  assert.equal(button.cookies, true);
  assert.match(button.style, /background-color: transparent/);
  assert.ok(button.urls.includes('*://*.bilibili.com/video/*'));
  assert.ok(manifest.scripts.every(script => !('anchors' in script)));
  assert.ok(manifest.scripts.find(script => script.event === 'onResolve').match.urls.includes('*://*.bilibili.com/video/*'));
});

const script = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
const bvid = 'BV1BJ4m1e7g8';
class MessageError extends Error {}
const qualityField = (data) => data.options.find((field) => field.name === 'quality');

function setup(options = {}) {
  const handlers = {},
    blobs = new Map(),
    revoked = [],
    merges = [],
    calls = [];
  let serial = 0;
  let clients = 0;
  const dash = options.dash || {
    video: [
      { id: 64, baseUrl: 'https://cdn/video64' },
      { id: 80, baseUrl: 'https://cdn/video80' },
    ],
    audio: [
      { id: 30216, baseUrl: 'https://cdn/audio16' },
      { id: 30280, baseUrl: 'https://cdn/audio80' },
    ],
  };
  class Video {
    constructor(config) {
      clients++;
      this.config = config;
      this.request = { defaults: { headers: { 'User-Agent': 'SDK-UA' } } };
    }
    async info(id) {
      calls.push({ kind: 'info', id });
      return {
        title: options.title ?? '测试',
        pic: options.pic,
        ugc_season: options.season,
        pages: Array.from({ length: options.parts || 1 }, (_, i) => ({ cid: i + 100, part: options.partTitles?.[i] })),
      };
    }
    async playurl(args) {
      calls.push({ kind: 'playurl', args, cookie: this.config.cookie });
      if (options.playError) throw new Error('API unavailable');
      return options.playurlResult ?? { dash: options.dashByCid?.[args.cid] || dash };
    }
  }
  class RealVideo extends SDKVideo {
    constructor(config, useCookie) {
      super(config, useCookie);
      this.wbiKeys = {
        img_key: '7cd084941338484aae1ad9425b84077c',
        sub_key: '4932caff0ff746eab6f01bf08b70ac45',
      };
      // Exercise the real SDK's signing and request interceptors without network access.
      this.request.defaults.adapter = async (request) => {
        const url = new URL(request.url);
        const isInfo = url.pathname.endsWith('/view');
        calls.push({
          kind: isInfo ? 'info' : 'playurl',
          url,
          cookie: request.headers.get('cookie'),
          userAgent: request.headers.get('User-Agent'),
        });
        return {
          config: request,
          status: 200,
          statusText: 'OK',
          headers: {},
          data: {
            code: 0,
            data: isInfo ? { title: '测试', pages: [{ cid: 100 }] } : options.playurlResult ?? { dash },
          },
        };
      };
    }
  }
  const gopeed = {
    info: { identity: 'monkeyWie@bilibili' },
    settings: { quality: 80, qualityFallback: 'best', cookie: ' session=secret ', ...options.settings },
    host: { env: { version: '2.0.0-beta.3', os: 'darwin', arch: 'arm64' } },
    events: Object.fromEntries(
      ['onResolve', 'onStart', 'onError'].map((key) => [
        key,
        (fn) => {
          handlers[key] = fn;
        },
      ])
    ),
    logger: { debug() {} },
    runtime: {
      ffmpeg: {
        merge(args) {
          merges.push(args);
          return { stream: merges.length };
        },
      },
      blob: {
        async createObjectURL(open, config) {
          const url = `http://127.0.0.1/__blob/${++serial}`;
          blobs.set(url, { open, config });
          return url;
        },
        async revokeObjectURL(url) {
          revoked.push(url);
          if (!blobs.delete(url)) throw new Error('expired registration');
        },
      },
    },
  };
  if (options.noRuntime) delete gopeed.runtime;
  if (options.legacyHost) delete gopeed.host;
  vm.runInNewContext(script, {
    manifest: JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url))),
    Video: options.realSDK ? RealVideo : Video,
    enc,
    gopeed,
    URL,
    TextEncoder, TextDecoder, ReadableStream,
    MessageError,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: options.fetch,
  });
  const resolve = async (suffix = '', anchorId, header, labels) => {
    const ctx = {
      req: {
        labels,
        browser: { anchor: anchorId ? { id: anchorId } : undefined },
        extra: { header },
        url: `https://www.bilibili.com/video/${bvid}${suffix}`,
      },
    };
    await handlers.onResolve(ctx);
    return ctx.res;
  };
  function task(file) {
    const req = file.req;
    req.putLabel = async (key, value) => {
      req.labels[key] = value;
    };
    req.setUrl = async (url) => {
      req.url = url;
    };
    return {
      meta: { req },
      continued: 0,
      async continue() {
        this.continued++;
      },
    };
  }
  return { handlers, blobs, revoked, merges, calls, gopeed, resolve, task, clients: () => clients };
}

test('a part button resolves only its CID and never falls back to all parts', async () => {
  const h = setup({ parts: 3 });
  const res = await h.resolve('?p=1', 'part', undefined, { cid: '101' });
  assert.equal(res.files.length, 1);
  assert.equal(res.files[0].req.labels.cid, 101);
  assert.match(res.files[0].name, /\(P2\)/);
  for (const cid of [undefined, '999', '101x']) {
    await assert.rejects(h.resolve('', 'part', undefined, { cid }), /找不到所选分 P/);
  }
  assert.equal((await h.resolve('?p=1', 'video', undefined, { cid: '101' })).files.length, 3);
});

test('browser preview reports distinct qualities per part and defers merging to the selected task', async () => {
  const h = setup({
    parts: 2,
    pic: 'http://example.org/cover.jpg',
    partTitles: [' 课程简介 ', '第一讲'],
    dashByCid: {
      101: {
        video: [
          { id: 32, baseUrl: 'https://cdn/480' },
          { id: 32, baseUrl: 'https://cdn/another-codec' },
        ],
        audio: [{ id: 30216, baseUrl: 'https://cdn/audio' }],
      },
    },
  });
  const res = await h.resolve('', 'video');
  assert.equal(h.clients(), 1);
  const values = (field) => Array.from(field.options, (option) => option.value);
  assert.deepEqual(values(qualityField(res)), [80, 64, 32]);
  const [first, second] = res.files;
  assert.deepEqual(values(qualityField(first)), [80, 64]);
  assert.deepEqual(values(qualityField(second)), [32]);
  assert.ok(res.files.every((file) => !Object.hasOwn(file, 'title')));
  assert.equal(first.name, `${bvid}.测试(P1).1080p.mp4`);
  assert.equal(second.name, `${bvid}.测试(P2).480p.mp4`);
  assert.equal(first.thumbnail, 'https://example.org/cover.jpg');
  assert.equal(preview(first, { quality: 64 }).name, `${bvid}.测试(P1).720p.mp4`);
  assert.equal(first.req.extension.options.quality, 80);
  assert.equal(second.req.extension.options.quality, 32);
  assert.equal(first.req.url, first.req.rawUrl);
  assert.equal(h.blobs.size, 0);
  first.req.extension.options.quality = 64;
  await h.handlers.onStart({ task: h.task(first) });
  assert.equal(first.req.labels.resolution, '720p');
  assert.equal(h.blobs.size, 1);
  assert.equal(h.revoked.length, 0);
  await h.blobs.get(first.req.url).open();
  assert.equal(h.merges[0].video.url, 'https://cdn/video64');
  assert.equal(h.gopeed.settings.quality, 80);
});

test('HDR is offered only for usable tracks, selects the exact profile and cannot fall back silently', async () => {
  const dash = {
    video: [
      { id: 125, width: 3840, height: 2160, baseUrl: 'https://cdn/hdr' },
      { id: 64, baseUrl: 'https://cdn/720' },
    ],
    audio: [{ id: 30280, baseUrl: 'https://cdn/audio' }],
  };
  const h = setup({ parts: 2, dashByCid: { 100: dash } });
  const res = await h.resolve('', 'video');
  const [first, second] = res.files;
  assert.deepEqual(
    Array.from(res.options, (f) => f.name),
    ['audioOnly', 'dynamicRange', 'quality','danmaku']
  );
  assert.deepEqual(
    Array.from(second.options, (f) => f.name),
    ['audioOnly', 'quality']
  );
  assert.equal(h.calls.find((c) => c.kind === 'playurl').args.fnval & 64, 64);
  assert.equal(first.req.extension.options.dynamicRange, 'standard');
  assert.equal(first.req.extension.options.quality, 64);
  assert.deepEqual(
    Array.from(qualityField(first).options, (o) => o.value),
    [64]
  );
  assert.deepEqual(
    { ...first.options[1].options[1] },
    { value: 'hdr', label: 'HDR 4K' }
  );
  assert.match(preview(first, { dynamicRange: 'hdr' }).name, /4k.HDR.mp4$/);
  first.req.extension.options = { audioOnly: false, dynamicRange: 'hdr' };
  const task = h.task(first);
  await h.handlers.onStart({ task });
  assert.equal(h.calls.at(-1).args.qn, 125);
  await h.blobs.get(first.req.url).open();
  assert.equal(h.merges[0].video.url, 'https://cdn/hdr');
  dash.video.shift();
  await assert.rejects(h.handlers.onStart({ task }), /已不可用/);
});

test('an advertised HDR profile with no playable URL stays out of the row and batch options', async () => {
  const h = setup({
    parts: 2,
    settings: { hdr: true },
    playurlResult: {
      accept_quality: [125, 80],
      support_formats: [{ quality: 125, new_description: 'HDR' }],
      dash: {
        video: [
          { id: 125, baseUrl: '' },
          { id: 80, baseUrl: 'https://cdn/video' },
        ],
        audio: [{ id: 30280, baseUrl: 'https://cdn/audio' }],
      },
    },
  });
  const res = await h.resolve('', 'video');
  for (const row of [res, ...res.files]) {
    assert.deepEqual(
      Array.from(row.options, (field) => field.name),
      row===res?['audioOnly','quality','danmaku']:['audioOnly', 'quality']
    );
    assert.deepEqual(
      Array.from(qualityField(row).options, (option) => option.value),
      [80]
    );
  }
});

test('only audio streams M4A without video or credentials, including on CDN retry', async () => {
  const calls = [];
  const dash = {
    video: [{ id: 80, baseUrl: 'https://cdn/video' }],
    audio: [{ id: 30280, baseUrl: 'https://cdn/audio', backupUrl: ['https://backup/audio'] }],
  };
  const h = setup({
    dash,
    title: '很长'.repeat(60),
    fetch: async (url, options) => {
      calls.push({ url, headers: options.headers });
      return { ok: true, body: 'audio bytes' };
    },
  });
  const {
    files: [file],
  } = await h.resolve('', 'video', { 'User-Agent': 'Browser', Cookie: 'browser-only' });
  assert.equal(file.options[0].type, 'boolean');
  assert.equal(file.options[0].value, false);
  assert.equal(file.req.extension.options.audioOnly, false);
  const audio = preview(file, { audioOnly: true });
  assert.deepEqual(Array.from(audio.options, (field) => field.name), ['audioOnly']);
  assert.match(audio.name, /\.m4a$/);
  assert.ok(Buffer.byteLength(audio.name) <= 100);
  file.req.extension.options = { audioOnly: true };
  const task = h.task(file);
  dash.video = [];
  await h.handlers.onStart({ task });
  const blob = h.blobs.get(file.req.url);
  assert.equal(blob.config.contentType, 'audio/mp4');
  assert.equal(await blob.open(), 'audio bytes');
  assert.equal(calls[0].headers.Cookie, undefined);
  assert.equal(calls[0].headers['User-Agent'], 'Browser');
  await h.handlers.onError({ task });
  await h.blobs.get(file.req.url).open();
  assert.deepEqual(
    calls.map((c) => c.url),
    ['https://cdn/audio', 'https://backup/audio']
  );
  assert.equal(h.merges.length, 0);
  dash.audio = [];
  await assert.rejects(h.handlers.onStart({ task }), /音频轨道已不可用/);
});

test('browser selections cannot silently switch to an unavailable quality', async () => {
  const h = setup();
  const res = await h.resolve('', 'video');
  assert.equal(res.options[0].name,'danmaku');
  const [file] = res.files;
  for (const quality of [32, '64']) {
    file.req.extension.options.quality = quality;
    await assert.rejects(h.handlers.onStart({ task: h.task(file) }), /所选画质无效/);
  }
  assert.equal(h.blobs.size, 0);
});

test('one lazy merged MP4 per part; unknown size and no output ranges', async () => {
  const h = setup({ parts: 3 });
  const res = await h.resolve('?p=2-3');
  assert.equal(res.range, false);
  assert.equal(res.name, '测试');
  assert.deepEqual(
    Array.from(res.files, (f) => f.name),
    [`${bvid}.测试(P2).1080p.mp4`, `${bvid}.测试(P3).1080p.mp4`]
  );
  assert.equal(h.calls.filter((c) => c.kind === 'playurl').length, 2);
  assert.equal(h.merges.length, 0);
  for (const file of res.files) {
    assert.equal(file.size, undefined);
    assert.equal(file.req.labels.type, 'merged');
    assert.match(file.req.rawUrl, /bilibili.com\/video/);
    const blob = h.blobs.get(file.req.url);
    assert.equal(blob.config.size, undefined);
    assert.equal(blob.config.range, false);
    assert.equal(blob.config.contentType, 'video/mp4');
    await blob.open();
  }
  assert.deepEqual(
    h.calls.filter((c) => c.kind === 'playurl').map((c) => c.args.cid),
    [101, 102, 101, 102]
  );
});

test('DASH streams make one full request per track, lazily and without browser credentials', async () => {
  const requests = [];
  const h = setup({
    fetch: async (url, init) => {
      const body = new ReadableStream();
      requests.push({ url, ...init, body });
      return { status: 200, body };
    },
  });
  h.gopeed.runtime.ffmpeg.supportsInputFactory = true;
  const res = await h.resolve('', 'video', { Cookie: 'browser-only', 'User-Agent': 'Browser' });
  await h.handlers.onStart({ task: h.task(res.files[0]) });
  const open = h.blobs.get(res.files[0].req.url).open;
  await open();
  assert.equal(requests.length, 0);
  const { signal } = new AbortController();
  const first = await h.merges[0].inputs({ signal });
  assert.equal(first.video, requests[0].body);
  assert.equal(first.audio, requests[1].body);
  assert.deepEqual(requests.map(r => r.url), ['https://cdn/video80', 'https://cdn/audio80']);
  for (const req of requests) {
    assert.equal(req.signal, signal);
    assert.equal(req.headers.Referer, `https://www.bilibili.com/video/${bvid}`);
    assert.equal(req.headers['User-Agent'], 'Browser');
    assert.equal(req.headers.Cookie, undefined);
    assert.equal(req.headers.Range, undefined);
  }
  await open();
  const second = await h.merges[1].inputs({ signal });
  assert.notEqual(second.video, first.video);
  assert.notEqual(second.audio, first.audio);
});

test('DASH rejects an unexpected partial response or failed input before merging', async () => {
  for (const status of [206, 403]) {
    let cancelled = false;
    const h = setup({
      fetch: async url => url.endsWith('video80')
        ? { status, body: { cancel: () => { cancelled = true; } } }
        : { status: 200, body: new ReadableStream() },
    });
    h.gopeed.runtime.ffmpeg.supportsInputFactory = true;
    const res = await h.resolve();
    await h.blobs.get(res.files[0].req.url).open();
    await assert.rejects(h.merges[0].inputs({ signal: new AbortController().signal }), new RegExp('HTTP ' + status));
    assert.ok(cancelled);
  }
});

test('each Blob open refreshes URLs and creates a fresh merge with authenticated HTTP inputs', async () => {
  const h = setup({ settings: { hdr: true, dbs: true } });
  const res = await h.resolve();
  assert.equal(Object.hasOwn(res, 'name'), false);
  const blob = h.blobs.get(res.files[0].req.url);
  assert.notEqual(await blob.open(), await blob.open());
  assert.equal(h.merges.length, 2);
  for (const merge of h.merges) {
    assert.equal(merge.video.url, 'https://cdn/video80');
    assert.equal(merge.audio.url, 'https://cdn/audio80');
    assert.equal(merge.video.headers.Cookie, 'session=secret');
    assert.equal(merge.audio.headers.Referer, `https://www.bilibili.com/video/${bvid}`);
    assert.equal(merge.format, undefined); // Runtime defaults to streaming MP4 and copy.
  }
  const calls = h.calls.filter((c) => c.kind === 'playurl');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].args.fnval, 16 | 2048 | 128 | 1024 | 64 | 256 | 512);
  assert.equal(calls[0].args.qn, 127);
  assert.equal(calls[0].cookie, 'session=secret');
});

test('quality fallbacks and snake_case media URLs', async () => {
  for (const fallback of ['best', 'lowest']) {
    const h = setup({ settings: { quality: 120, qualityFallback: fallback, cookie: '' } });
    const res = await h.resolve();
    assert.equal(res.files[0].name, `${bvid}.测试.${fallback === 'best' ? '1080p' : '720p'}.mp4`);
    await h.blobs.get(res.files[0].req.url).open();
    assert.equal(h.merges[0].video.url, fallback === 'best' ? 'https://cdn/video80' : 'https://cdn/video64');
    assert.equal(h.merges[0].audio.url, fallback === 'best' ? 'https://cdn/audio80' : 'https://cdn/audio16');
    assert.equal(h.merges[0].video.headers.Cookie, undefined);
  }
  const h = setup({
    dash: { video: [{ id: 80, base_url: 'https://cdn/v' }], audio: [{ id: 1, base_url: 'https://cdn/a' }] },
  });
  const res = await h.resolve();
  await h.blobs.get(res.files[0].req.url).open();
  assert.equal(h.merges[0].video.url, 'https://cdn/v');
});

test('resolution filenames use the selected dimensions for every part, including portrait video', async () => {
  const audio = [{ id: 30280, baseUrl: 'https://cdn/audio' }];
  const h = setup({
    parts: 5,
    settings: { quality: 120 },
    dashByCid: {
      100: { video: [{ id: 120, width: 3840, height: 2160, baseUrl: 'https://cdn/4k' }], audio },
      101: { video: [{ id: 80, width: 1080, height: 1920, baseUrl: 'https://cdn/portrait' }], audio },
      102: { video: [{ id: 120, width: 2560, height: 1440, baseUrl: 'https://cdn/2k' }], audio },
      103: { video: [{ id: 127, width: 7680, height: 4320, baseUrl: 'https://cdn/8k' }], audio },
      104: { video: [{ id: 127, baseUrl: 'https://cdn/8k-no-dimensions' }], audio },
    },
  });
  const res = await h.resolve();
  assert.deepEqual(
    Array.from(res.files, (file) => file.name),
    ['测试(P1).4k.mp4', '测试(P2).1080p.mp4', '测试(P3).2k.mp4', '测试(P4).8k.mp4', '测试(P5).8k.mp4'].map(
      (name) => `${bvid}.${name}`
    )
  );
  assert.deepEqual(
    Array.from(res.files, (file) => file.req.labels.selectedQuality),
    [120, 80, 120, 127, 127]
  );
});

test('long UTF-8 titles fit Gopeed limits while preserving the video ID, part and resolution', async () => {
  const h = setup({ title: '中文标题😀'.repeat(40), parts: 2 });
  const res = await h.resolve();
  for (const [index, file] of res.files.entries()) {
    assert.ok(Buffer.byteLength(file.name, 'utf8') <= 100);
    assert.equal(Buffer.from(file.name, 'utf8').toString('utf8'), file.name);
    assert.ok(file.name.startsWith(`${bvid}.中文标题😀`));
    assert.ok(file.name.endsWith(`(P${index + 1}).1080p.mp4`));
  }
});

test('title budget adjusts to the resolution suffix and filename characters are sanitized', async () => {
  const audio = [{ id: 30280, baseUrl: 'https://cdn/audio' }];
  const title = 'a'.repeat(150);
  const h = setup({
    title,
    parts: 2,
    dashByCid: {
      100: { video: [{ id: 80, width: 1920, height: 1080, baseUrl: 'https://cdn/1080' }], audio },
      101: { video: [{ id: 120, width: 3840, height: 2160, baseUrl: 'https://cdn/4k' }], audio },
    },
  });
  const res = await h.resolve();
  assert.ok(res.files[0].name.endsWith('(P1).1080p.mp4'));
  assert.ok(res.files[1].name.endsWith('(P2).4k.mp4'));
  assert.equal(res.files[1].name.match(/a/g).length - res.files[0].name.match(/a/g).length, 3);
  for (const file of res.files) assert.equal(Buffer.byteLength(file.name), 100);
  const sanitized = await setup({ title: '标题/测试:文件*名?' }).resolve();
  assert.equal(sanitized.files[0].name, `${bvid}.标题_测试_文件_名_.1080p.mp4`);
});

test('refresh preserves the named quality and rejects a silent downgrade after Cookie/permissions change', async () => {
  const dash = {
    video: [
      { id: 64, baseUrl: 'https://cdn/video720' },
      { id: 80, baseUrl: 'https://cdn/video1080' },
    ],
    audio: [{ id: 30280, baseUrl: 'https://cdn/audio' }],
  };
  const h = setup({ dash });
  const file = (await h.resolve()).files[0];
  assert.equal(file.name, `${bvid}.测试.1080p.mp4`);
  h.gopeed.settings.quality = 64;
  const task = h.task(file);
  await h.handlers.onStart({ task });
  await h.blobs.get(task.meta.req.url).open();
  assert.equal(h.merges[0].video.url, 'https://cdn/video1080');
  dash.video = dash.video.filter((track) => track.id !== 80);
  await assert.rejects(h.handlers.onStart({ task }), /画质已不可用/);
  assert.equal(h.merges.length, 1);
});

test('real 2.15.2 SDK sends the trimmed Cookie and signs the full-quality DASH request', async () => {
  for (const cookie of [' SESSDATA=test-session; bili_jct=test-csrf ', '']) {
    const h = setup({ realSDK: true, settings: { cookie } });
    const file = (await h.resolve()).files[0];
    await h.blobs.get(file.req.url).open();
    assert.equal(file.name, `${bvid}.测试.1080p.mp4`);
    const requests = h.calls.filter((call) => call.kind === 'playurl');
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.cookie, cookie.trim() || undefined);
      assert.match(request.userAgent, /Mozilla\/5\.0.*Chrome\//);
      assert.equal(request.url.searchParams.get('qn'), '127');
      assert.equal(request.url.searchParams.get('cid'), '100');
      assert.equal(request.url.searchParams.get('fourk'), '1');
      assert.match(request.url.searchParams.get('w_rid'), /^[0-9a-f]{32}$/);
    }
  }
});

test('missing tracks and API errors propagate; older runtimes fail clearly', async () => {
  for (const options of [{ dash: { video: [] } }, { playError: true }]) {
    const h = setup(options);
    await assert.rejects(h.resolve(), (error) =>
      options.playError
        ? !(error instanceof MessageError) && /API unavailable/.test(error.message)
        : error instanceof MessageError && /DASH/.test(error.message)
    );
    assert.equal(h.merges.length, 0);
  }
  await assert.rejects(
    setup({ noRuntime: true }).resolve(),
    (error) => error instanceof MessageError && /FFmpeg WASM/.test(error.message)
  );
});

test('risk-control responses from the real SDK ask for verification instead of reporting missing DASH', async () => {
  const h = setup({ realSDK: true, playurlResult: { v_voucher: 'verification-token' } });
  await assert.rejects(h.resolve(), (error) => error instanceof MessageError && /风控验证/.test(error.message));
  assert.equal(h.calls.filter((call) => call.kind === 'playurl').length, 1);
  assert.equal(h.blobs.size, 0);
  assert.equal(h.merges.length, 0);
});

test('legacy Gopeed without gopeed.host is asked to upgrade on resolve', async () => {
  await assert.rejects(
    setup({ legacyHost: true }).resolve(),
    (error) => error instanceof MessageError && /Gopeed v2\.0\.0-beta/.test(error.message)
  );
});

test('start rebuilds/revokes Blob; stale registrations after restart are tolerated', async () => {
  const h = setup();
  const res = await h.resolve();
  const task = h.task(res.files[0]);
  const first = task.meta.req.url;
  await h.handlers.onStart({ task });
  assert.notEqual(task.meta.req.url, first);
  assert.equal(h.blobs.has(first), false);
  h.blobs.clear(); // Simulate losing all native registrations after an app restart.
  await h.handlers.onStart({ task });
  assert.equal(h.blobs.has(task.meta.req.url), true);
  await h.blobs.get(task.meta.req.url).open();
  assert.equal(h.merges.length, 1);
});

test('CDN pair history survives restart and skips failed pairs without blacklisting healthy inputs', async () => {
  const dash = {
    video: [{ id: 80, baseUrl: 'https://v1.example/video?sign=old', backupUrl: ['https://v2.example/video'] }],
    audio: [{ id: 30280, baseUrl: 'https://a1.example/audio', backupUrl: ['https://a2.example/audio'] }],
  };
  let h = setup({ dash });
  let task = h.task((await h.resolve()).files[0]);
  await h.handlers.onStart({ task });
  await h.blobs.get(task.meta.req.url).open();
  const observed = [[h.merges[0].video.url, h.merges[0].audio.url]];
  for (let i = 0; i < 3; i++) {
    // Deserialize into a fresh engine to exercise persisted labels, not closures.
    const file = { req: JSON.parse(JSON.stringify(task.meta.req)) };
    h = setup({ dash });
    task = h.task(file);
    task.continue = async () => {
      task.continued++;
      await h.handlers.onStart({ task });
    };
    await h.handlers.onError({ task });
    assert.equal(task.continued, 1);
    await h.blobs.get(task.meta.req.url).open();
    observed.push([h.merges[0].video.url, h.merges[0].audio.url]);
    assert.equal(h.blobs.size, 1);
    assert.equal(task.meta.req.labels.mergeCdnState.includes('sign='), false);
  }
  assert.deepEqual(observed, [
    ['https://v1.example/video?sign=old', 'https://a1.example/audio'],
    ['https://v1.example/video?sign=old', 'https://a2.example/audio'],
    ['https://v2.example/video', 'https://a1.example/audio'],
    ['https://v2.example/video', 'https://a2.example/audio'],
  ]);
  await assert.rejects(
    h.handlers.onError({ task }),
    (error) => error instanceof MessageError && /所有可用/.test(error.message)
  );
  assert.equal(task.continued, 1);
});

test('CDN retries are bounded even if the API keeps returning new origins', async () => {
  const dash = {
    video: [{ id: 80, baseUrl: 'https://v0.example/video' }],
    audio: [{ id: 1, baseUrl: 'https://audio.example/audio' }],
  };
  const h = setup({ dash });
  const task = h.task((await h.resolve()).files[0]);
  await h.handlers.onStart({ task });
  for (let i = 1; i <= 8; i++) {
    dash.video[0].baseUrl = `https://v${i}.example/video`;
    await h.handlers.onError({ task });
  }
  assert.equal(task.continued, 7);
  assert.equal(JSON.parse(task.meta.req.labels.mergeCdnState).retries, 8);
});

test('expired signatures are refreshed while a successful CDN choice is retained', async () => {
  const dash = {
    video: [{ id: 80, baseUrl: 'https://video.example/video?sign=old' }],
    audio: [{ id: 1, baseUrl: 'https://audio.example/audio' }],
  };
  const h = setup({ dash });
  const task = h.task((await h.resolve()).files[0]);
  await h.handlers.onStart({ task });
  dash.video[0].baseUrl = 'https://video.example/video?sign=new';
  await h.handlers.onStart({ task });
  await h.blobs.get(task.meta.req.url).open();
  assert.equal(h.merges[0].video.url, dash.video[0].baseUrl);
  assert.equal(JSON.parse(task.meta.req.labels.mergeCdnState).current.video, 'https://video.example');
});

test('legacy separate-track tasks still obtain a direct URL', async () => {
  const h = setup();
  const task = h.task({ req: { url: 'old', labels: { bvid, cid: 100, type: 'video' } } });
  await h.handlers.onStart({ task });
  assert.equal(task.meta.req.url, 'https://cdn/video80');
  assert.equal(h.blobs.size, 0);
});

test('partial resolve failure revokes previously created Blob registrations', async () => {
  const h = setup({ parts: 2 });
  const create = h.gopeed.runtime.blob.createObjectURL;
  let count = 0;
  h.gopeed.runtime.blob.createObjectURL = async (...args) => {
    if (++count === 2) throw new Error('registration failed');
    return create(...args);
  };
  await assert.rejects(h.resolve(), /registration failed/);
  assert.equal(h.blobs.size, 0);
});

test('FFmpeg setup errors reach the Blob consumer', async () => {
  const h = setup();
  h.gopeed.runtime.ffmpeg.merge = () => {
    throw new Error('unsupported media');
  };
  const res = await h.resolve();
  await assert.rejects(h.blobs.get(res.files[0].req.url).open, /unsupported media/);
});

test('prefer supplied UPOS backups over failing MCDN/edge primary URLs', async () => {
  const videoURL = 'https://upos-sz-mirrorhw.bilivideo.com/video?sign=keep-me';
  const audioURL = 'https://upos-sz-mirrorcos.bilivideo.com/audio?sign=keep-me-too';
  const h = setup({
    dash: {
      video: [
        {
          id: 80,
          baseUrl: 'https://xy1.mcdn.bilivideo.cn:8082/video',
          backupUrl: ['https://example.edge.mountaintoys.cn:4483/video', videoURL],
        },
      ],
      audio: [{ id: 30280, base_url: 'https://xy2.mcdn.bilivideo.cn:8082/audio', backup_url: [audioURL] }],
    },
  });
  const res = await h.resolve();
  await h.blobs.get(res.files[0].req.url).open();
  assert.equal(h.merges[0].video.url, videoURL);
  assert.equal(h.merges[0].audio.url, audioURL);
});

test('tracks can use a backup when no primary URL is available', async () => {
  const h = setup({
    dash: {
      video: [{ id: 80, backupUrl: ['https://cdn/video'] }],
      audio: [{ id: 30280, backup_url: ['https://cdn/audio'] }],
    },
  });
  const res = await h.resolve();
  await h.blobs.get(res.files[0].req.url).open();
  assert.equal(h.merges[0].video.url, 'https://cdn/video');
  assert.equal(h.merges[0].audio.url, 'https://cdn/audio');
});

test('missing media URLs use MessageError; one attempt keeps its selected signed URLs', async () => {
  const missing = setup({ dash: { video: [{ id: 80 }], audio: [{ id: 1, baseUrl: 'https://audio.example/audio' }] } });
  await assert.rejects(
    missing.resolve(),
    (error) => error instanceof MessageError && /没有可用的 HTTP/.test(error.message)
  );
  const dash = {
    video: [{ id: 80, baseUrl: 'https://video.example/video' }],
    audio: [{ id: 1, baseUrl: 'https://audio.example/audio' }],
  };
  const h = setup({ dash });
  const task = h.task((await h.resolve()).files[0]);
  await h.handlers.onStart({ task });
  const original = task.meta.req.url;
  const before = h.calls.filter((call) => call.kind === 'playurl').length;
  dash.video[0].baseUrl = 'https://changed.example/video';
  await h.blobs.get(original).open();
  await h.blobs.get(original).open();
  assert.equal(h.merges[0].video.url, 'https://video.example/video');
  assert.equal(h.merges[1].video.url, 'https://video.example/video');
  assert.equal(h.calls.filter((call) => call.kind === 'playurl').length, before);
  await h.handlers.onStart({ task });
  await h.blobs.get(task.meta.req.url).open();
  assert.equal(h.merges[2].video.url, 'https://changed.example/video');
  assert.equal(JSON.parse(task.meta.req.labels.mergeCdnState).current.video, 'https://changed.example');
});

test('short link resolves a video without fetching its HTML and preserves the selected part', async () => {
  let cancelled = false;
  const h = setup({
    parts: 3,
    fetch: async (url, options) => {
      assert.equal(url, 'https://b23.tv/5s1tsW1');
      assert.equal(options.redirect, 'manual');
      return {
        status: 302,
        headers: new Headers({ location: `https://www.bilibili.com/video/${bvid}?p=2` }),
        body: {
          async cancel() {
            cancelled = true;
          },
        },
      };
    },
  });
  const ctx = { req: { url: 'https://b23.tv/5s1tsW1' } };
  await h.handlers.onResolve(ctx);
  assert.equal(cancelled, true);
  assert.equal(ctx.res.files.length, 1);
  assert.equal(ctx.res.files[0].name, `${bvid}.测试(P2).1080p.mp4`);
  assert.equal(ctx.res.files[0].req.rawUrl, ctx.req.url);
  assert.equal(ctx.res.files[0].req.labels.bvid, bvid);
});

test('short links support relative redirects and AV video targets', async () => {
  const urls = [];
  const h = setup({
    fetch: async (url) => {
      urls.push(url);
      return {
        status: 302,
        headers: new Headers({ location: urls.length === 1 ? '/next' : 'https://www.bilibili.com/video/av170001' }),
      };
    },
  });
  const ctx = { req: { url: 'https://b23.tv/first' } };
  await h.handlers.onResolve(ctx);
  assert.deepEqual(urls, ['https://b23.tv/first', 'https://b23.tv/next']);
  assert.equal(ctx.res.files[0].req.labels.bvid, enc(170001n));
  assert.equal(ctx.res.files[0].name, 'av170001.测试.1080p.mp4');
});

test('invalid short links report MessageError instead of falling back to downloading HTML', async () => {
  for (const location of [null, 'https://www.bilibili.com/read/cv123', 'https://example.com/video/' + bvid, '/loop']) {
    let requests = 0;
    const h = setup({
      fetch: async () => {
        requests++;
        return { status: location ? 302 : 200, headers: new Headers(location ? { location } : {}) };
      },
    });
    await assert.rejects(h.handlers.onResolve({ req: { url: 'https://b23.tv/test' } }), MessageError);
    assert.ok(requests <= 5);
    assert.equal(h.calls.length, 0);
  }
});

test('the native file tree receives the same choices and the selected quality reaches onStart', async () => {
  const h = setup({ parts: 2 });
  const res = await h.resolve();
  const file = res.files[0];
  assert.deepEqual(
    Array.from(qualityField(res).options, (o) => o.value),
    [80, 64]
  );
  assert.match(preview(file, { quality: 64 }).name, /720p.mp4$/);
  file.req.extension.options.quality = 64;
  await h.handlers.onStart({ task: h.task(file) });
  await h.blobs.get(file.req.url).open();
  assert.equal(h.merges[0].video.url, 'https://cdn/video64');
});

test('browser Cookie and UA override settings when resolving and refreshing, without exposing cookies to a CDN', async () => {
  const h = setup({ realSDK: true });
  const file = (await h.resolve('', 'video', { Cookie: 'demo=dummy', 'User-Agent': 'Example UA', Ignored: 'ignored' }))
    .files[0];
  assert.ok(!JSON.stringify(file.req.labels).includes('dummy'));
  assert.equal(file.req.extra.header.Ignored, undefined);
  await h.handlers.onStart({ task: h.task(file) });
  await h.blobs.get(file.req.url).open();
  const requests = h.calls.filter((c) => c.kind === 'playurl');
  assert.equal(requests.length, 2);
  for (const req of requests) {
    assert.equal(req.userAgent, 'Example UA');
    assert.equal(req.cookie, 'demo=dummy');
  }
  assert.equal(h.merges[0].video.headers.Cookie, undefined);
  assert.equal(h.merges[0].audio.headers['User-Agent'], 'Example UA');
});

function preview(file, changes) {
  const values = { ...file.req.extension.options, ...changes };
  return file.onOptionsChange({ file: {...file, options: file.options.map(f => ({ ...f, value: values[f.name] }))}, options:values });
}

test('danmaku is opt-in, reversible and uses direct HTTP URLs', async () => {
  const h = setup({parts:2});
  const res = await h.resolve('', 'video');
  assert.equal(res.options.find(f=>f.name==='danmaku').value,false);
  const next = res.onOptionsChange({res,options:{danmaku:true}});
  assert.equal(next.files.length,4);
  assert.match(next.files[1].name,/\(P1\)\.xml$/);
  assert.match(next.files[3].name,/\(P2\)\.xml$/);
  assert.equal(res.onOptionsChange({res:next,options:{danmaku:false}}).files.length,2);
  assert.equal(h.blobs.size,0);
  for (const [index,cid] of [[1,100],[3,101]]) {
    const req=next.files[index].req;
    assert.deepEqual(Object.keys(req),['url']);
    assert.equal(req.url,'https://api.bilibili.com/x/v1/dm/list.so?oid='+cid);
  }
  assert.equal(h.merges.length,0);
});

test('DASH byte estimates follow quality, HDR and audio without fetching again',async()=>{
  const h=setup({playurlResult:{timelength:10000,dash:{
    video:[{id:80,bandwidth:800000,baseUrl:'https://cdn/80'},{id:64,size:500000,baseUrl:'https://cdn/64'},{id:125,bandwidth:1600000,baseUrl:'https://cdn/125'}],
    audio:[{id:30280,bandwidth:80000,baseUrl:'https://cdn/audio'}]
  }}});
  const res=await h.resolve('', 'video');
  const [file]=res.files;
  assert.equal(file.size,1100000);
  assert.equal(file.sizeEstimated,true);
  assert.equal(preview(file,{quality:64}).size,600000);
  assert.equal(preview(file,{dynamicRange:'hdr'}).size,2100000);
  assert.equal(preview(file,{audioOnly:true}).size,100000);
  assert.equal(h.calls.filter(c=>c.kind==='playurl').length,1);
});

test('browser part links offer the full picker, native URLs keep the part', async () => {
  const h = setup({ parts: 3 });
  assert.equal((await h.resolve('?p=2', 'video')).files.length, 3);
  assert.equal((await h.resolve('?p=2')).files.length, 1);
});
test('web collections use the individual episode identifiers', async () => {
  const episodes = [{ cid: 100, bvid, title: '一' }, { cid: 200, bvid: 'BV1ArU5zHEqA', title: '二' }];
  const h = setup({ season: { title: '合集', sections: [{ episodes }] } });
  const result = await h.resolve('', 'card');
  assert.equal(result.name, '合集');
  assert.deepEqual(Array.from(result.files, file => file.req.labels.bvid), episodes.map(e => e.bvid));
  assert.match(result.files[1].name, /BV1ArU5zHEqA.二/);
});

test('collection picker defers DASH requests until selected episodes start', async () => {
  const episodes = Array.from({ length: 504 }, (_, i) => ({ cid: i + 100, bvid: 'BV' + String(i).padStart(10, '0'), title: '视频' + i }));
  const h = setup({ season: { title: '合集', sections: [{ episodes }] } });
  const res = await h.resolve('', 'collection');
  assert.equal(res.files.length, 504);
  assert.equal(h.calls.length, 1);
  const file = res.files[502];
  assert.equal(file.req.url, 'https://www.bilibili.com/video/BV0000000502/');
  assert.equal(file.req.labels.cid, 602);
  assert.match(file.onOptionsChange({ options: { audioOnly: true } }).name, /\.m4a$/);
  const updated = res.onOptionsChange({ res, options: { danmaku: true } });
  assert.equal(updated.files.length, 1008);
  assert.match(updated.files[1005].req.url, /oid=602$/);
  assert.equal(h.calls.length, 1);
  file.req.extension.options.preferredQuality = 64;
  await h.handlers.onStart({ task: h.task(file) });
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].args.bvid, episodes[502].bvid);
  assert.equal(h.calls[1].args.cid, 602);
  await h.blobs.get(file.req.url).open();
  assert.equal(h.merges[0].video.url, 'https://cdn/video64');
});

test('collection row resolves only a verified member and fails closed on stale data', async () => {
  const episodes = [{ cid: 100, bvid }, { cid: 201, bvid: 'BV1ArU5zHEqA' }];
  const h = setup({ season: { sections: [{ episodes }] } });
  const res = await h.resolve('', 'episode', undefined, { bvid: episodes[1].bvid });
  assert.equal(res.files.length, 1);
  assert.equal(res.files[0].req.labels.cid, 201);
  assert.equal(res.files[0].req.url, 'https://www.bilibili.com/video/BV1ArU5zHEqA/');
  assert.equal(h.calls.filter(c => c.kind === 'playurl').length, 1);
  await assert.rejects(h.resolve('', 'episode', undefined, { bvid: 'unknown' }), /找不到所选合集视频/);
  await assert.rejects(setup().resolve('', 'collection'), /未获取到合集/);
});

test('a season share includes every part of both videos without resolving their streams', async () => {
  const second = 'BV1ArU5zHEqA';
  const makeEpisode = (id, first, count) => ({
    bvid: id,
    cid: first,
    title: '视频' + id,
    pages: Array.from({ length: count }, (_, i) => ({ page: i + 1, cid: first + i, part: '章节' + (i + 1) })),
  });
  const episodes = [makeEpisode(bvid, 100, 200), makeEpisode(second, 500, 14)];
  const h = setup({
    parts: 200,
    season: { title: '合集', sections: [{ episodes }] },
    fetch: async () => ({
      status: 302,
      headers: new Headers({ location: `https://m.bilibili.com/video/${bvid}?share_from=season` }),
    }),
  });
  const ctx = { req: { url: 'https://b23.tv/example' } };
  await h.handlers.onResolve(ctx);
  const res = ctx.res;
  assert.equal(res.name, '合集');
  assert.equal(res.files.length, 214);
  assert.equal(new Set(res.files.map((f) => f.key)).size, 214);
  assert.equal(h.calls.length, 1);
  assert.equal(h.blobs.size, 0);
  assert.equal(res.files[199].req.labels.cid, 299);
  const last = res.files[213];
  assert.equal(last.req.labels.bvid, second);
  assert.equal(last.req.labels.cid, 513);
  assert.equal(last.req.rawUrl, `https://www.bilibili.com/video/${second}/?p=14`);
  assert.match(last.name, /章节14\(P14\)\.mp4$/);
  const withComments = res.onOptionsChange({ res, options: { danmaku: true } });
  assert.equal(withComments.files.length, 428);
  assert.match(withComments.files[427].name, /章节14\(P14\)\.xml$/);
  assert.match(withComments.files[427].req.url, /oid=513$/);
  assert.equal(h.calls.length, 1);
  await h.handlers.onStart({ task: h.task(last) });
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].args.bvid, second);
  assert.equal(h.calls[1].args.cid, 513);
  const picker = await h.resolve('', 'collection');
  assert.equal(picker.files.length, 214);
  const firstVideo = await h.resolve('', 'episode', undefined, { bvid });
  assert.equal(firstVideo.files.length, 200);
  assert.ok(firstVideo.files.every((file) => file.req.labels.bvid === bvid));
  assert.equal(h.calls.at(-1).kind, 'info');
  const part = await h.resolve('?share_from=season&p=2');
  assert.equal(part.files.length, 1);
  assert.equal(part.files[0].req.labels.cid, 101);
  assert.ok(qualityField(part.files[0]));
});

test('large part selections defer track lookup while a small range keeps exact quality options', async () => {
  const h = setup({ parts: 200 });
  const result = await h.resolve();
  assert.equal(result.files.length, 200);
  assert.equal(h.calls.length, 1);
  assert.equal(h.blobs.size, 0);
  const last = result.files[199];
  assert.equal(last.req.labels.bvid, bvid);
  assert.equal(last.req.labels.cid, 299);
  assert.equal(last.req.rawUrl, `https://www.bilibili.com/video/${bvid}/?p=200`);
  assert.match(preview(last, { audioOnly: true }).name, /\(P200\)\.m4a$/);
  const small = await h.resolve('?p=198-199');
  assert.equal(small.files.length, 2);
  assert.ok(qualityField(small.files[0]));
  assert.deepEqual(
    h.calls.filter((c) => c.kind === 'playurl').map((c) => c.args.cid),
    [297, 298]
  );
});

test('the preview limit counts only requested parts, including a range past the last part', async () => {
  const h = setup({ parts: 200 });
  const long = await h.resolve('?p=180-9999999999');
  assert.equal(long.files.length, 21);
  assert.equal(h.calls.length, 1);
  assert.equal(long.files[0].req.labels.cid, 279);
  const short = await h.resolve('?p=181-');
  assert.equal(short.files.length, 20);
  assert.ok(qualityField(short.files[0]));
  assert.equal(h.calls.filter((c) => c.kind === 'playurl').length, 20);
});
