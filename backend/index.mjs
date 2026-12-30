import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, statSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, statfs, symlink, utimes } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import path from 'node:path';
// 浏览器自己就能放的格式，直接播。新版 CodexHost 也肯直接给 M4A、AAC、FLAC、OGG、OPUS。
const NATIVE_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.ogv', '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus']);
// 浏览器能放、但 CodexHost 不肯按这个后缀给的：起个“小名”（换个后缀的快捷方式）就能直接播，不用转码。
const ALIAS_EXTENSIONS = { '.mkv': '.webm', '.oga': '.ogg' };
// 起小名直接播只认浏览器解得开的编码，其他的老老实实转码。
const ALIAS_VIDEO_CODECS = new Set(['h264', 'vp8', 'vp9', 'av1']);
const ALIAS_AUDIO_CODECS = new Set(['aac', 'opus', 'vorbis', 'mp3', 'flac']);
const ALIAS_LIMIT = 400;
// 浏览器放不了的格式，先在后台转成 MP4 再播。
const CONVERT_EXTENSIONS = new Set([
  '.mkv', '.avi', '.flv', '.mts', '.m2ts', '.wmv', '.mpg', '.mpeg', '.3gp', '.mxf',
  '.m4a', '.aac', '.flac', '.ogg', '.oga', '.opus', '.wma', '.aif', '.aiff', '.ape', '.amr', '.caf'
]);
// 这些编码浏览器认得，只需要换个 MP4 外壳，不用重新压缩画面和声音。
const COPY_VIDEO_CODECS = new Set(['h264', 'hevc', 'vp9', 'av1']);
const COPY_AUDIO_CODECS = new Set(['aac', 'mp3', 'opus', 'flac']);
const CACHE_LIMIT_BYTES = 4 * 1024 * 1024 * 1024;
const POSTER_CACHE_LIMIT_BYTES = 256 * 1024 * 1024;
// 手机流畅版：最高 720p、约 1.8 Mbps，大约是 1080p 成片的五分之一，手机网速一般都跟得上。
const LITE_MAX_HEIGHT = 720;
const LITE_VIDEO_KBPS = 1800;
// 原片本来就够小（不超过 720p、码率不到 3 Mbps、还是 H.264）就不用再转，直接给原片。
const LITE_SKIP_KBPS = 3000;
// 省流版：网太慢、流畅版也一直卡时用，最高 480p、约 0.9 Mbps，再小一半。
const TINY_MAX_HEIGHT = 480;
const TINY_VIDEO_KBPS = 900;
// latest 会更新。发布方换包后必须重新核对校验值，旧版不自动信任新包。
const TOOL_URL = 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-win64-lgpl-8.1.zip';
const TOOL_SHA256 = '71fbe73320f381dac1812015af60f78563e0d10e96d4b4d0e0156723fe1c78a8';
const TOOL_LIMIT = 256 * 1024 * 1024;
const TOOL_NAMES = ['ffmpeg', 'ffprobe'];
const exec = promisify(execFile);
const missingTools = '找不到可用的 FFmpeg 和 FFprobe。请在设置中检查或下载，或将两个程序放在 FFMPEG_DIR 指定的目录。';
let resolvedTools = {};
const infoCache = new Map();
const probes = new Map();
const jobs = new Map();
const posters = new Map();
const failures = new Map();
const leases = new Map();
const queue = [];
const running = new Set();
const recent = 10 * 60 * 1000;
let nvencReady = null;

// 探测和编码各留两个位置，封面最多占一个编码位置。
function schedule(task, kind, work) {
  if (task.cancelled || queue.length >= 128) {
    return Promise.reject(new Error(task.cancelled ? '已取消' : '媒体任务过多，请稍后重试'));
  }
  return new Promise((resolve, reject) => {
    queue.push({ task, kind, work, resolve, reject });
    pump();
  });
}

function pump() {
  const priority = ({ task, kind }) => task.urgent ? 2 : kind === 'poster' ? 0 : 1;
  queue.sort((a, b) => priority(b) - priority(a));
  for (const entry of [...queue]) {
    const occupied = [...running].filter((item) => (item.kind === 'probe') === (entry.kind === 'probe'));
    if (occupied.length >= 2 || (entry.kind === 'poster' && occupied.some((item) => item.kind === 'poster'))) continue;
    queue.splice(queue.indexOf(entry), 1);
    running.add(entry);
    Promise.resolve().then(() => {
      if (entry.task.cancelled) throw new Error('已取消');
      return entry.work();
    }).then(entry.resolve, entry.reject).finally(() => {
      running.delete(entry);
      pump();
    });
  }
}

function stopTask(task) {
  task.cancelled = true;
  const index = queue.findIndex((item) => item.task === task);
  if (index >= 0) queue.splice(index, 1)[0].reject(new Error('已取消'));
  task.child?.kill();
  const shared = task.probe;
  if (shared) {
    shared.users.delete(task);
    if (!shared.users.size) {
      probes.delete(shared.key);
      stopTask(shared);
    }
  }
}

function remember(map, key, value, limit) {
  map.delete(key);
  map.set(key, { value, expires: Date.now() + recent });
  while (map.size > limit) map.delete(map.keys().next().value);
}

function recall(map, key) {
  const item = map.get(key);
  if (item?.expires > Date.now()) return item.value;
  map.delete(key);
}

function requestKey(params) {
  const mode = ['tiny', 'lite', 'transcode', 'alias'].includes(params?.mode) ? params.mode : 'auto';
  const id = typeof params?.requestId === 'string' ? params.requestId : '';
  return { mode, id, subscriber: JSON.stringify([typeof params?.path === 'string' ? params.path.trim() : '', mode, id]) };
}

function cancelJob(job) {
  jobs.delete(job.key);
  stopTask(job);
}

function usable(file) {
  const info = statSync(file, { throwIfNoEntry: false });
  return info?.isFile() && info.size > 0 ? info : null;
}

function findTools(ctx) {
  const folders = [
    ['extension', ctx.extensionDir && path.join(ctx.extensionDir, 'tools', 'windows-x64')],
    ['data', path.join(ctx.dataDir, 'tools', 'windows-x64')],
    ['FFMPEG_DIR', process.env.FFMPEG_DIR],
    ...(process.env.PATH || '').split(path.delimiter).map(dir => ['PATH', dir])
  ];
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const candidates = [];
  for (const [source, folder] of folders) {
    const dir = folder?.trim().replace(/^"|"$/g, '');
    if (!dir || !path.isAbsolute(dir)) continue;
    const ffmpeg = path.join(dir, 'ffmpeg' + suffix);
    const ffprobe = path.join(dir, 'ffprobe' + suffix);
    if (isFile(ffmpeg) && isFile(ffprobe)) candidates.push({ source, ffmpeg, ffprobe });
  }
  return candidates;
}

async function checkTools(pair, signal) {
  const versions = [];
  for (const name of TOOL_NAMES) {
    const { stdout } = await exec(pair[name], ['-version'], {
      windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024, signal
    });
    const version = stdout.match(new RegExp('^' + name + ' version (\\S+)'))?.[1];
    if (!version) throw new Error(name + ' 未返回有效版本');
    versions.push(version);
  }
  const { stdout: encoderList } = await exec(pair.ffmpeg, ['-hide_banner', '-encoders'], {
    windowsHide: true, timeout: 10000, maxBuffer: 2 * 1024 * 1024, signal
  });
  const encoderNames = ['libx264', 'h264_mf', 'libopenh264', 'h264_nvenc', 'aac', 'aac_mf']
    .filter(name => new RegExp('\\s' + name + '\\s').test(encoderList));
  return { version: versions[0], probeVersion: versions[1], encoderNames };
}

function registerTools(ctx) {
  const lifecycle = new AbortController();
  const disposers = [];
  let checking;
  let active;
  let download = { state: 'idle', progress: 0, received: 0, total: 0, reason: '' };
  resolvedTools = findTools(ctx)[0] || {};

  function refresh() {
    if (checking) return checking;
    checking = (async () => {
      let reason = missingTools;
      for (const pair of findTools(ctx)) {
        try {
          const versions = await checkTools(pair, lifecycle.signal);
          return { ...pair, ...versions };
        } catch (error) {
          if (lifecycle.signal.aborted) break;
          reason = pair.source + ' 中的工具无法运行（' + (error.code || error.message) + '），请检查权限和版本。';
        }
      }
      return { reason };
    })().then(result => {
      if (!lifecycle.signal.aborted) {
        if (resolvedTools.ffmpeg !== result.ffmpeg || resolvedTools.ffprobe !== result.ffprobe) {
          nvencReady = null;
          failures.clear();
        }
        resolvedTools = result;
      }
    }).finally(() => { checking = null; });
    return checking;
  }

  function snapshot() {
    const { source, ffmpeg, ffprobe, version, probeVersion, reason } = resolvedTools;
    const available = Boolean(ffmpeg && ffprobe && version);
    const message = download.reason || reason || '';
    const downloading = Boolean(active);
    const failed = download.state === 'error';
    const diagnostic = message ? [
      '请帮我排查 CodexHost 聊天媒体预览插件的 FFmpeg 问题。',
      '系统：' + process.platform + ' ' + process.arch + '，Node ' + process.version,
      '检查结果：' + (available ? source + '，版本 ' + version : reason || '正在检查'),
      '下载状态：' + download.state + '，已接收 ' + download.received + ' 字节',
      '原因：' + message,
      '下载源：' + TOOL_URL,
      '预期 SHA-256：' + TOOL_SHA256,
      '请给出检查步骤，保留校验和现有文件。'
    ].join('\n') : '';
    return {
      available, source: source || '', path: ffmpeg || '', directory: ffmpeg ? path.dirname(ffmpeg) : '',
      version: version || '', reason: message, diagnostic,
      ffmpeg: { available, path: ffmpeg || '', version: version || '' },
      ffprobe: { available, path: ffprobe || '', version: probeVersion || '' },
      platform: process.platform + '-' + process.arch,
      downloadUrl: TOOL_URL, sha256: TOOL_SHA256,
      canDownload: !available && !downloading && process.platform === 'win32' && process.arch === 'x64',
      status: downloading ? 'downloading' : failed ? 'failed' : available ? 'ready' : download.state,
      error: failed ? message : '', downloading, download: { ...download, active: downloading }
    };
  }

  function handle(method, handler) {
    const dispose = ctx.handle('media/tools-' + method, handler);
    if (typeof dispose === 'function') disposers.push(dispose);
  }
  handle('status', async params => {
    if (!active || params?.refresh === true) await refresh();
    if (!active && resolvedTools.version && download.state !== 'idle') {
      Object.assign(download, { state: 'ready', reason: '', progress: 1 });
    } else if (!active && !resolvedTools.version && download.state === 'ready') {
      download = { state: 'idle', progress: 0, received: 0, total: 0, reason: '' };
    }
    return snapshot();
  });
  handle('download', (params) => {
    if (active || lifecycle.signal.aborted) return snapshot();
    if ((params?.url !== undefined && params.url !== TOOL_URL) ||
        (params?.sha256 !== undefined && params.sha256 !== TOOL_SHA256)) {
      const error = '下载地址或 SHA-256 与插件固定值不符，请重新检查。';
      return { ...snapshot(), status: 'failed', error, reason: error };
    }
    if (!/^[a-f0-9]{64}$/.test(TOOL_SHA256)) {
      return { ...snapshot(), needsConfirmation: true, reason: '缺少可信的 SHA-256，需要人工确认后才能下载。' };
    }
    if (params?.confirmed !== true) {
      return { ...snapshot(), needsConfirmation: true, reason: '请先核对下载地址和 SHA-256，再确认下载。' };
    }
    const controller = new AbortController();
    active = controller;
    download = { state: 'checking', progress: 0, received: 0, total: 0, reason: '' };
    const timer = setTimeout(() => controller.abort(new Error('下载超时，请检查网络后重试。')), 10 * 60 * 1000);
    const { signal } = controller;
    void (async () => {
      try {
        await refresh();
        signal.throwIfAborted();
        if (!resolvedTools.version) {
          await installTools(ctx.dataDir, download, signal);
          await refresh();
          if (!resolvedTools.version) throw new Error('安装后检查失败，请检查程序运行权限。');
        }
        Object.assign(download, { state: 'ready', progress: 1 });
      } catch (error) {
        const failure = signal.reason || error;
        download.state = failure.name === 'AbortError' ? 'cancelled' : 'error';
        download.reason = failure.name === 'AbortError' ? '已取消下载。' : explainFailure(failure);
      } finally {
        clearTimeout(timer);
        active = null;
      }
    })();
    return snapshot();
  });
  handle('cancel-download', () => {
    const cancelled = Boolean(active && !active.signal.aborted && download.state !== 'installed');
    if (cancelled) {
      download.state = 'cancelling';
      active.abort();
    }
    return { ...snapshot(), cancelled };
  });
  void refresh();
  return () => {
    lifecycle.abort();
    active?.abort();
    resolvedTools = {};
    for (const dispose of disposers) dispose();
  };
}

function explainFailure(error) {
  const code = error.cause?.code || error.code;
  if (code === 'ENOSPC') return '磁盘空间不足，请清理插件数据盘后重试。';
  if (code === 'EACCES' || code === 'EPERM') return '无法写入插件数据目录，请检查权限或安全软件。';
  if (error instanceof TypeError || error.cause) {
    return '下载连接失败，请检查 GitHub 网络、代理和证书。' + (code ? ' 错误码：' + code : '');
  }
  return code ? '安装失败（' + code + '），请检查数据目录和系统权限。' : error.message;
}

async function downloadArchive(file, download, signal) {
  const response = await fetch(TOOL_URL, { signal, redirect: 'follow', credentials: 'omit' });
  const total = Number(response.headers.get('content-length')) || 0;
  if (!response.ok || !response.body || total > TOOL_LIMIT || total < 0 || !Number.isSafeInteger(total)) {
    await response.body?.cancel();
    throw new Error('无法获取有效的 FFmpeg 压缩包，请检查发布页和网络。HTTP ' + response.status);
  }
  Object.assign(download, { state: 'downloading', total });
  const digest = createHash('sha256');
  const meter = new Transform({
    transform(chunk, encoding, done) {
      download.received += chunk.length;
      if (download.received > TOOL_LIMIT || (total && download.received > total)) {
        return done(new Error('压缩包大小超出预期，已停止下载。'));
      }
      digest.update(chunk);
      if (total) download.progress = Math.min(0.99, download.received / total);
      done(null, chunk);
    }
  });
  await pipeline(response.body, meter, createWriteStream(file, { flags: 'wx' }), { signal });
  download.state = 'verifying';
  const actual = digest.digest('hex');
  if (actual !== TOOL_SHA256) {
    throw new Error('SHA-256 校验失败，已拒绝安装。发布包可能已更新，请人工核对。实际值：' + actual);
  }
}

// 只读指定的两个条目，输出文件名由插件决定，压缩包里的路径永远不参与写入。
const extractScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($env:MEDIA_ARCHIVE)
try {
  foreach ($name in @('ffmpeg.exe', 'ffprobe.exe')) {
    $pattern = '\A(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*/)?bin/' + [regex]::Escape($name) + '\z'
    $entries = @($zip.Entries | Where-Object { $_.FullName -cmatch $pattern })
    if ($entries.Count -ne 1 -or $entries[0].Length -le 0 -or $entries[0].Length -gt 256MB) {
      throw 'Invalid FFmpeg archive'
    }
    $target = [IO.Path]::Combine($env:MEDIA_OUTPUT, $name)
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $target, $false)
  }
} finally {
  $zip.Dispose()
}
`;

async function installTools(dataDir, download, signal) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('自动下载仅支持 Windows x64，请手动配置 FFMPEG_DIR。');
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!isFile(powershell) || typeof fetch !== 'function' || typeof statfs !== 'function') {
    throw new Error('宿主缺少 PowerShell、网络下载或磁盘检查能力，请手动配置 FFMPEG_DIR。');
  }
  const root = path.join(dataDir, 'tools');
  const target = path.join(root, 'windows-x64');
  await mkdir(root, { recursive: true });
  const existing = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) throw new Error('工具目录已存在但无法使用，请检查或移走原目录后重新下载。');
  const space = await statfs(root);
  if (space.bavail * space.bsize < TOOL_LIMIT * 3) throw new Error('磁盘空间不足，请在插件数据盘预留至少 768 MiB。');
  signal.throwIfAborted();
  const temp = await mkdtemp(path.join(root, '.ffmpeg-'));
  const file = path.join(temp, 'ffmpeg.zip.part');
  const output = path.join(temp, 'bin');
  try {
    await downloadArchive(file, download, signal);
    signal.throwIfAborted();
    download.state = 'extracting';
    await mkdir(output);
    try {
      await exec(powershell, [
        '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(extractScript, 'utf16le').toString('base64')
      ], {
        windowsHide: true, signal, timeout: 120000,
        env: { ...process.env, MEDIA_ARCHIVE: file, MEDIA_OUTPUT: output }
      });
    } catch {
      throw new Error('解压失败，请检查 Windows PowerShell、系统压缩组件和磁盘空间，或手动配置 FFMPEG_DIR。');
    }
    download.state = 'validating';
    try {
      await checkTools({ ffmpeg: path.join(output, 'ffmpeg.exe'), ffprobe: path.join(output, 'ffprobe.exe') }, signal);
    } catch {
      throw new Error('解压后的 FFmpeg 或 FFprobe 无法运行，请检查安全软件和系统兼容性。');
    }
    signal.throwIfAborted();
    download.state = 'installed';
    await rename(output, target);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }).catch(() => {
      throw new Error('临时文件清理失败，请检查插件数据目录下的 tools 文件夹和文件占用情况。');
    });
  }
}

export function activate(ctx) {
  const stopTools = registerTools(ctx);
  const cacheDir = path.join(ctx.dataDir, 'converted');
  const posterDir = path.join(ctx.dataDir, 'posters');
  const aliasDir = path.join(ctx.dataDir, 'aliases');
  const stopStream = registerSegments(ctx, { checkMediaPath, tool, hash, probe, canUseNvenc, softwareVideoEncoder, audioEncoder, toSlash });
  const stopReview = registerReview(ctx, { checkMediaPath, tool, hash, probe });
  let disposed = false;
  const pending = new Map();

  ctx.handle('media/info', async (params) => {
    const media = await checkMediaPath(params?.path);
    if (disposed) throw new Error('已关闭');
    return probe(media.filePath, media);
  });

  ctx.handle('media/file', async (params) => {
    const media = await checkMediaPath(params?.path);
    if (disposed) throw new Error('已关闭');
    return { size: media.size, version: hash(media.key) };
  });

  ctx.handle('media/poster', async (params) => {
    const media = await checkMediaPath(params?.path);
    if (disposed) throw new Error('已关闭');
    const key = media.key;
    if (!posters.has(key)) {
      const task = {};
      task.promise = makePoster(media, posterDir, task).finally(() => {
        if (posters.get(key) === task) posters.delete(key);
      });
      posters.set(key, task);
    }
    return posters.get(key).promise;
  });

  ctx.handle('media/cancel', (params) => {
    const { id, subscriber } = requestKey(params);
    if (!id) return { cancelled: false };
    pending.delete(subscriber);
    leases.delete(subscriber);
    for (const job of jobs.values()) {
      if (job.users.delete(subscriber) && !job.users.size) cancelJob(job);
    }
    return { cancelled: true };
  });

  ctx.handle('media/prepare', async (params) => {
    const { mode, id, subscriber } = requestKey(params);
    // 读文件属性时也可能收到取消，旧请求回来后不能再开工。
    const ticket = pending.get(subscriber) || {};
    pending.set(subscriber, ticket);
    try {
      const media = await checkMediaPath(params?.path);
      if (disposed || pending.get(subscriber) !== ticket) return { status: 'error', error: '已取消' };
      const key = `${media.key}|${mode}|tracks-v2`;
      const failure = recall(failures, JSON.stringify([key, subscriber]));
      if (failure) return failure;
      const lite = mode === 'lite' || mode === 'tiny';
      const output = path.join(cacheDir, `${hash(key)}.mp4`);
      const done = mode !== 'alias' && usable(output);
      if (done) {
        remember(leases, subscriber, output, 512);
        const now = new Date();
        utimes(output, now, now).catch(() => {});
        return { status: 'ready', path: toSlash(output), lite, size: done.size };
      }
      const info = recall(infoCache, media.key);
      if (lite && info && !litePlan(info, mode === 'tiny')) {
        return { status: 'ready', path: toSlash(media.filePath), lite: false, size: info.size };
      }
      let job = jobs.get(key);
      if (!job) {
        if (jobs.size >= 128) throw new Error('媒体任务过多，请稍后重试');
        job = { key, output, mode: '', status: 'queued', progress: 0, error: '', urgent: true, users: new Set() };
        jobs.set(key, job);
        job.promise = prepareMedia(media, mode, job, aliasDir).then((result) => {
          if (job.cancelled) return { status: 'error', error: '已取消' };
          if (result.status === 'error') throw new Error(result.error);
          if (result.path === toSlash(output)) {
            for (const user of job.users) remember(leases, user, output, 512);
            trimFolder(cacheDir, '.mp4', CACHE_LIMIT_BYTES).catch(() => {});
          }
          return result;
        }).catch((error) => {
          const result = { status: 'error', error: String(error?.message || error).slice(0, 300) };
          for (const user of job.users) remember(failures, JSON.stringify([key, user]), result, 256);
          return result;
        }).finally(() => {
          if (jobs.get(key) === job) jobs.delete(key);
        });
      }
      if (job.users.size >= 256 && !job.users.has(subscriber)) throw new Error('观看人数过多，请稍后重试');
      job.users.add(subscriber);
      if (mode === 'alias') return job.promise;
      return { status: job.status, progress: job.progress, mode: job.mode, error: job.error };
    } catch (error) {
      return { status: 'error', error: String(error?.message || error).slice(0, 300) };
    } finally {
      if (pending.get(subscriber) === ticket) pending.delete(subscriber);
    }
  });

  const cleanup = () => {
    for (const map of [infoCache, leases, failures]) {
      for (const key of map.keys()) recall(map, key);
    }
    for (const [dir, suffix, limit] of [[cacheDir, '.mp4', CACHE_LIMIT_BYTES], [posterDir, '.jpg', POSTER_CACHE_LIMIT_BYTES]]) {
      trimFolder(dir, suffix, limit).catch(() => {});
    }
  };
  cleanup();
  const timer = setInterval(cleanup, 60000);
  timer.unref();
  return () => {
    disposed = true;
    clearInterval(timer);
    pending.clear();
    stopTools();
    try {
      stopStream();
    } finally {
      try {
        stopReview();
      } finally {
        for (const job of jobs.values()) cancelJob(job);
        for (const task of [...posters.values(), ...probes.values()]) stopTask(task);
        for (const item of [...queue, ...running]) stopTask(item.task);
        for (const map of [infoCache, posters, probes, failures, leases]) map.clear();
        nvencReady = null;
      }
    }
  };
}

async function prepareMedia(media, mode, job, aliasDir) {
  const { filePath, key } = media;
  const info = await probe(filePath, media, job);
  if (job.cancelled) throw new Error('已取消');
  if (mode === 'alias') return makeAlias(filePath, key, aliasDir, info);
  const tiny = mode === 'tiny';
  const lite = tiny || mode === 'lite';
  if (lite && !litePlan(info, tiny)) return { status: 'ready', path: toSlash(filePath), lite: false, size: info.size };
  await schedule(job, 'convert', async () => {
    job.status = 'working';
    await mkdir(path.dirname(job.output), { recursive: true });
    if (lite) await convertLite(filePath, job.output, job, info, tiny);
    else await convert(filePath, job.output, mode === 'transcode', job, info);
  });
  const size = usable(job.output)?.size;
  if (!size) throw new Error('预览文件为空');
  return { status: 'ready', path: toSlash(job.output), lite, size };
}

function litePlan(info, tiny) {
  if (!info.width || !info.height || !info.duration) return false;
  const maxHeight = tiny ? TINY_MAX_HEIGHT : LITE_MAX_HEIGHT;
  const maxKbps = tiny ? TINY_VIDEO_KBPS * 1.4 : LITE_SKIP_KBPS;
  return Math.min(info.width, info.height) > maxHeight || info.bitrate > maxKbps * 1000 || info.videoCodec !== 'h264';
}

// 给原文件起个“小名”：在插件缓存里放一个指向原文件的链接，后缀换成 CodexHost 肯给的那种。
// 一个字节都不复制、不转码，原文件也不动；起不了小名就告诉前端，让它去转码。
async function makeAlias(filePath, key, aliasDir, info) {
  const target = ALIAS_EXTENSIONS[path.extname(filePath).toLowerCase()];
  if (!target) return { status: 'error', error: '这个格式不能直接播' };
  const videoOk = !info.videoCodec || ALIAS_VIDEO_CODECS.has(info.videoCodec);
  const audioOk = !info.audioCodec || ALIAS_AUDIO_CODECS.has(info.audioCodec);
  if (!videoOk || !audioOk) return { status: 'error', error: '编码浏览器放不了，需要转码' };
  await mkdir(aliasDir, { recursive: true });
  const output = path.join(aliasDir, `${hash(key)}${target}`);
  if (!usable(output)) {
    if (await lstat(output).catch(() => null)) await rm(output, { force: true });
    // 同一个盘先用“硬链接”，跨盘再用“快捷方式”（符号链接），都不占额外空间。
    try {
      await link(filePath, output);
    } catch {
      try {
        await symlink(filePath, output, 'file');
      } catch (error) {
        return { status: 'error', error: `起小名失败：${error?.code || error}` };
      }
    }
    await trimAliases(aliasDir);
  }
  return { status: 'ready', path: toSlash(output), alias: true };
}

// 小名太多时，删掉最早起的那些。删的只是链接，原文件不受影响。
async function trimAliases(aliasDir) {
  const files = [];
  for (const name of await readdir(aliasDir).catch(() => [])) {
    const full = path.join(aliasDir, name);
    const info = await lstat(full).catch(() => null);
    if (info) files.push({ full, time: info.mtimeMs });
  }
  for (const file of files.sort((a, b) => a.time - b.time).slice(0, Math.max(0, files.length - ALIAS_LIMIT))) {
    await rm(file.full, { force: true });
  }
}

// 显卡能不能帮忙压视频，只试一次，结果记住。
function canUseNvenc() {
  if (!hasEncoder('h264_nvenc')) return Promise.resolve(false);
  const task = {};
  nvencReady ??= schedule(task, 'probe', () => runTool(task, 'ffmpeg', [
    '-hide_banner', '-nostdin', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=black:s=256x144:d=0.2',
    '-c:v', 'h264_nvenc', '-f', 'null', '-'
  ], 15000)).then(() => true, () => false);
  return nvencReady;
}

async function convertLite(filePath, output, job, info, tiny) {
  const gpu = await canUseNvenc();
  const cpuEncoder = softwareVideoEncoder();
  const soundEncoder = audioEncoder();
  if (!cpuEncoder) throw new Error('当前 FFmpeg 没有可用的 H.264 编码器，无法生成预览。请在设置中重新下载 FFmpeg。');
  if (info.audioCodec && !soundEncoder) throw new Error('当前 FFmpeg 没有可用的 AAC 编码器，无法生成预览。请在设置中重新下载 FFmpeg。');
  const maxHeight = tiny ? TINY_MAX_HEIGHT : LITE_MAX_HEIGHT;
  const scale = `scale=-2:'min(${maxHeight},ih)':flags=bicubic,format=yuv420p`;
  const portrait = info.height > info.width;
  // 竖屏视频按宽度限制，免得竖着的 1080×1920 只缩到 405×720 太糊。
  const filter = portrait ? `scale='min(${maxHeight},iw)':-2:flags=bicubic,format=yuv420p` : scale;
  const kbps = tiny ? TINY_VIDEO_KBPS : LITE_VIDEO_KBPS;
  const rate = `${kbps}k`;
  const peak = `${Math.round(kbps * 1.4)}k`;
  const buffer = `${kbps * 2}k`;
  const encode = async (useGpu) => {
    job.mode = `${tiny ? 'tiny' : 'lite'}-${useGpu ? 'gpu' : 'cpu'}`;
    const args = ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-xerror', '-i', filePath, '-map_metadata', '-1', '-sn', '-dn', '-map', `0:${info.videoIndex}`, '-vf', filter];
    if (useGpu) args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr');
    else {
      args.push('-c:v', cpuEncoder);
      if (cpuEncoder === 'libx264') args.push('-preset', 'veryfast');
    }
    args.push('-b:v', rate, '-maxrate', peak, '-bufsize', buffer);
    // 每 2 秒一个关键帧，手机拖进度条时跳得快。
    args.push('-g', String(Math.max(24, Math.round((info.frameRate || 24) * 2))));
    if (info.audioCodec) args.push('-map', `0:${info.audioIndex}`, '-c:a', soundEncoder, '-b:a', tiny ? '96k' : '128k');
    await runFfmpeg(args, output, info.duration, job);
  };
  try {
    await encode(gpu);
  } catch (error) {
    const message = error.message;
    const encoderFailed = /nvenc|nvcuda|cuda_error|no capable devices|cannot load cuda/i.test(message);
    const inputOrDiskFailed = /no space|disk full|quota|permission denied|input\/output error|invalid data|corrupt|error (?:while )?decoding|error reading|error writing/i.test(message);
    if (!gpu || job.cancelled || !encoderFailed || inputOrDiskFailed) throw error;
    job.progress = 0;
    await encode(false);
  }
}

function runTool(task, name, args, timeout, duration = 0) {
  if (task.cancelled) throw new Error('已取消');
  return new Promise((resolve, reject) => {
    const child = spawn(tool(name), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    task.child = child;
    let stdout = '';
    let stderr = '';
    let failure;
    const timer = setTimeout(() => {
      failure = new Error(`${name} 超时`);
      child.kill();
    }, timeout);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (duration) {
        const match = /out_time_us=(\d+)\r?\n/.exec(stdout);
        if (match) task.progress = Math.min(0.99, Number(match[1]) / 1e6 / duration);
        stdout = stdout.slice(-128);
      } else if (stdout.length > 1024 * 1024) {
        failure = new Error('媒体信息过长');
        child.kill();
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.on('error', (error) => {
      failure = new Error(name + ' 启动失败（' + error.code + '），请在设置中重新检查 FFmpeg。');
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      task.child = null;
      if (task.cancelled) reject(new Error('已取消'));
      else if (failure) reject(failure);
      else if (code !== 0) reject(new Error(stderr.trim() || `${name} 退出码 ${code}`));
      else resolve(stdout);
    });
  });
}

function hasEncoder(name) {
  return resolvedTools.encoderNames?.includes(name);
}

function softwareVideoEncoder() {
  return ['libx264', 'h264_mf', 'libopenh264'].find(hasEncoder) || '';
}

function audioEncoder() {
  return ['aac', 'aac_mf'].find(hasEncoder) || '';
}

async function writePreview(task, output, args, timeout, duration) {
  // 取消后立即重试时，两次写入各用自己的临时文件。
  const temp = `${output}.${randomUUID()}.part${path.extname(output)}`;
  try {
    await runTool(task, 'ffmpeg', [...args, temp], timeout, duration);
    if (task.cancelled) throw new Error('已取消');
    if (!usable(temp)) throw new Error('预览文件为空');
    await rename(temp, output);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function runFfmpeg(args, output, duration, job) {
  args.push('-movflags', '+faststart', '-progress', 'pipe:1');
  await writePreview(job, output, args, 2 * 60 * 60 * 1000, duration);
}

async function makePoster(media, posterDir, task) {
  const { filePath, key } = media;
  const info = await probe(filePath, media, task);
  if (!info.width || !info.height) return { poster: '' };
  const output = path.join(posterDir, `${hash(key + '|tracks-v2')}.jpg`);
  if (!usable(output)) {
    await schedule(task, 'poster', async () => {
      await mkdir(posterDir, { recursive: true });
      const at = Math.max(0, Math.min(1, info.duration * 0.1));
      const args = [
        '-hide_banner', '-nostdin', '-y', '-v', 'error',
        '-ss', at.toFixed(2), '-i', filePath, '-map', `0:${info.videoIndex}`,
        '-frames:v', '1', '-vf', 'scale=640:-2:flags=bicubic', '-q:v', '5'
      ];
      await writePreview(task, output, args, 20000);
    });
    trimFolder(posterDir, '.jpg', POSTER_CACHE_LIMIT_BYTES).catch(() => {});
  } else {
    const now = new Date();
    await utimes(output, now, now).catch(() => {});
  }
  const bytes = await readFile(output);
  return { poster: `data:image/jpeg;base64,${bytes.toString('base64')}`, width: info.width, height: info.height };
}

async function checkMediaPath(raw) {
  const filePath = typeof raw === 'string' ? raw.trim() : '';
  if (!filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) throw new Error('需要完整的媒体文件路径');
  if (filePath.startsWith('\\\\')) {
    throw new Error('不读取 Windows 网络共享或设备路径，请先复制到本机磁盘');
  }
  const ext = path.extname(filePath).toLowerCase();
  if (!NATIVE_EXTENSIONS.has(ext) && !CONVERT_EXTENSIONS.has(ext)) throw new Error('只读取支持的音视频格式');
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error('这个路径不是文件');
  if (!info.size) throw new Error('媒体文件为空');
  return { filePath, size: info.size, key: `${filePath}|${info.size}|${info.mtimeMs}` };
}

async function convert(filePath, output, forceTranscode, job, info) {
  const hasVideo = Boolean(info.videoCodec) && !info.attachedPicture;
  const copyVideo = !forceTranscode && COPY_VIDEO_CODECS.has(info.videoCodec);
  const copyAudio = !forceTranscode && COPY_AUDIO_CODECS.has(info.audioCodec);
  job.mode = (!hasVideo || copyVideo) && (!info.audioCodec || copyAudio) ? 'remux' : 'transcode';

  const args = ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-xerror', '-i', filePath, '-map_metadata', '-1', '-sn', '-dn'];
  const cpuEncoder = softwareVideoEncoder();
  const soundEncoder = audioEncoder();
  if (hasVideo) {
    args.push('-map', `0:${info.videoIndex}`);
    if (copyVideo) {
      args.push('-c:v', 'copy');
      if (info.videoCodec === 'hevc') args.push('-tag:v', 'hvc1');
    } else {
      // 只是预览：最宽 1920，画质够看，速度优先。
      if (!cpuEncoder) throw new Error('当前 FFmpeg 没有可用的 H.264 编码器，无法生成预览。请在设置中重新下载 FFmpeg。');
      args.push('-vf', "scale='min(1920,iw)':-2:flags=bicubic,format=yuv420p", '-c:v', cpuEncoder);
      if (cpuEncoder === 'libx264') args.push('-preset', 'veryfast', '-crf', '20');
    }
  } else {
    args.push('-vn');
  }
  if (info.audioCodec) {
    args.push('-map', `0:${info.audioIndex}`);
    if (copyAudio) args.push('-c:a', 'copy');
    else {
      if (!soundEncoder) throw new Error('当前 FFmpeg 没有可用的 AAC 编码器，无法生成预览。请在设置中重新下载 FFmpeg。');
      args.push('-c:a', soundEncoder, '-b:a', '256k');
    }
  }
  await runFfmpeg(args, output, info.duration, job);
}

async function trimFolder(dir, suffix, limit) {
  const files = [];
  for (const name of await readdir(dir).catch(() => [])) {
    if (!name.endsWith(suffix)) continue;
    const full = path.join(dir, name);
    const info = await stat(full).catch(() => null);
    if (!info?.isFile()) continue;
    if (name.includes('.part.')) {
      if (Date.now() - info.mtimeMs > 24 * 60 * 60 * 1000) await rm(full, { force: true }).catch(() => {});
      continue;
    }
    files.push({ full, size: info.size, time: info.mtimeMs });
  }
  let total = files.reduce((sum, file) => sum + file.size, 0);
  let count = files.length;
  for (const file of files.sort((a, b) => a.time - b.time)) {
    if (total <= limit && count <= 400) break;
    if ([...leases.values()].some((item) => item.value === file.full && item.expires > Date.now())) continue;
    if ([...jobs.values()].some((job) => job.output === file.full)) continue;
    if (await rm(file.full, { force: true }).then(() => true, () => false)) {
      total -= file.size;
      count -= 1;
    }
  }
}

async function probe(filePath, media, user = {}) {
  media ??= await checkMediaPath(filePath);
  const { key } = media;
  const cached = recall(infoCache, key);
  if (cached) return cached;
  let shared = probes.get(key);
  if (!shared) {
    shared = { key, users: new Set(), urgent: user.urgent };
    probes.set(key, shared);
    shared.promise = schedule(shared, 'probe', () => readMediaInfo(media, shared)).then((info) => {
      if (!shared.cancelled) remember(infoCache, key, info, 256);
      return info;
    }).finally(() => {
      if (probes.get(key) === shared) probes.delete(key);
    });
  }
  if (user.urgent) shared.urgent = true;
  shared.users.add(user);
  user.probe = shared;
  try {
    return await shared.promise;
  } finally {
    user.probe = null;
    shared.users.delete(user);
  }
}

async function readMediaInfo({ filePath, key, size }, task) {
  const stdout = await runTool(task, 'ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration,bit_rate:stream=index,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,sample_rate:stream_disposition=attached_pic,default:stream_tags=rotate:stream_side_data=rotation',
    '-of', 'json',
    filePath
  ], 8000);
  const data = JSON.parse(stdout);
  const streams = data.streams || [];
  const video = streams.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const tracks = streams.filter((stream) => stream.codec_type === 'audio');
  const audio = tracks.find((stream) => stream.disposition?.default) || tracks[0];
  if (!video && !audio) throw new Error('没有可播放的音视频轨道');
  const attachedPicture = !video && streams.some((stream) => stream.disposition?.attached_pic);
  // 手机竖着拍的视频，文件里记的是横的尺寸外加“转 90 度”，这里把长宽换回人眼看到的样子。
  const rotation = Math.abs(Number(video?.side_data_list?.find((item) => item.rotation !== undefined)?.rotation ?? video?.tags?.rotate ?? 0)) % 180;
  const turned = rotation === 90;
  return {
    version: hash(key).slice(0, 16),
    size,
    bitrate: Number(data.format?.bit_rate) || (Number(data.format?.duration) ? Math.round(size * 8 / Number(data.format.duration)) : 0),
    videoIndex: video?.index ?? null,
    audioIndex: audio?.index ?? null,
    duration: Number(data.format?.duration) || 0,
    width: attachedPicture ? 0 : (turned ? video?.height : video?.width) || 0,
    height: attachedPicture ? 0 : (turned ? video?.width : video?.height) || 0,
    frameRate: attachedPicture ? 0 : parseRate(video?.avg_frame_rate) || parseRate(video?.r_frame_rate),
    videoCodec: attachedPicture ? '' : video?.codec_name || '',
    audioCodec: audio?.codec_name || '',
    sampleRate: Number(audio?.sample_rate) || 0,
    attachedPicture
  };
}

function tool(name) {
  const file = resolvedTools[name];
  if (!file || !isFile(file)) throw new Error(missingTools);
  return file;
}

function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function parseRate(value) {
  if (!value || value === '0/0') return 0;
  const [top, bottom] = String(value).split('/').map(Number);
  return bottom ? top / bottom : top || 0;
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

function toSlash(value) {
  return value.replace(/\\/g, '/');
}

function registerSegments(ctx, { checkMediaPath, tool, hash, probe, toSlash, canUseNvenc, softwareVideoEncoder, audioEncoder }) {
  const folder = path.join(ctx.dataDir, 'segments');
  const jobs = new Map();
  const pending = [];
  const children = new Set();
  const sources = new Map();
  const rates = new Map([[360, 405], [540, 1250], [720, 2400], [1080, 4800]]);
  const diskLimit = 384 * 1024 * 1024;
  const fileLimit = 12 * 1024 * 1024;
  let closed = false;
  let running = 0;

  const files = new Map();
  let bytes = 0;
  let initialized = false;
  let gpuFailed = false;
  async function indexSegments() {
    await mkdir(folder, { recursive: true });
    const entries = [];
    for (const name of await readdir(folder)) {
      if (!/^[a-f0-9]{32}(?:\.part)?\.mp4$/.test(name)) continue;
      const file = path.join(folder, name);
      const entry = await lstat(file).catch(() => null);
      if (!entry?.isFile()) continue;
      if (name.endsWith('.part.mp4') || Date.now() - entry.mtimeMs > 86400000) {
        await rm(file, { force: true });
      } else {
        entries.push({ file, size: entry.size, mtimeMs: entry.mtimeMs });
      }
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      files.set(entry.file, { size: entry.size });
      bytes += entry.size;
    }
    initialized = true;
  }

  // 只在首次使用时读目录。之后按最近使用顺序淘汰，给两个任务留空间。
  let pruning = Promise.resolve();
  function reserveSpace() {
    const task = pruning.then(async () => {
      if (!initialized) await indexSegments();
      if (bytes <= diskLimit - 2 * fileLimit && files.size <= 510) return;
      for (const [file, { size }] of files) {
        if (jobs.has(file)) continue;
        await rm(file, { force: true });
        files.delete(file);
        bytes -= size;
        if (bytes <= diskLimit - 4 * fileLimit && files.size <= 480) return;
      }
      throw new Error('分段缓存空间不足');
    });
    pruning = task.catch(() => {});
    return task;
  }

  async function encodeSegment(source, info, start, duration, quality, output) {
    const temp = output.replace(/\.mp4$/, '.part.mp4');
    const short = Math.min(info.width, info.height);
    const factor = Math.min(1, quality / short, 1920 / Math.max(info.width, info.height));
    const width = Math.max(2, Math.round(info.width * factor / 2) * 2);
    const height = Math.max(2, Math.round(info.height * factor / 2) * 2);
    const rate = rates.get(quality);
    const audio = Boolean(info.audioCodec);
    const cpuEncoder = softwareVideoEncoder();
    const soundEncoder = audioEncoder();
    if (!cpuEncoder) throw new Error('当前 FFmpeg 没有可用的 H.264 编码器，无法生成分段预览。请在设置中重新下载 FFmpeg。');
    if (audio && !soundEncoder) throw new Error('当前 FFmpeg 没有可用的 AAC 编码器，无法生成分段预览。请在设置中重新下载 FFmpeg。');
    const args = [
      '-nostdin', '-loglevel', 'error', '-y', '-filter_threads', '2',
      '-ss', String(start), '-i', source.filePath, '-t', String(duration),
      '-map', Number.isInteger(info.videoIndex) ? '0:' + info.videoIndex : '0:V:0',
      '-vf', 'fps=30:start_time=0,tpad=stop_mode=clone:stop_duration=2,scale=' +
        width + ':' + height + ',setsar=1,format=yuv420p',
      '-threads:v', '2',
      '-profile:v', 'main', '-level:v', '4.1', '-bf', '0', '-g', '60',
      '-b:v', rate + 'k', '-maxrate', rate * 1.5 + 'k', '-bufsize', rate * 2 + 'k'
    ];
    if (audio) {
      args.push('-map', Number.isInteger(info.audioIndex) ? '0:' + info.audioIndex : '0:a:0',
        '-af', 'aresample=48000:async=1:first_pts=0,apad,atrim=end_sample=' +
          Math.round(duration * 48000) + ',asetpts=N/SR/TB',
        '-c:a', soundEncoder, '-ar', '48000', '-ac', '2', '-b:a', quality === 360 ? '72k' : '96k');
    }
    args.push('-movflags', '+delay_moov+default_base_moof+frag_keyframe', '-use_editlist', '1',
      '-avoid_negative_ts', 'disabled', '-fs', String(fileLimit), temp);
    try {
      await reserveSpace();
      if (closed) throw new Error('分段服务已关闭');
      async function encode(encoder) {
        const command = [...args.slice(0, -1), '-c:v', encoder];
        if (encoder === 'h264_nvenc') command.push('-preset', 'p3');
        else if (encoder === 'libx264') command.push('-preset', 'veryfast');
        command.push(temp);
        await new Promise((resolve, reject) => {
          const child = execFile(tool('ffmpeg'), command, {
            windowsHide: true, timeout: 30000, maxBuffer: 256 * 1024
          }, (error) => {
            children.delete(child);
            if (error) reject(new Error('分段转码失败'));
            else resolve();
          });
          children.add(child);
        });
        const data = await readFile(temp);
        const avc = data.indexOf('avcC');
        if (data.length >= fileLimit || avc < 0 || data.indexOf('moof') < 0 ||
            data.indexOf('mdat') < 0 || data.toString('hex', avc + 5, avc + 8) !== '4d4029' ||
            data.toString('hex', avc + 13, avc + 16) !== '4d4029') {
          throw new Error('分段编码不兼容');
        }
        return { size: data.length, encoder };
      }
      let result;
      if (!gpuFailed && await Promise.resolve().then(canUseNvenc).catch(() => false)) {
        if (closed) throw new Error('分段服务已关闭');
        result = await encode('h264_nvenc').catch(() => {
          gpuFailed = true;
          return null;
        });
      }
      if (closed) throw new Error('分段服务已关闭');
      if (!result) result = await encode(cpuEncoder);
      if (closed || (await checkMediaPath(source.filePath)).key !== source.key) {
        throw new Error('媒体已更换或分段服务已关闭');
      }
      await rename(temp, output);
      files.set(output, result);
      bytes += result.size;
      return result;
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  }

  function pumpSegments() {
    while (!closed && running < 2 && pending.length) {
      const job = pending.shift();
      running++;
      job.start().then(job.resolve, job.reject).finally(() => {
        jobs.delete(job.output);
        running--;
        pumpSegments();
      });
    }
  }

  ctx.handle('media/segment', async (params) => {
    const { index, quality } = params || {};
    if (!Number.isSafeInteger(index) || index < 0 || !rates.has(quality)) {
      throw new Error('分段参数无效');
    }
    const source = await checkMediaPath(params.path);
    if (closed) throw new Error('分段服务已关闭');
    if (!sources.has(source.key)) {
      const details = probe(source.filePath).catch(error => {
        sources.delete(source.key);
        throw error;
      });
      sources.set(source.key, details);
      if (sources.size > 64) sources.delete(sources.keys().next().value);
    }
    const info = await sources.get(source.key);
    const start = index * 2;
    const duration = Math.min(2, info.duration - start);
    if (closed || !info.width || !info.height || !Number.isFinite(duration) || duration <= 0) {
      throw new Error('分段位置或视频尺寸无效');
    }
    const output = path.join(folder, hash('segment-v4|' + source.key + '|' + index + '|' + quality) + '.mp4');
    if (!initialized) await reserveSpace();
    const cached = await lstat(output).catch(() => null);
    let result;
    if (cached?.isFile() && cached.size > 0 && cached.size < fileLimit) {
      const previous = files.get(output);
      let encoder = previous?.encoder;
      if (!encoder) {
        const data = await readFile(output);
        encoder = data.includes('x264') ? 'libx264' : 'h264_nvenc';
      }
      result = { size: cached.size, encoder };
      bytes += result.size - (previous?.size || 0);
      files.delete(output);
      files.set(output, result);
      const now = new Date();
      await utimes(output, now, now).catch(() => {});
    } else {
      if (closed) throw new Error('分段服务已关闭');
      if (files.has(output)) {
        bytes -= files.get(output).size;
        files.delete(output);
      }
      if (!jobs.has(output)) {
        if (pending.length >= 12) throw new Error('分段请求过多');
        const result = new Promise((resolve, reject) => {
          pending.push({ output, resolve, reject, start: () => encodeSegment(source, info, start, duration, quality, output) });
        });
        jobs.set(output, result);
        pumpSegments();
      }
      result = await jobs.get(output);
    }
    if (closed) throw new Error('分段服务已关闭');
    const codec = 'avc1.4d4029' + (info.audioCodec ? ', mp4a.40.2' : '');
    return { path: toSlash(output), start, duration, quality, ...result, codec };
  });

  return () => {
    closed = true;
    for (const job of pending.splice(0)) {
      jobs.delete(job.output);
      job.reject(new Error('分段服务已关闭'));
    }
    for (const child of children) child.kill();
    sources.clear();
  };
}

function registerReview(ctx, { checkMediaPath, tool, hash, probe }) {
  const cache = new Map();
  const pending = new Map();
  const children = new Set();
  const queue = [];
  const disposers = [];
  let running = 0;
  let bytes = 0;
  let closed = false;

  function remove(key) {
    bytes -= cache.get(key).bytes;
    cache.delete(key);
  }

  const expiry = setInterval(() => {
    for (const [key, item] of cache) {
      if (item.expires <= Date.now()) remove(key);
    }
  }, 30000);
  expiry.unref?.();

  async function runReviewTool(name, args, limit, timeout) {
    const { execFile } = await import('node:child_process');
    if (closed) throw new Error('审片工具已关闭');
    return new Promise((resolve, reject) => {
      const child = execFile(tool(name), args, {
        windowsHide: true, encoding: 'buffer', maxBuffer: limit, timeout, killSignal: 'SIGKILL'
      }, (error, stdout, stderr) => {
        children.delete(child);
        if (error) reject(new Error(child.killed ? '读取超时或数据过大' : '无法读取媒体，请检查文件和 FFmpeg'));
        else resolve({ stdout, stderr });
      });
      children.add(child);
    });
  }

  async function waveform(filePath, info) {
    if (!info.audioCodec || !info.duration || info.duration > 3600) {
      throw new Error('波形需要有声音且时长不超过一小时');
    }
    const { stdout } = await runReviewTool('ffmpeg', [
      '-v', 'error', '-nostdin', '-threads', '1', '-i', filePath, '-map',
      Number.isInteger(info.audioIndex) ? '0:' + info.audioIndex : '0:a:0',
      '-t', '3600', '-ac', '1', '-ar', '4000', '-f', 's16le', 'pipe:1'
    ], 30 * 1024 * 1024, 15000);
    const samples = Math.floor(stdout.length / 2);
    if (!samples) throw new Error('没有可用的声音');
    const levels = Array(56).fill(0);
    for (let i = 0; i < samples; i++) {
      const bucket = Math.floor(i * 56 / samples);
      levels[bucket] = Math.max(levels[bucket], Math.abs(stdout.readInt16LE(i * 2)));
    }
    const max = Math.max(1, ...levels);
    return { peaks: levels.map(value => 0.18 + 0.82 * Math.sqrt(value / max)) };
  }

  async function frameTime(filePath, time, direction, offset = 0) {
    // 从附近的关键帧开始读，按原片的显示顺序找相邻帧。
    const start = Math.max(0, time - 3) + offset;
    const { stdout } = await runReviewTool('ffprobe', [
      '-v', 'error', '-select_streams', 'V:0', '-read_intervals', start + '%' + (time + offset + 4),
      '-show_frames', '-show_format', '-show_entries', 'frame=best_effort_timestamp_time:format=start_time',
      '-of', 'json', filePath
    ], 2 * 1024 * 1024, 6000);
    const data = JSON.parse(stdout);
    const origin = Number(data.format?.start_time) || 0;
    // 有些相机把第一帧记在几秒以后，播放器仍从零开始计时。
    if (origin && !offset) return frameTime(filePath, time, direction, origin);
    const times = (data.frames || []).map(frame => Number(frame.best_effort_timestamp_time) - origin)
      .filter(value => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
    const current = times.findLastIndex(value => value <= time + 0.000001);
    const index = direction < 0 ? current - 1 : direction > 0 ? current + 1 : Math.max(0, current);
    if (times[index] === undefined) throw new Error('附近没有可用的相邻帧');
    return times[index];
  }

  async function picture(filePath, info, time, direction, thumbnail) {
    if (!info.width || !info.height || info.width * info.height > 36000000) {
      throw new Error('没有可用画面或画面尺寸过大');
    }
    const target = thumbnail ? time : await frameTime(filePath, time, direction);
    const scale = thumbnail ? 'scale=192:108:force_original_aspect_ratio=decrease,' : '';
    const { stdout, stderr } = await runReviewTool('ffmpeg', [
      '-hide_banner', '-loglevel', 'info', '-nostdin', '-threads', '1', '-filter_threads', '1',
      '-copyts', '-start_at_zero', '-ss', String(Math.max(0, target - 0.000002)), '-i', filePath,
      '-map', '0:V:0', '-vf', scale + 'settb=1/1000000,showinfo', '-frames:v', '1',
      '-fps_mode', 'passthrough', '-c:v', 'mjpeg', '-q:v', thumbnail ? '6' : '2', '-f', 'image2pipe', 'pipe:1'
    ], thumbnail ? 256 * 1024 : 8 * 1024 * 1024, 7000);
    const pts = stderr.toString().match(/showinfo[^\n]*\bn:\s*0\s+pts:\s*(-?\d+)/);
    const actual = pts ? Number(pts[1]) / 1000000 : NaN;
    if (!stdout.length || !Number.isFinite(actual) || (!thumbnail && Math.abs(actual - target) > 0.00001)) {
      throw new Error('无法核对原片帧时间');
    }
    return { time: actual, dataUrl: 'data:image/jpeg;base64,' + stdout.toString('base64') };
  }

  function pumpReview() {
    while (!closed && running < 2 && queue.length) {
      const task = queue.shift();
      running++;
      task.run().then(task.resolve, task.reject).finally(() => {
        running--;
        pending.delete(task.id);
        pumpReview();
      });
    }
  }

  async function request(kind, params) {
    if (closed) throw new Error('审片工具已关闭');
    const media = await checkMediaPath(params?.path);
    const { filePath, key } = media;
    if (closed) throw new Error('审片工具已关闭');
    const thumbnail = kind === 'thumbnail';
    const direction = kind === 'frame' ? params.direction ?? 0 : 0;
    const time = kind === 'waveform' ? 0 : params.time;
    if (![-1, 0, 1].includes(direction) || !Number.isFinite(time) || time < 0 || time > 86400) {
      throw new Error('审片时间或方向无效');
    }
    const id = hash(JSON.stringify([key, kind, time, direction]));
    const hit = cache.get(id);
    if (hit && hit.expires > Date.now()) return hit.value;
    if (hit) remove(id);
    if (pending.has(id)) return pending.get(id);
    if (queue.length >= 8) throw new Error('审片任务较多，请稍后再试');
    const run = async () => {
      const info = await probe(filePath, media);
      if (closed) throw new Error('审片工具已关闭');
      const value = kind === 'waveform'
        ? await waveform(filePath, info)
        : await picture(filePath, info, time, direction, thumbnail);
      const current = await checkMediaPath(filePath);
      if (closed || current.key !== key) {
        throw new Error('媒体已更新或审片工具已关闭');
      }
      const size = value.dataUrl?.length || 448;
      while (cache.size >= 96 || bytes + size > 16 * 1024 * 1024) remove(cache.keys().next().value);
      cache.set(id, { value, bytes: size, expires: Date.now() + 120000 });
      bytes += size;
      return value;
    };
    const promise = new Promise((resolve, reject) => {
      const task = { id, run, resolve, reject };
      if (kind === 'frame') queue.unshift(task);
      else queue.push(task);
    });
    pending.set(id, promise);
    pumpReview();
    return promise;
  }

  for (const kind of ['waveform', 'frame', 'thumbnail']) {
    const dispose = ctx.handle('media/' + kind, params => request(kind, params));
    if (typeof dispose === 'function') disposers.push(dispose);
  }
  return () => {
    if (closed) return;
    closed = true;
    clearInterval(expiry);
    for (const task of queue.splice(0)) task.reject(new Error('审片工具已关闭'));
    for (const child of children) child.kill('SIGKILL');
    pending.clear();
    cache.clear();
    for (const dispose of disposers) dispose();
  };
}
