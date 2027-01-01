/* eslint-env es2020 */
import { Video } from '@renmu/bili-api';
import manifest from '../manifest.json';
import { enc } from './av2bv.js';

const HDR = 125;
// Each exact quality/size preview costs a separate playurl request.
const MAX_DETAILED_PARTS = 20;

function videoHeaders(req) {
  if (!req.extra?.header || !/(^|\.)bilibili\.com$/.test(new URL(req.rawUrl || req.url).hostname)) return;
  const header = {};
  for (const [name, value] of Object.entries(req.extra.header)) {
    if (name.toLowerCase() === 'cookie') header.Cookie = value;
    if (name.toLowerCase() === 'user-agent') header['User-Agent'] = value;
  }
  return Object.keys(header).length ? header : undefined;
}

function createVideo(header) {
  const api = new Video({ cookie: header?.Cookie || gopeed.settings.cookie?.trim() || undefined }, true);
  if (header?.['User-Agent']) api.request.defaults.headers['User-Agent'] = header['User-Agent'];
  return api;
}

function getBvid(url) {
  const match = url.match(/\/(BV\w{10})/);
  return match ? match[1] : null;
}

function getAid(url) {
  const match = url.match(/\/av(\d+)/);
  return match ? match[1] : null;
}

// Resolve only the short-link redirects; the video page HTML is not needed.
async function resolveVideoURL(rawURL) {
  let url = new URL(rawURL);
  if (url.hostname !== 'b23.tv') return url;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    for (let redirects = 0; redirects < 5; redirects++) {
      const response = await fetch(url.toString(), { redirect: 'manual', signal: controller.signal });
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
        throw new MessageError('B站短链未返回有效跳转，请检查链接是否有效。');
      }
      url = new URL(location, url);
      if (!['http:', 'https:'].includes(url.protocol)) break;
      if (url.hostname === 'b23.tv') continue;
      if (
        (url.hostname === 'bilibili.com' || url.hostname.endsWith('.bilibili.com')) &&
        url.pathname.startsWith('/video/') &&
        (getBvid(url.pathname) || getAid(url.pathname))
      )
        return url;
      throw new MessageError('该B站短链不是普通视频链接，目前仅支持视频和分P视频。');
    }
    throw new MessageError('B站短链跳转次数过多或跳转地址无效，请使用完整视频链接。');
  } catch (error) {
    if (error instanceof MessageError) throw error;
    throw new MessageError('B站短链解析失败，请检查网络或使用完整视频链接重试。');
  } finally {
    clearTimeout(timer);
  }
}

// A season entry can include every part of a video in the view response.
function seasonPages(season) {
  const pages = new Map();
  for (const section of season?.sections || []) {
    for (const episode of section.episodes || []) {
      const bvid = episode.bvid || episode.arc?.bvid || (episode.aid && enc(BigInt(episode.aid)));
      if (!bvid) continue;
      const parts = episode.pages?.length ? episode.pages : [episode.page || episode];
      for (const [index, part] of parts.entries()) {
        const cid = part.cid || (index === 0 && episode.cid);
        if (!cid || pages.has(String(cid))) continue;
        const partNumber = Number.isInteger(part.page) && part.page > 0 ? part.page : index + 1;
        pages.set(String(cid), {
          bvid,
          cid,
          title: (parts.length > 1 && part.part?.trim()) || episode.title || episode.arc?.title,
          partNumber: parts.length > 1 ? partNumber : undefined,
          pic: part.first_frame || episode.arc?.pic,
        });
      }
    }
  }
  return pages;
}

// https://www.npmjs.com/package/bilibili-api-ts
// https://nemo2011.github.io/bilibili-api/
gopeed.events.onResolve(async (ctx) => {
  requireHostVersion();
  const url = await resolveVideoURL(ctx.req.url);
  const videoId = {};
  const bvid = getBvid(url.pathname);
  if (bvid) {
    videoId.bvid = bvid;
  }
  const aid = getAid(url.pathname);
  if (aid) {
    videoId.bvid = enc(BigInt(aid));
  }
  if (!videoId.bvid) {
    return;
  }
  const filenameId = aid ? `av${aid}` : videoId.bvid;

  requireMergeRuntime();
  const header = videoHeaders(ctx.req);
  const video = createVideo(header);
  const info = await video.info(videoId);

  const browserPreview = !!ctx.req.browser?.anchor;
  // The toolbar lists all parts, while a row targets its own CID. Native URLs
  // retain their explicit ?p= range. UGC collections can span multiple BVIDs.
  const requestedParts = browserPreview ? null : url.searchParams.get('p');
  const sharedSeason = !browserPreview && !requestedParts && url.searchParams.get('share_from') === 'season';
  const season = (browserPreview || sharedSeason) && (info.ugc_season || info.ugcSeason);
  const episodes = seasonPages(season);
  const action = ctx.req.browser?.anchor?.id;
  const explicitCollection = sharedSeason || action === 'collection' || action === 'episode';
  const collection =
    episodes.size > 0 &&
    (explicitCollection || (episodes.size > 1 && info.pages.length === 1 && episodes.has(String(info.pages[0].cid))));
  if (explicitCollection && !collection) throw new MessageError('未获取到合集，请刷新页面后重试。');
  const pages = collection ? Array.from(episodes.values()) : info.pages;
  // 判断是否为分P视频
  const isMultiPart = pages.length > 1;
  // 组装出要下载的视频P数
  let parts = [0];
  if (action === 'episode') {
    parts = [];
    for (const [index, page] of pages.entries()) {
      if (page.bvid === ctx.req.labels?.bvid) parts.push(index);
    }
    if (!parts.length) throw new MessageError('找不到所选合集视频，请刷新页面后重试。');
  } else if (action === 'part') {
    const cid = ctx.req.labels?.cid;
    const index = pages.findIndex((page) => String(page.cid) === cid);
    if (collection || index < 0) throw new MessageError('找不到所选分 P，请刷新页面后重试。');
    parts = [index];
  } else if (isMultiPart) {
    // 获取分P参数，如果没有则默认下载所有分P
    if (!requestedParts) {
      parts = Array.from({ length: pages.length }, (_, i) => i);
    } else {
      // 如果是指定分p范围，格式为[start]-[end]，例如：?p=1-3 or ?p=1- or ?p=-3
      const arr = requestedParts.split('-');
      if (arr.length > 1) {
        let start = parseInt(arr[0]) || 1;
        let end = parseInt(arr[1]) || info.pages.length;
        if (start > end) {
          [start, end] = [end, start];
        }
        end = Math.min(end, pages.length);
        parts = Array.from({ length: end - start + 1 }, (_, i) => i + start - 1);
      } else {
        parts = [parseInt(requestedParts) - 1];
      }
      // 过滤掉不在范围内的分P
      parts = parts.filter((p) => p >= 0 && p < pages.length);
    }
  }

  // Base the limit on the selected range, so a single part still gets exact choices.
  const deferred = (collection && action !== 'episode') || parts.length > MAX_DETAILED_PARTS;
  const partName = (index, resolution, extension) => {
    const page = pages[index];
    return videoFilename(
      collection ? page.bvid : filenameId,
      page.title || (deferred && page.part?.trim()) || info.title,
      resolution,
      isMultiPart ? page.partNumber || index + 1 : undefined,
      extension
    );
  };
  const preference = deferred && {
    ...qualityField(
      manifest.settings
        .find((field) => field.name === 'quality')
        .options.map(({ label, value }) => ({
          label: '优先 ' + label,
          value,
        }))
    ),
    name: 'preferredQuality',
    title: '优先画质',
  };
  const files = [];
  const batchQualities = new Map();
  let hasHDR = false;
  try {
    for (const p of parts) {
      const page = pages[p];
      const labels = {
        [gopeed.info.identity]: '1',
        bvid: collection ? page.bvid : videoId.bvid,
        cid: page.cid,
        p,
        type: 'merged',
        quality: gopeed.settings.quality,
      };
      const partNumber = collection ? page.partNumber : p + 1;
      const cover = page.first_frame || page.pic || info.pic;
      const pageURL =
        collection || deferred
          ? `https://www.bilibili.com/video/${labels.bvid}/${partNumber ? '?p=' + partNumber : ''}`
          : ctx.req.url;
      if (deferred) {
        const preferredQuality = gopeed.settings.quality;
        const name = (audio) => partName(p, null, audio ? '.m4a' : '.mp4');
        const options = [
          { ...audioOnlyField(), value: false },
          { ...preference, value: preferredQuality },
        ];
        files.push({
          key: `video-${page.cid}`,
          name: name(false),
          ...(cover ? { thumbnail: cover.replace(/^http:/, 'https:') } : {}),
          options,
          onOptionsChange({ options: values }) {
            return { name: name(values.audioOnly), options: values.audioOnly ? options.slice(0, 1) : options };
          },
          req: {
            url: pageURL,
            rawUrl: pageURL,
            labels,
            ...(header ? { extra: { header } } : {}),
            extension: { options: { audioOnly: false, preferredQuality } },
          },
        });
        continue;
      }
      // Resolve the actual track before naming; a requested quality may fall back.
      // Reuse the SDK client within this preview so it fetches signing metadata only once.
      const tracks = await mediaTracks(labels, { api: video, header, includeChoices: true });
      labels.selectedQuality = tracks.quality;
      labels.resolution = tracks.resolution;
      const fileName = (resolution) => partName(p, resolution);
      const hdr = tracks.qualities.find((choice) => choice.value === HDR);
      if (hdr) hasHDR = true;
      const qualities = tracks.qualities
        .filter((choice) => choice.value !== HDR)
        .map(({ value, label }) => {
          batchQualities.set(value, { value, label });
          return { value, label };
        });
      // HDR is its own DASH track, not a modifier that can be applied to every resolution.
      const options = [{ ...audioOnlyField(), value: false }];
      const defaults = { audioOnly: false };
      if (hdr) {
        defaults.dynamicRange = tracks.quality === HDR ? 'hdr' : 'standard';
        options.push({
          ...rangeField({
            resolution: hdr.resolution,
            standard: qualities.length > 0,
          }),
          value: defaults.dynamicRange,
        });
      }
      if (qualities.length) {
        const quality = tracks.standardQuality;
        options.push({
          ...qualityField(qualities),
          value: quality,
        });
        if (tracks.quality !== HDR) defaults.quality = quality;
      }
      const previewSize = (track) => {
        const size = track?.size && tracks.audioSize ? track.size + tracks.audioSize : 0;
        // Remuxing changes container overhead even when both input lengths are known.
        return { size, sizeEstimated: size > 0 };
      };
      files.push({
        key: `video-${labels.cid}`,
        name: fileName(tracks.resolution + (tracks.quality === HDR ? '.HDR' : '')),
        ...(tracks.audioSize ? previewSize(tracks.qualities.find((t) => t.value === tracks.quality)) : {}),
        ...(cover ? { thumbnail: cover.replace(/^http:/, 'https:') } : {}),
        options,
        onOptionsChange({ file, options: values }) {
          const options = file.options;
          if (values.audioOnly) {
            return {
              name: fileName(),
              size: tracks.audioSize,
              sizeEstimated: tracks.audioEstimated,
              options: options.filter((field) => field.name === 'audioOnly'),
            };
          }
          if (hdr && values.dynamicRange === 'hdr') {
            return {
              name: fileName(hdr.resolution + '.HDR'),
              ...previewSize(hdr),
              options: options.filter((field) => field.name !== 'quality'),
            };
          }
          const track = tracks.qualities.find((choice) => choice.value === values.quality);
          return { name: fileName(track?.resolution || tracks.resolution), ...previewSize(track), options };
        },
        req: {
          // Native clients can open the default blob directly. Browser previews defer it until onStart.
          url: browserPreview ? pageURL : await createMergedURL(labels, { header }),
          rawUrl: pageURL,
          labels,
          ...(header ? { extra: { header } } : {}),
          extension: { options: defaults },
        },
      });
    }
  } catch (error) {
    if (!browserPreview && !deferred) {
      for (const file of files) await gopeed.runtime.blob.revokeObjectURL(file.req.url);
    }
    throw error;
  }

  const batch = [audioOnlyField()];
  if (deferred) batch.push(preference);
  if (hasHDR) batch.push(rangeField({ standard: batchQualities.size > 0 }));
  if (batchQualities.size) batch.push(qualityField([...batchQualities.values()].sort((a, b) => b.value - a.value)));
  const options = files.length > 1 ? batch : [];
  options.push({ name: 'danmaku', title: '下载弹幕', type: 'boolean', value: false });
  const byKey = new Map(files.map((file) => [file.key, file]));
  ctx.res = {
    ...(files.length > 1 ? { name: (collection && season.title) || info.title } : {}),
    options,
    range: false,
    files,
    onOptionsChange({ res, options }) {
      const next = [];
      for (const file of res.files) {
        const original = byKey.get(file.key);
        if (!original) continue;
        const values = Object.fromEntries(file.options.map((field) => [field.name, field.value]));
        next.push({ ...file, ...original.onOptionsChange({ file, options: values }) });
        if (options.danmaku) {
          const { cid, p } = file.req.labels;
          next.push({
            key: `danmaku-${cid}`,
            name: partName(Number(p), null, '.xml'),
            req: { url: danmakuURL(cid) },
          });
        }
      }
      return { files: next };
    },
  };
});

/** @param { import('gopeed').OnStartContext } ctx */
gopeed.events.onStart(async (ctx) => {
  if (ctx.task.meta.req.labels.type === 'danmaku')
    return ctx.task.meta.req.setUrl(danmakuURL(ctx.task.meta.req.labels.cid));
  if (ctx.task.meta.req.labels.type === 'merged') {
    await refreshMergedURL(ctx.task);
  } else {
    await updateDownloadUrl(ctx.task);
  }
});

/** @param { import('gopeed').OnErrorContext } ctx */
gopeed.events.onError(async (ctx) => {
  if (ctx.task.meta.req.labels.type === 'danmaku') return;
  if (ctx.task.meta.req.labels.type === 'merged') {
    const req = ctx.task.meta.req;
    const state = cdnState(req.labels);
    if (state.current && !state.failed.some((pair) => samePair(pair, state.current))) {
      state.failed.push(state.current);
    }
    state.retries++;
    await req.putLabel('mergeCdnState', JSON.stringify(state));
    if (state.retries >= 8) return;
    // Prepare the replacement before continue: restored Blob registrations may
    // have to be resolved before the next onStart event can run.
    await refreshMergedURL(ctx.task);
  } else {
    await updateDownloadUrl(ctx.task);
  }
  await ctx.task.continue();
});

function requireHostVersion() {
  // gopeed.host 仅在 Gopeed v2.0.0-beta 及以上版本提供。
  if (!gopeed.host?.env?.version) {
    throw new MessageError('该扩展需要 Gopeed v2.0.0-beta 及以上版本，请升级 Gopeed 后再使用。');
  }
}

function requireMergeRuntime() {
  if (
    typeof gopeed.runtime?.ffmpeg?.merge !== 'function' ||
    typeof gopeed.runtime?.blob?.createObjectURL !== 'function'
  ) {
    throw new MessageError('音视频合并需要支持 FFmpeg WASM 和 Blob 的 Gopeed 版本，请升级 Gopeed。');
  }
}

function dashFlags() {
  let flags = 16 | 2048 | 128 | 1024;
  if (gopeed.settings.hdr) flags |= 64;
  if (gopeed.settings.dbs) flags |= 256 | 512;
  return flags;
}

function selectTrack(tracks, quality) {
  if (!tracks?.length) return undefined;
  return (
    (quality !== undefined && tracks.find((track) => track.id == quality)) ||
    [...tracks].sort((a, b) => (gopeed.settings.qualityFallback === 'best' ? b.id - a.id : a.id - b.id))[0]
  );
}

function danmakuURL(cid) {
  if (!/^\d+$/.test(String(cid))) throw new MessageError('无效的弹幕分 P ID');
  return `https://api.bilibili.com/x/v1/dm/list.so?oid=${cid}`;
}

function videoFilename(id, title, resolution, part, extension) {
  const prefix = `${id}.`;
  const suffix = (part === undefined ? '' : `(P${part})`) + (extension || (resolution ? `.${resolution}.mp4` : '.m4a'));
  const encoder = new TextEncoder();
  // Gopeed truncates filenames to 100 UTF-8 bytes, preserving only the final extension.
  // Reserve the ID, part and resolution first so it never clips those fields.
  let remaining = 100 - encoder.encode(prefix + suffix).length;
  let clippedTitle = '';
  // eslint-disable-next-line no-control-regex -- Control characters are invalid in filenames.
  const safeTitle = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
  for (const character of safeTitle) {
    const size = encoder.encode(character).length;
    if (size > remaining) break;
    clippedTitle += character;
    remaining -= size;
  }
  return prefix + clippedTitle + suffix;
}

function trackResolution(track) {
  const width = Number(track.width);
  const height = Number(track.height);
  // Use the short edge for portrait videos as well as landscape videos.
  const pixels = width > 0 && height > 0 ? Math.min(width, height) : height;
  const names = { 1440: '2k', 2160: '4k', 4320: '8k' };
  if (Number.isInteger(pixels) && pixels > 0) return names[pixels] || `${pixels}p`;
  // Some API responses omit dimensions; use the selected quality, never the requested one.
  const resolutions = {
    6: 240,
    16: 360,
    32: 480,
    64: 720,
    74: 720,
    80: 1080,
    112: 1080,
    116: 1080,
    120: 2160,
    125: 1080,
    126: 1080,
    127: 4320,
  };
  const resolution = resolutions[track.id];
  if (resolution) return names[resolution] || `${resolution}p`;
  throw new MessageError('无法确定所选视频轨道的分辨率，请重新解析视频。');
}

function playurlParams(labels) {
  // Ask for the full quality ladder, then apply the user's quality/fallback settings.
  return { bvid: labels.bvid, cid: labels.cid, qn: 127, fnval: dashFlags(), fourk: 1 };
}

function mediaURLs(track) {
  const urls = [track.baseUrl, track.base_url, ...(track.backupUrl || []), ...(track.backup_url || [])];
  const candidates = [];
  for (const value of urls) {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol)) continue;
      // Different signed URLs on one origin do not represent a new CDN.
      if (candidates.some((entry) => entry.origin === url.origin)) continue;
      candidates.push({
        url: value,
        origin: url.origin,
        priority: url.hostname.startsWith('upos-') && url.hostname.endsWith('.bilivideo.com') ? 0 : 1,
      });
    } catch (_) {
      // Ignore malformed API entries.
    }
  }
  return candidates.sort((a, b) => a.priority - b.priority);
}

// An advertised profile without a usable media address is not a download choice.
function availableTracks(tracks) {
  if (!tracks?.length) return [];
  const available = tracks.map((track) => ({ ...track, urls: mediaURLs(track) })).filter((track) => track.urls.length);
  if (!available.length) throw new MessageError('该音视频轨道没有可用的 HTTP 下载地址。');
  return available;
}

function samePair(a, b) {
  return a.video === b.video && a.audio === b.audio;
}

function cdnState(labels) {
  try {
    const state = JSON.parse(labels.mergeCdnState);
    if (Array.isArray(state.failed) && Number.isInteger(state.retries) && state.retries >= 0) return state;
  } catch (_) {
    // Existing tasks have no CDN history.
  }
  return { failed: [], retries: 0, current: null };
}

function audioOnlyField() {
  return {
    name: 'audioOnly',
    title: '仅下载音频',
    type: 'boolean',
    required: true,
  };
}

function rangeField({ resolution, standard }) {
  return {
    name: 'dynamicRange',
    title: '动态范围',
    type: 'string',
    required: true,
    options: [
      ...(standard ? [{ value: 'standard', label: '常规' }] : []),
      { value: 'hdr', label: resolution ? 'HDR ' + resolution.toUpperCase() : 'HDR' },
    ],
  };
}

function qualityField(options) {
  return { name: 'quality', title: '画质', type: 'number', required: true, options };
}

function trackBytes(track, seconds) {
  const size = Number(track.size);
  if (Number.isSafeInteger(size) && size > 0) return size;
  const bytes = Math.round((Number(track.bandwidth) * seconds) / 8);
  return Number.isSafeInteger(bytes) && bytes > 0 && seconds > 0 ? bytes : 0;
}

function qualityChoices(videos, formats, seconds) {
  const choices = new Map();
  for (const track of videos) {
    const value = Number(track.id);
    if (choices.has(value)) continue;
    const resolution = trackResolution(track);
    const format = formats?.find((format) => format.quality == value);
    const label = format?.new_description || format?.display_desc || resolution;
    choices.set(value, { value, label, resolution, size: trackBytes(track, seconds) });
  }
  return [...choices.values()].sort((a, b) => b.value - a.value);
}

async function mediaTracks(
  labels,
  { header, api = createVideo(header), includeChoices = false, selection, audioOnly = false } = {}
) {
  // Use browser cookies only with the Bilibili API, never an external media CDN.
  const cookie = header?.Cookie ? undefined : gopeed.settings.cookie?.trim() || undefined;
  const params = playurlParams(labels);
  if (includeChoices || (selection ?? labels.selectedQuality) == HDR) params.fnval |= 64;
  if ((selection ?? labels.selectedQuality) == HDR) params.qn = HDR;
  const started = Date.now();
  const requestId = `${labels.bvid}/${labels.cid}/${started}`;
  gopeed.logger.debug(
    'Bilibili playurl request',
    JSON.stringify({
      requestId,
      ...params,
      requestedQuality: selection ?? labels.selectedQuality ?? labels.quality,
      hasCookie: !!(header?.Cookie || cookie),
    })
  );
  const result = await api.playurl(params);
  // Record the response structure, never Cookie, voucher tokens or signed media URLs.
  gopeed.logger.debug(
    'Bilibili playurl response',
    JSON.stringify({
      requestId,
      elapsedMs: Date.now() - started,
      keys: Object.keys(result || {}),
      format: result?.format,
      quality: result?.quality,
      acceptQuality: result?.accept_quality,
      hasVoucher: !!result?.v_voucher,
      dashKeys: Object.keys(result?.dash || {}),
      videoQualities: result?.dash?.video?.map((track) => track.id),
      audioQualities: result?.dash?.audio?.map((track) => track.id),
      dolbyAudioCount: result?.dash?.dolby?.audio?.length || 0,
      hasFlacAudio: !!result?.dash?.flac?.audio,
      durlCount: result?.durl?.length || 0,
      viewInfoKeys: Object.keys(result?.view_info || {}),
    })
  );
  if (result.v_voucher) {
    throw new MessageError('B站要求风控验证，未返回视频地址。请在浏览器打开该视频完成验证后重试，或更新扩展 Cookie。');
  }
  const quality = selection ?? labels.selectedQuality ?? labels.quality ?? gopeed.settings.quality;
  const audio = selectTrack(availableTracks(result.dash?.audio));
  if (audioOnly) {
    if (!audio) throw new MessageError('所选音频轨道已不可用，请重新解析。');
    return { audio: audio.urls, userAgent: header?.['User-Agent'] };
  }
  const videos = availableTracks(result.dash?.video);
  const standard = videos.filter((track) => track.id != HDR);
  const standardTrack = selectTrack(standard, quality);
  const video = includeChoices && !gopeed.settings.hdr && standardTrack ? standardTrack : selectTrack(videos, quality);
  if (!video || !audio) throw new MessageError('该视频未提供可合并的 DASH 音视频轨道，请检查登录状态和画质设置。');
  const resolution = trackResolution(video);
  // A refreshed URL must still match the filename shown when the task was created.
  if (selection != null && selection != labels.selectedQuality) {
    if (video.id != selection) throw new MessageError('所选画质无效，请重新解析视频。');
  } else if (
    labels.selectedQuality != null &&
    (video.id != labels.selectedQuality || resolution !== labels.resolution)
  ) {
    throw new MessageError('任务创建时的画质已不可用，请检查 Cookie 或重新创建任务以选择当前可用画质。');
  }
  gopeed.logger.debug(
    'DASH quality',
    JSON.stringify({
      requested: quality,
      available: [...new Set(result.dash.video.map((track) => track.id))],
      selected: video.id,
      resolution,
    })
  );
  const seconds = result.timelength > 0 ? Number(result.timelength) / 1000 : Number(result.dash.duration);
  return {
    audioSize: trackBytes(audio, seconds),
    audioEstimated: !(Number.isSafeInteger(Number(audio.size)) && Number(audio.size) > 0),
    video: video.urls,
    audio: audio.urls,
    cookie,
    userAgent: header?.['User-Agent'],
    quality: Number(video.id),
    standardQuality: standardTrack && Number(standardTrack.id),
    resolution,
    qualities: includeChoices ? qualityChoices(videos, result.support_formats, seconds) : undefined,
  };
}

function nextPair(tracks, state) {
  const pairs = (tracks.video || [{ origin: null }]).flatMap((video) =>
    tracks.audio.map((audio) => ({ video: video.origin, audio: audio.origin }))
  );
  // FFmpeg currently reports a job error, not always the failed input. Track
  // combinations so a healthy audio/video CDN is not permanently blacklisted.
  const available = pairs.filter((pair) => !state.failed.some((failed) => samePair(pair, failed)));
  const selected = available.find((pair) => state.current && samePair(pair, state.current)) || available[0];
  if (!selected) throw new MessageError('已尝试所有可用的音视频 CDN 组合，请稍后重新创建任务。');
  return selected;
}

// Some Bilibili CDNs return different validators for different offsets of
// one DASH track. Read it in a single response instead of mixing ranges.
async function openTrack(url, headers, signal) {
  const response = await fetch(url, { headers, signal });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new MessageError(`媒体下载失败，HTTP ${response.status}，请稍后重试。`);
  }
  return response.body;
}

async function createMergedURL(labels, { selected, preparedTracks, header }) {
  requireMergeRuntime();
  // Capture serializable task identity; never retain an event/task wrapper in the opener.
  const { bvid, cid, quality, selectedQuality, resolution } = labels;
  return await gopeed.runtime.blob.createObjectURL(
    async () => {
      const tracks =
        preparedTracks || (await mediaTracks({ bvid, cid, quality, selectedQuality, resolution }, { header }));
      const cookie = tracks.cookie;
      const pair = selected || nextPair(tracks, { failed: [] });
      const video = tracks.video?.find((entry) => entry.origin === pair.video);
      const audio = tracks.audio.find((entry) => entry.origin === pair.audio);
      if ((tracks.video && !video) || !audio)
        throw new MessageError('所选 CDN 已不在最新媒体地址列表中，请切换 CDN 重试。');
      const headers = {
        Referer: `https://www.bilibili.com/video/${bvid}`,
      };
      if (tracks.userAgent) headers['User-Agent'] = tracks.userAgent;
      if (!video) {
        const response = await fetch(audio.url, { headers });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new MessageError('音频下载失败，请稍后重试。');
        }
        return response.body;
      }
      if (gopeed.runtime.ffmpeg.supportsInputFactory) {
        return gopeed.runtime.ffmpeg.merge({
          inputs: async ({ signal }) => {
            const [videoStream, audioStream] = await Promise.all([
              openTrack(video.url, headers, signal),
              openTrack(audio.url, headers, signal),
            ]);
            return { video: videoStream, audio: audioStream };
          },
        });
      }
      // Keep the HTTP descriptor API for hosts without stream factories.
      if (cookie) headers.Cookie = cookie;
      return gopeed.runtime.ffmpeg.merge({
        video: { url: video.url, headers },
        audio: { url: audio.url, headers },
      });
    },
    { contentType: preparedTracks && !preparedTracks.video ? 'audio/mp4' : 'video/mp4', range: false }
  );
}

async function refreshMergedURL(task) {
  const req = task.meta.req;
  const previous = req.url;
  const options = req.extension?.options || {};
  // Previously created tasks used a string mode.
  const audioOnly = options.audioOnly === true || (options.audioOnly == null && options.mode === 'audio');
  const quality = audioOnly ? undefined : options.dynamicRange === 'hdr' ? HDR : options.quality;
  if (quality != null && !Number.isInteger(quality)) throw new MessageError('所选画质无效，请重新解析视频。');
  // Validate against the current DASH tracks instead of storing a second option list in labels.
  const labels = options.preferredQuality != null ? { ...req.labels, quality: options.preferredQuality } : req.labels;
  const tracks = await mediaTracks(labels, { header: videoHeaders(req), selection: quality, audioOnly });
  if (quality != null && quality != req.labels.selectedQuality) {
    await req.putLabel('selectedQuality', String(tracks.quality));
    await req.putLabel('resolution', tracks.resolution);
  }
  const state = cdnState(req.labels);
  state.current = nextPair(tracks, state);
  const next = await createMergedURL(req.labels, { selected: state.current, preparedTracks: tracks });
  try {
    await req.putLabel('mergeCdnState', JSON.stringify(state));
    await req.setUrl(next);
  } catch (error) {
    await gopeed.runtime.blob.revokeObjectURL(next);
    throw error;
  }
  if (previous !== next && previous !== req.rawUrl) {
    try {
      await gopeed.runtime.blob.revokeObjectURL(previous);
    } catch (_) {
      // Registrations from a previous Gopeed process no longer exist.
    }
  }
}

// Compatibility with existing separate video/audio tasks.
/** @param { import('@gopeed/types').Task } task */
async function updateDownloadUrl(task) {
  const req = task.meta.req;
  // 如果没有获取过下载链接或者任务状态为错误，则重新获取下载链接
  if (!req.labels.gotDlink || task.status === 'error') {
    const lables = task.meta.req.labels;
    const video = createVideo();
    const videoUrl = await video.playurl(playurlParams(lables));
    const fallbackBest = gopeed.settings.qualityFallback === 'best';
    // 优先匹配指定清晰度，如果没有则按照清晰度排序规则选择第一个
    let downloadUrl;
    if (lables.type === 'video') {
      const targetQuality = lables.quality || gopeed.settings.quality;
      const matchVideo =
        videoUrl.dash.video.find((item) => item.id == targetQuality) ||
        videoUrl.dash.video.sort((a, b) => (fallbackBest ? b.id - a.id : a.id - b.id))[0];
      req.labels.quality = matchVideo.id;
      downloadUrl = matchVideo.baseUrl;
    } else {
      // 按清晰度排序规则选择音频文件
      const matchAudio = videoUrl.dash.audio.sort((a, b) => (fallbackBest ? b.id - a.id : a.id - b.id))[0];
      downloadUrl = matchAudio.baseUrl;
    }

    req.url = downloadUrl;
    req.labels.gotDlink = '1';
  }
}
