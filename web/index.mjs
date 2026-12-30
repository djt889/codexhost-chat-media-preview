const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.ogv']);
// 新版 CodexHost 肯直接给 M4A、AAC、FLAC、OGG、OPUS，浏览器也能直接放，不用再转。
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus']);
// 浏览器能放、但 CodexHost 不按这个后缀给：后台起个换后缀的“小名”直接播，放不了再转码。
const ALIAS_EXTENSIONS = new Set(['.mkv', '.oga']);
// 下面这些 CodexHost 自带接口不肯直接给，要先让插件后台换成 MP4 再播。
// 不收 .ts，因为它更常见的是 TypeScript 代码文件。
const CONVERT_VIDEO_EXTENSIONS = new Set(['.mkv', '.avi', '.flv', '.mts', '.m2ts', '.wmv', '.mpg', '.mpeg', '.3gp', '.mxf']);
const CONVERT_AUDIO_EXTENSIONS = new Set(['.oga', '.wma', '.aif', '.aiff', '.ape', '.amr', '.caf']);
const WAVEFORM_BARS = 56;
const PLAYBACK_RATES = [0.5, 1, 1.5, 2];
// 手机、平板这类“用手指点、没有鼠标悬停”的设备。
const isTouchDevice = () => window.matchMedia?.('(hover: none) and (pointer: coarse)').matches ?? false;
// 手机上或开了省流量时，省着点用网：
const shouldSaveTraffic = () => isTouchDevice() || navigator.connection?.saveData === true;
let sharedAudioContext = null;
let activePlayback = null;
const mediaInfoCache = new Map();
// 封面图在内存里存一份，同一个视频第二次出现直接贴上去，不用再问后台。
const posterCache = new Map();
const CANDIDATE_SELECTOR = '[role="button"][title], button[title], a[href]';
const ANSWER_SELECTOR = '[data-selection-answer]';
const EXCLUDED_AREA_SELECTOR = '[data-turn-changes], [data-turn-tail]';
const PLUGIN_VERSION = '0.2.5';
// CodexHost 往页面里塞的那份插件样式表，卡片的“小房间”从这里拷样式。
const STYLE_LINK_SELECTOR = 'link[data-cx-web-ext="chat-media-preview"]';
let roomStyle = null;
// 手机上流畅版播放时，30 秒内卡住 2 次，或一次卡超过 4 秒，就自动换更省流的版本。
const STALL_WINDOW_MS = 30000;
const STALL_LONG_MS = 4000;
const slowNetwork = () => {
  const connection = navigator.connection;
  if (/(^|-)(2g|3g)$/.test(connection?.effectiveType || '')) return true;
  return typeof connection?.downlink === 'number' && connection.downlink > 0 && connection.downlink < 2.5;
};
// 相对路径补全出来的文件到底在不在：true 在，false 不在，Promise 正在问后台。
const relativeChecked = new Map();
// 卡片“寄存处”：新版 CodexHost 会把滑出屏幕的回复拆掉，滑回来再重建。
// 播放器先存在这里，滑回来直接拿回去用，不用重新加载视频。手机内存小，少存几个。
const parkedCards = new Map();
const parkLimit = () => (isTouchDevice() ? 8 : 24);
const cardStats = { built: 0, reused: 0 };
// 记住每个视频的长宽比例，下次一出现就按真实比例占好位置，不会加载完再“跳”一下。
const SIZE_STORE_KEY = 'cmp-media-sizes-v1';
const SIZE_STORE_LIMIT = 400;
let sizeStore = null;

export function activate(api) {
  const watched = new Set();
  let currentSession = api.session.getActive()?.id;
  const stopReset = api.session.onChange(() => {
    const next = api.session.getActive()?.id;
    if (currentSession === next) return;
    currentSession = next;
    resetPreviewSession();
  });
  const stats = { messages: 0, links: 0, events: 0, lastEventAt: '', mode: '' };

  // 一条回复里有哪些音视频链接，就在对应链接的段落后面挂播放器。
  // parkId 是这条回复的固定编号，有它才能在回复被拆掉又重建时认出“还是那张卡片”。
  const mountLinks = (message, mounted, parkId = '') => {
    const answer = message.element.matches?.(ANSWER_SELECTOR) ? message.element : message.element.querySelector?.(ANSWER_SELECTOR);
    if (!answer || !message.sessionId) return;
    const seen = new Map();
    // 新版 CodexHost 会告诉插件这条回复属于哪个项目文件夹，相对路径就靠它补全。
    const cwd = typeof message.cwd === 'string' ? message.cwd : '';
    for (const element of answer.querySelectorAll(CANDIDATE_SELECTOR)) {
      if (element.closest('[data-cx-web-ext-mount]') || element.closest(EXCLUDED_AREA_SELECTOR)) continue;
      const filePath = readLocalPath(element, cwd);
      const kind = filePath && fileKind(filePath);
      if (!kind) continue;
      // 相对路径常是说明文字里的示例名（比如 Outputs\xx.mp4），先让后台确认文件真在，确认了才出卡片。
      if (!readLocalPath(element, '')) {
        const record = relativeChecked.get(filePath);
        const checked = record?.until > Date.now() ? record.value : null;
        if (checked === false) continue;
        if (checked !== true) {
          const pending = checked || readMediaFile(api, filePath);
          if (!checked) {
            const entry = { until: Infinity, value: pending };
            rememberLimited(relativeChecked, filePath, entry);
            pending.then(info => {
              entry.value = Boolean(info);
              entry.until = Date.now() + (info ? 30000 : 5000);
            });
          }
          pending.then(info => {
            if (info && relativeChecked.get(filePath)?.value === true && !message.signal?.aborted && answer.isConnected) mountLinks(message, mounted, parkId);
          });
          continue;
        }
      }
      const block = element.closest('li, p, td, th, blockquote') ?? element.parentElement;
      if (!block || !answer.contains(block)) continue;
      // 同一个文件在一条回复里出现几次，就按第几次来区分，编号每次都一样。
      const occurrence = seen.get(filePath) ?? 0;
      seen.set(filePath, occurrence + 1);
      const key = `${filePath}`;
      const existing = mounted.get(block)?.get(key);
      if (existing?.container.isConnected) continue;
      existing?.dispose();
      const mountedSlot = api.dom.mount(block, 'append');
      if (!mountedSlot) continue;
      const parkKey = parkId ? `${parkId}|${filePath}|${occurrence}` : '';
      const entry = (parkKey && takeParkedCard(parkKey)) || buildCard(kind, filePath, message.sessionId, api);
      const slot = {
        container: mountedSlot.container,
        // park=true：回复只是被拆掉，卡片先寄存；否则彻底收拾干净。
        dispose: (park = false) => {
          if (park && parkKey && currentSession === message.sessionId) parkCard(parkKey, entry);
          else entry.controller.abort();
          mountedSlot.dispose();
        }
      };
      slot.container.className = 'cmp-slot';
      if (entry.card.cmpPlace) entry.card.cmpPlace(slot.container);
      else slot.container.append(entry.card);
      const blockSlots = mounted.get(block) ?? new Map();
      blockSlots.set(key, slot);
      mounted.set(block, blockSlots);
      stats.links += 1;
    }
  };

  // 事件驱动：CodexHost 在“一条回复写完”或“回复换了内容”时才通知插件，平时插件什么都不做。
  const startEventMode = () => {
    stats.mode = 'event';
    return api.conversation.observeMessages((message) => {
      stats.events += 1;
      stats.lastEventAt = new Date().toISOString();
      if (message.role !== 'assistant') return;
      const session = api.session.getActive();
      if (session?.isRemote) return;
      stats.messages += 1;
      const parkId = message.messageId || message.nodeKey ? `${message.sessionId}|${message.messageId || ''}|${message.nodeKey || ''}` : '';
      const mounted = new Map();
      watched.add(mounted);
      mountLinks(message, mounted, parkId);
      // 回复写完后，CodexHost 偶尔还会把链接换成可点击的按钮；只盯这一条回复，换了就补挂。
      // 播放器自己更新进度、换图标也会改页面，这些不算，免得白忙。
      const observer = new MutationObserver((records) => {
        const outside = records.some((record) => {
          const element = record.target.nodeType === 1 ? record.target : record.target.parentElement;
          return element && !element.closest('[data-cx-web-ext-mount]');
        });
        if (outside) mountLinks(message, mounted, parkId);
      });
      observer.observe(message.element, { childList: true, subtree: true, attributes: true, attributeFilter: ['title', 'href'] });
      return () => {
        observer.disconnect();
        for (const blockSlots of mounted.values()) for (const slot of blockSlots.values()) slot.dispose(true);
        mounted.clear();
        watched.delete(mounted);
        stats.messages = Math.max(0, stats.messages - 1);
      };
    });
  };

  // 老版本 CodexHost 没有这个事件接口时，退回 0.1.9 的做法：页面一变就整页找一遍。
  const startScanMode = () => {
    stats.mode = 'scan';
    const mounted = new Map();
    let frame = 0;
    let currentSessionId = '';
    const scan = () => {
      frame = 0;
      const session = api.session.getActive();
      if (!session || session.isBlank || session.isRemote) return;
      if (session.id !== currentSessionId) {
        currentSessionId = session.id;
        for (const blockSlots of mounted.values()) for (const slot of blockSlots.values()) slot.dispose();
        mounted.clear();
      }
      stats.events += 1;
      stats.lastEventAt = new Date().toISOString();
      for (const answer of document.querySelectorAll(`[data-cx-region="conversation"] ${ANSWER_SELECTOR}`)) {
        mountLinks({ element: answer, sessionId: session.id, signal: api.signal }, mounted);
      }
    };
    const schedule = () => {
      if (!frame && !api.signal.aborted) frame = requestAnimationFrame(scan);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['title', 'href'] });
    const stopSession = api.session.onChange(schedule);
    schedule();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      stopSession?.();
      for (const blockSlots of mounted.values()) for (const slot of blockSlots.values()) slot.dispose();
    };
  };

  const stop = typeof api.conversation?.observeMessages === 'function' ? startEventMode() : startScanMode();

  // 留一个只读的体检入口，升级后能快速知道插件还认不认得页面。
  window.__chatMediaPreviewHealth = () => ({
    version: PLUGIN_VERSION,
    mode: stats.mode,
    sessionFound: Boolean(api.session.getActive()),
    conversationFound: Boolean(document.querySelector('[data-cx-region="conversation"]')),
    answerFound: Boolean(document.querySelector(ANSWER_SELECTOR)),
    excludedAreaSelectorSupported: Boolean(document.querySelector(EXCLUDED_AREA_SELECTOR)),
    // 0.1.16 起卡片住在各自的“小房间”里，外面直接搜不到，要一间间进去数。
    cards: countInRooms('.cmp-card'),
    videos: countInRooms('.cmp-video-player'),
    audios: countInRooms('.cmp-audio-player'),
    rooms: document.querySelectorAll('.cmp-host').length,
    roomStyleRules: roomStyle?.cssRules.length ?? 0,
    built: cardStats.built,
    reused: cardStats.reused,
    parked: parkedCards.size,
    preparing: preparations.size,
    cachedPosters: posterCache.size,
    lastScan: { at: stats.lastEventAt, events: stats.events, messages: stats.messages, mounted: countInRooms('.cmp-card'), conversationFound: Boolean(document.querySelector('[data-cx-region="conversation"]')), answerFound: Boolean(document.querySelector(ANSWER_SELECTOR)) }
  });

  const dispose = () => {
    stopReset?.();
    stop?.();
    resetPreviewSession();
    for (const entry of parkedCards.values()) entry.controller.abort();
    parkedCards.clear();
    if (window.__chatMediaPreviewHealth) delete window.__chatMediaPreviewHealth;
  };
  api.signal.addEventListener('abort', dispose, { once: true });
  return dispose;
}

// 新做一张卡片。每张卡片有自己的“下班开关”：被彻底丢掉或插件关掉时，停播并收拾干净。
// 卡片放进一个“小房间”（Shadow DOM）：卡片里面怎么变，CodexHost 那几千条样式都不用跟着重算，页面就不会顿。
function buildCard(kind, filePath, sessionId, api) {
  const controller = new AbortController();
  api.signal.addEventListener('abort', () => controller.abort(), { once: true, signal: controller.signal });
  const cardApi = Object.create(api, { signal: { value: controller.signal } });
  cardStats.built += 1;
  const host = document.createElement('div');
  host.className = `cmp-host cmp-host-${kind}`;
  const room = host.attachShadow({ mode: 'open' });
  const sheet = readRoomStyle();
  if (sheet) room.adoptedStyleSheets = [sheet];
  const card = createPreview(kind, filePath, sessionId, cardApi, host);
  room.append(card);
  host.cmpPlace = card.cmpPlace;
  return { card: host, controller };
}

// 卡片都在各自的小房间里，体检时一间间进去数。
function countInRooms(selector) {
  let total = 0;
  for (const host of document.querySelectorAll('.cmp-host')) total += host.shadowRoot?.querySelectorAll(selector).length ?? 0;
  return total;
}

// 把 CodexHost 塞进页面的插件样式拷一份，所有卡片的小房间共用这一份，不重复占内存。
function readRoomStyle() {
  if (roomStyle) return roomStyle;
  if (typeof CSSStyleSheet !== 'function' || !('adoptedStyleSheets' in Document.prototype)) return null;
  roomStyle = new CSSStyleSheet();
  const fill = (text) => {
    try {
      roomStyle.replaceSync(text);
    } catch {}
  };
  const sheetText = (sheet) => {
    try {
      return [...sheet.cssRules].map((rule) => rule.cssText).join('\n');
    } catch {
      return '';
    }
  };
  const link = document.querySelector(STYLE_LINK_SELECTOR);
  let text = link?.sheet ? sheetText(link.sheet) : '';
  // 老版本可能不是用这种 link 塞的样式，就在所有样式表里找带插件名字的那份。
  if (!text) {
    for (const sheet of document.styleSheets) {
      const candidate = sheetText(sheet);
      if (candidate.includes('.cmp-card')) {
        text = candidate;
        break;
      }
    }
  }
  if (text) fill(text);
  else if (link?.href) {
    // 样式表还没下完，就自己读一份；读回来后所有小房间自动用上。
    fetch(link.href).then((response) => (response.ok ? response.text() : '')).then((value) => value && fill(value)).catch(() => {});
  }
  return roomStyle;
}

// 把卡片从页面上摘下来寄存。摘下来时浏览器会自动暂停，播放位置都还在。
function parkCard(key, entry) {
  // 正在网页内铺满播放的卡片别摘，不然看着看着画面就没了；它自己的占位块会跟着回复一起被拆掉。
  if (entry.card.dataset.pseudo !== 'true') {
    if (activePlayback && entry.card.shadowRoot?.contains(activePlayback)) selectedCancel?.();
    entry.card.remove();
  }
  // 同一个位置已经寄存了另一张卡片，先把旧的收拾掉，免得占着内存没人管。
  const previous = parkedCards.get(key);
  if (previous && previous !== entry) previous.controller.abort();
  parkedCards.delete(key);
  entry.parkedAt = Date.now();
  parkedCards.set(key, entry);
  // 寄存太多就把最早的那张彻底丢掉，省内存。
  while (parkedCards.size > parkLimit()) {
    const [oldestKey, oldest] = parkedCards.entries().next().value;
    parkedCards.delete(oldestKey);
    oldest.controller.abort();
  }
}

function takeParkedCard(key) {
  const entry = parkedCards.get(key);
  if (!entry) return null;
  parkedCards.delete(key);
  if (entry.controller.signal.aborted) return null;
  if (Date.now() - entry.parkedAt > 15000 && !entry.card.dataset.pseudo && !entry.card.shadowRoot?.contains(activePlayback)) {
    entry.controller.abort();
    return null;
  }
  cardStats.reused += 1;
  return entry;
}

function createPreview(kind, filePath, sessionId, api, host) {
  const card = document.createElement('div');
  card.className = `cmp-card cmp-${kind}-card`;
  card.tabIndex = 0;
  card.cmpHost = host;
  // 点完卡片里的按钮后把焦点还给卡片，这样空格和方向键一直归这张卡片管。
  card.addEventListener('pointerup', (event) => {
    if (!event.target.closest?.('.cmp-diagnostic')) card.focus({ preventScroll: true });
  }, { signal: api.signal });
  const diagnostic = createDiagnostic(api, kind, filePath);
  card.append(createMedia(kind, filePath, sessionId, api, card, diagnostic), diagnostic.element);
  return card;
}

function createMedia(kind, filePath, sessionId, api, card, diagnostic) {
  if (kind === 'audio') return createAudioPlayer(filePath, sessionId, api, diagnostic);
  return createVideoPlayer(filePath, sessionId, api, card, diagnostic);
}

function invokeMedia(api, method, params) {
  if (typeof api.backend?.invoke !== 'function') return Promise.reject(new Error('媒体后台不可用'));
  return Promise.resolve().then(() => api.backend.invoke(method, params));
}

function diagnosticText(kind, filePath, stages, availability) {
  // 只取文件名和已知字段。后台报错、请求地址和浏览器原始标识里都可能夹带密钥。
  const name = basename(filePath.split(/[?#]/, 1)[0]);
  const ext = extension(name);
  const safeName = false;
  const ua = navigator.userAgent || '';
  const browser = /Edg(?:A|iOS)?\//.test(ua) ? 'Edge' :
    /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' :
    /Safari/.test(ua) ? 'Safari' : '未知';
  const advice = [];
  if (stages.has('分段')) advice.push('检查分段读取和浏览器解码支持，重试兼容播放');
  if (stages.has('转码') || stages.has('封面') || stages.has('波形')) {
    advice.push('在插件设置中检查 FFmpeg 和 FFprobe，缺少工具时可选择下载，再重试');
  }
  if (stages.has('播放')) advice.push('检查原文件是否可读、网络连接和浏览器编码支持');
  return [
    '请帮我排查 CodexHost 聊天媒体预览问题',
    '插件版本：' + PLUGIN_VERSION,
    '媒体类型：' + (kind === 'audio' ? '音频' : '视频'),
    '文件名：' + (safeName ? name : '已隐藏'),
    '扩展名：' + (fileKind(name) ? ext : '未知'),
    '失败阶段：' + [...stages].join('、'),
    '浏览器：' + browser,
    '媒体工具可用性：' + availability,
    '建议：' + advice.join('。'),
  ].join('\n');
}

function createDiagnostic(api, kind, filePath) {
  const element = document.createElement('div');
  element.className = 'cmp-diagnostic';
  element.hidden = true;
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  const check = document.createElement('button');
  const copy = document.createElement('button');
  check.type = copy.type = 'button';
  check.textContent = '检查媒体工具';
  copy.textContent = '复制给 AI';
  const manual = document.createElement('textarea');
  manual.readOnly = true;
  manual.hidden = true;
  manual.setAttribute('aria-label', '手动复制排查文本');
  element.append(status, check, copy, manual);
  const stages = new Set();
  const hasBackend = typeof api.backend?.invoke === 'function';
  let availability = hasBackend ? '未检查' : '媒体后台不可用';
  check.hidden = !hasBackend;
  const { signal } = api;

  check.addEventListener('click', async () => {
    check.disabled = true;
    manual.hidden = true;
    status.textContent = '正在检查媒体工具…';
    try {
      const result = await invokeMedia(api, 'media/tools-status', { refresh: true });
      availability = typeof result?.available === 'boolean'
        ? 'FFmpeg 和 FFprobe ' + (result.available ? '可用' : '不可用')
        : '无法确认，当前后台未提供工具状态';
    } catch {
      availability = '无法确认，检查失败或后台版本较旧';
    }
    if (signal.aborted) return;
    check.disabled = false;
    status.textContent = availability;
    manual.hidden = true;
  }, { signal });

  copy.addEventListener('click', async () => {
    const text = diagnosticText(kind, filePath, stages, availability);
    copy.disabled = true;
    try {
      await navigator.clipboard.writeText(text);
      if (signal.aborted) return;
      manual.hidden = true;
      status.textContent = '已复制排查文本';
    } catch {
      if (signal.aborted) return;
      manual.value = text;
      manual.hidden = false;
      manual.select();
      status.textContent = '请手动复制下方文字';
    } finally {
      copy.disabled = false;
    }
  }, { signal });

  return {
    element,
    report(stage) {
      if (signal.aborted) return;
      stages.add(stage);
      status.textContent = [...stages].join('、') + '失败';
      manual.hidden = true;
      element.hidden = false;
    },
    clearPlayback() {
      stages.delete('播放');
      stages.delete('转码');
      stages.delete('分段');
      manual.hidden = true;
      element.hidden = !stages.size;
      status.textContent = stages.size ? [...stages].join('、') + '失败' : '';
    },
  };
}


const fileVersions = new Map();
const preparations = new Map();
let selectedCancel = null;
let playbackSerial = 0;
const requestPrefix = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);

function selectPlayback(media, cancelCallback) {
  const oldMedia = activePlayback;
  const oldCancel = selectedCancel;
  activePlayback = media;
  selectedCancel = cancelCallback;
  if (oldMedia && oldMedia !== media) {
    oldCancel?.();
    oldMedia.pause();
  }
}

function isSelectedPlayback(media) {
  return activePlayback === media;
}

function releasePlayback(media) {
  if (activePlayback !== media) return;
  activePlayback = null;
  selectedCancel = null;
}

function resetPreviewSession() {
  const stop = selectedCancel;
  const media = activePlayback;
  selectedCancel = null;
  activePlayback = null;
  stop?.();
  media?.pause();
  for (const entry of parkedCards.values()) entry.controller.abort();
  parkedCards.clear();
  for (const cache of [mediaInfoCache, posterCache, relativeChecked, fileVersions]) cache.clear();
}

function rememberLimited(cache, key, value, limit = 96) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) cache.delete(cache.keys().next().value);
  return value;
}

function readMediaInfo(api, filePath) {
  const found = mediaInfoCache.get(filePath);
  if (found && found.until > Date.now()) return found.promise;
  const entry = { until: Infinity };
  entry.promise = invokeMedia(api, 'media/info', { path: filePath }).then((info) => {
    if (mediaInfoCache.get(filePath) === entry) {
      entry.until = Date.now() + 5000;
      if (info?.version) rememberLimited(fileVersions, filePath, info.version);
    }
    return info;
  }).catch(() => {
    if (mediaInfoCache.get(filePath) === entry) mediaInfoCache.delete(filePath);
    return null;
  });
  rememberLimited(mediaInfoCache, filePath, entry);
  return entry.promise;
}

function readMediaFile(api, filePath) {
  return invokeMedia(api, 'media/file', { path: filePath }).then(result => result || null).catch(() => null);
}

async function readPoster(api, filePath) {
  const info = await readMediaInfo(api, filePath);
  if (!info || api.signal.aborted) return '';
  const key = JSON.stringify([filePath, info.version]);
  if (!posterCache.has(key)) {
    const requested = invokeMedia(api, 'media/poster', { path: filePath }).then(answer => answer?.poster || '').catch(() => {
      if (posterCache.get(key) === requested) posterCache.delete(key);
      return '';
    });
    rememberLimited(posterCache, key, requested, 32);
  }
  return posterCache.get(key);
}

function createSource(api, sessionId, filePath, options = {}) {
  const ext = extension(filePath);
  const initialMode = ALIAS_EXTENSIONS.has(ext) ? 'alias' : needsConvert(filePath) ? 'auto' : options.lite ? 'lite' : 'native';
  let mode = initialMode;
  let liteTier = slowNetwork() ? 'tiny' : 'lite';
  let liteAvailable = null;
  let actual = '';
  return {
    needsConvert: initialMode === 'auto',
    get mode() { return mode; },
    get tiny() { return liteTier === 'tiny'; },
    get liteAvailable() { return liteAvailable; },
    get actual() { return actual; },
    useTiny() {
      if (liteTier === 'tiny') return false;
      liteTier = 'tiny';
      return true;
    },
    async get(onProgress, signal) {
      signal.throwIfAborted?.();
      if (mode === 'native') {
        actual = 'native';
        return mediaUrl(sessionId, filePath);
      }
      const tier = mode === 'lite' ? liteTier : mode;
      try {
        const result = await prepareMediaResult(api, filePath, tier, onProgress, signal);
        if (signal.aborted) throw new DOMException('已取消', 'AbortError');
        if (mode === 'lite') liteAvailable = result.lite === true;
        actual = mode === 'lite' && !liteAvailable ? 'native' : tier;
        return mediaUrl(sessionId, result.path);
      } catch (error) {
        if (signal.aborted) throw error;
        if (mode === 'alias') mode = 'auto';
        else if (mode === 'lite') {
          options.onConversionFailure?.();
          mode = 'native';
          liteAvailable = false;
        } else throw error;
        return this.get(onProgress, signal);
      }
    },
    setMode(next) { mode = next; },
    retry() {
      mode = initialMode;
      actual = '';
      mediaInfoCache.delete(filePath);
    },
    fallback() {
      if (mode === 'transcode') return false;
      mode = mode === 'lite' ? 'native' : mode === 'alias' ? 'auto' : 'transcode';
      return true;
    }
  };
}

function prepareMediaResult(api, filePath, mode, onProgress, signal) {
  const key = JSON.stringify([filePath, fileVersions.get(filePath), mode]);
  const cancelled = () => new DOMException('已取消', 'AbortError');
  if (signal.aborted) return Promise.reject(cancelled());
  let task = preparations.get(key);
  if (!task) {
    const params = { path: filePath, mode, requestId: requestPrefix + '-' + (++playbackSerial) };
    task = { listeners: new Set(), params, progress: 0, stopped: false, done: false };
    preparations.set(key, task);
    task.promise = (async () => {
      const deadline = Date.now() + 30 * 60 * 1000;
      try {
        while (!task.stopped) {
          const result = await invokeMedia(api, 'media/prepare', params);
          if (task.stopped) throw cancelled();
          if (result?.status === 'ready' && result.path) return result;
          if (result?.status === 'error') throw new Error(result.error || '转换失败');
          if (!result?.status || result.status === 'ready') throw new Error('媒体后台未返回有效的播放结果');
          if (Date.now() > deadline) {
            invokeMedia(api, 'media/cancel', params).catch(() => {});
            throw new Error('准备超时，请重试');
          }
          task.progress = result?.progress || 0;
          for (const update of task.listeners) update(task.progress);
          await new Promise(resolve => { task.wake = resolve; setTimeout(resolve, 600); });
        }
        throw cancelled();
      } finally {
        task.done = true;
        if (preparations.get(key) === task) preparations.delete(key);
      }
    })();
  }
  return new Promise((resolve, reject) => {
    const update = value => onProgress?.(value);
    const detach = () => {
      task.listeners.delete(update);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      detach();
      if (!task.listeners.size && !task.done) {
        task.stopped = true;
        task.wake?.();
        if (preparations.get(key) === task) preparations.delete(key);
        invokeMedia(api, 'media/cancel', task.params).catch(() => {});
      }
      reject(cancelled());
    };
    task.listeners.add(update);
    signal.addEventListener('abort', abort, { once: true });
    task.promise.then(resolve, reject).finally(detach);
    update(task.progress);
  });
}

function createSegmentStream({ media, api, sessionId, filePath, info, signal, onStatus, onError, onQuality, onMetrics, initialTime = 0 }) {
  const duration = Number(info?.duration);
  const codec = 'avc1.4d4029' + (info?.audioCodec ? ', mp4a.40.2' : '');
  const mime = 'video/mp4; codecs="' + codec + '"';
  if (signal?.aborted || !Number.isFinite(duration) || duration <= 0 ||
      !info.width || !info.height || typeof MediaSource === 'undefined' ||
      !MediaSource.isTypeSupported?.(mime)) return null;

  const source = new MediaSource();
  const url = URL.createObjectURL(source);
  const lifetime = new AbortController();
  const events = { signal: lifetime.signal };
  const tracks = new Map();
  const levels = [360, 540, 720, 1080];
  const rates = [500000, 1350000, 2500000, 4900000];
  const short = Math.min(info.width, info.height);
  const ceiling = short > 1080 ? 3 : levels.findIndex(value => value >= short);
  let level = Math.min(ceiling, slowNetwork() || navigator.connection?.saveData ? 0 : 1);
  let firstIndex = Math.max(0, Math.min(Math.floor(initialTime / 2), Math.ceil(duration / 2) - 1));
  let buffer;
  let work;
  let frame;
  let stable = 0;
  let lastQuality;
  let status;
  let stopped = false;

  function report(message) {
    if (status === message || stopped) return;
    status = message;
    onStatus?.(message);
  }

  function destroy() {
    if (stopped) return;
    stopped = true;
    signal?.removeEventListener('abort', destroy);
    lifetime.abort();
    work?.controller.abort();
    if (frame !== undefined) media.cancelVideoFrameCallback?.(frame);
    if (buffer?.updating && source.readyState === 'open') {
      try { buffer.abort(); } catch {}
    }
    tracks.clear();
    URL.revokeObjectURL(url);
  }

  function fail(error) {
    if (stopped) return;
    destroy();
    onError?.(error);
  }

  function position() {
    return Math.max(0, Math.min(duration - 0.001, media.currentTime || 0));
  }

  function available(time) {
    const ranges = buffer.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= time + 0.001 && ranges.end(i) > time) {
        return ranges.end(i) - time;
      }
    }
    return 0;
  }

  function showQuality(time) {
    const quality = tracks.get(Math.floor(time / 2));
    if (quality && quality !== lastQuality && !stopped) {
      lastQuality = quality;
      onQuality?.(quality + 'p');
    }
  }

  function watchFrame(_, metadata) {
    showQuality(metadata.mediaTime);
    if (!stopped) frame = media.requestVideoFrameCallback(watchFrame);
  }

  function adjustSpeed(bytes, elapsed, seconds, ahead) {
    const speed = bytes * 8000 / Math.max(1, elapsed);
    const rate = bytes * 8 / seconds;
    const playback = Math.max(1, media.playbackRate || 1);
    if ((ahead < 3 && speed < rate * playback * 1.25) || elapsed > seconds * 1000 / playback) {
      stable = 0;
      while (level > 0 && rates[level] * playback > speed * 0.8) level--;
    } else if (level < ceiling && ahead >= 4 && speed > rates[level + 1] * playback * 1.5) {
      if (++stable >= 3) {
        level++;
        stable = 0;
      }
    } else {
      stable = 0;
    }
  }

  async function loadSegment(job) {
    const { index, controller } = job;
    const quality = levels[level];
    const start = index * 2;
    const timeout = setTimeout(() => {
      if (work === job) fail(new Error('分段加载超时'));
    }, 45000);
    try {
      report('准备视频片段');
      const requested = performance.now();
      const part = await invokeMedia(api, 'media/segment', { path: filePath, index, quality });
      if (work !== job || stopped) return;
      if (!part?.path || part.codec !== codec || part.start !== start ||
          part.quality !== quality || part.duration <= 0 || part.duration > 2) {
        throw new Error('视频片段信息不匹配');
      }
      report('接收视频片段');
      const begin = performance.now();
      const response = await fetch(mediaUrl(sessionId, part.path), {
        credentials: 'same-origin', signal: controller.signal
      });
      if (!response.ok) throw new Error('视频片段读取失败 ' + response.status);
      const data = await response.arrayBuffer();
      if (work !== job || stopped) return;
      if (!data.byteLength || data.byteLength !== part.size) throw new Error('视频片段不完整');
      const elapsed = performance.now() - begin;
      onMetrics?.({ prepareMs: begin - requested, speed: (data.byteLength * 0.008 / Math.max(1, elapsed)).toFixed(2), encoder: part.encoder });
      if (!job.seeking && !media.seeking && part.duration >= 1) {
        adjustSpeed(data.byteLength, elapsed, part.duration, available(position()));
      }
      if (stopped || source.readyState !== 'open') return;
      buffer.timestampOffset = start;
      // AAC 末包可能比容器标记多几个毫秒，截断窗口会丢掉整包。
      buffer.appendBuffer(data);
      tracks.set(index, Math.min(quality, Math.round(short / 2) * 2));
    } catch (error) {
      if (work === job) fail(error);
    } finally {
      clearTimeout(timeout);
      if (work === job) work = null;
    }
  }

  function pump() {
    if (stopped || !buffer || source.readyState !== 'open' || buffer.updating || work) return;
    try {
      const time = media.readyState < 1 && firstIndex > 0 ? firstIndex * 2 : position();
      const ahead = available(time);
      let index = Math.floor((time + ahead + 0.002) / 2);
      // 只在已经追加过这一段时容忍一帧误差，拖到边界前仍需取当前段。
      if (tracks.has(index) && (index + 1) * 2 - (time + ahead) <= 0.034) index++;
      const ranges = buffer.buffered;
      for (let i = 0; i < ranges.length; i++) {
        const start = ranges.start(i);
        const end = ranges.end(i);
        if (end < time - 8 || start > time + 14 || start < time - 12) {
          const limit = end < time - 8 || start > time + 14 ? end : Math.floor((time - 8) / 2) * 2;
          buffer.remove(start, limit);
          for (const key of tracks.keys()) {
            if (key * 2 >= start - 0.001 && key * 2 < limit) tracks.delete(key);
          }
          return;
        }
      }
      if (index * 2 >= duration && tracks.has(Math.ceil(duration / 2) - 1)) {
        report('');
        if (typeof source.endOfStream === 'function') source.endOfStream();
        return;
      }
      if (ahead >= (media.paused ? 2 : 8) || index * 2 >= duration) {
        report('');
        return;
      }
      if (tracks.has(index)) {
        // 片尾不足一帧时，以最后一帧的实际结束时间为准。
        if (index * 2 + 2 >= duration && ahead > 0) {
          report('');
          if (typeof source.endOfStream === 'function') source.endOfStream();
          return;
        }
        throw new Error('视频片段无法连续播放');
      }
      work = { index, controller: new AbortController(), seeking: media.seeking };
      loadSegment(work);
    } catch (error) {
      fail(error);
    }
  }

  function seek() {
    firstIndex = 0;
    stable = 0;
    if (source.readyState === 'ended' && buffer && !available(position())) {
      // 从片尾拖回未缓存的位置时，重新打开缓冲区。
      try {
        buffer.timestampOffset = 0;
      } catch (error) {
        fail(error);
        return;
      }
    }
    if (work) {
      work.seeking = true;
      if (work.index !== Math.floor(position() / 2)) {
        work.controller.abort();
        work = null;
      }
    }
    pump();
  }

  source.addEventListener('sourceopen', () => {
    if (stopped || buffer) return;
    try {
      buffer = source.addSourceBuffer(mime);
      source.duration = duration;
      buffer.addEventListener('updateend', pump, events);
      buffer.addEventListener('error', () => fail(new Error('视频片段解码失败')), events);
      media.addEventListener('timeupdate', pump, events);
      pump();
    } catch (error) {
      fail(error);
    }
  }, events);
  source.addEventListener('sourceclose', destroy, events);
  media.addEventListener('seeking', seek, events);
  media.addEventListener('waiting', pump, events);
  media.addEventListener('play', pump, events);
  if (media.requestVideoFrameCallback) {
    frame = media.requestVideoFrameCallback(watchFrame);
  } else {
    media.addEventListener('timeupdate', () => {
      if (!media.seeking && media.readyState >= 2) showQuality(media.currentTime);
    }, events);
  }
  signal?.addEventListener('abort', destroy, { once: true });
  return { url, destroy };
}

function createVideoPlayer(filePath, sessionId, api, card, diagnostic) {
  const signal = api.signal;
  // 卡片外面那层“小房间的门”。铺满屏幕时整个门一起搬，样式才不会丢。
  const host = card.cmpHost ?? card;
  const player = document.createElement('div');
  player.className = 'cmp-video-player';
  player.dataset.playing = 'false';

  const media = document.createElement('video');
  media.className = 'cmp-media';
  media.preload = 'none';
  media.playsInline = true;
  media.setAttribute('playsinline', '');
  media.setAttribute('webkit-playsinline', '');
  // 手机上默认用流畅版，大文件不用硬扛原片的码率。
  const source = createSource(api, sessionId, filePath, {
    lite: shouldSaveTraffic(),
    onConversionFailure: () => diagnostic.report('转码'),
  });

  const state = {
    wantPlaying: false,
    dragging: false,
    pseudo: false,
    playToken: 0,
    seekAfterLoad: null,
    quality: 'native',
    automatic: true
  };
  let mediaInfo = null;
  let pending = null;
  let switching = null;
  let failure = null;
  let holder = null;
  let started = false;
  let renderedPlaying = null;
  let networkRetries = 0;
  let checkedCache = false;
  let currentMode = source.mode;
  let currentUrl = '';
  let stream = null;
  let streamQuality = '';
  let streamMessage = '';
  let stats = {};
  let segmentFailed = false;

  function dropStream() {
    stream?.destroy();
    stream = null;
    streamQuality = '';
    streamMessage = '';
    stats = {};
    delete player.dataset.stream;
  }

  function recoverStream(failedStream) {
    if (!stream || stream !== failedStream || signal.aborted) return;
    segmentFailed = true;
    diagnostic.report('分段');
    const restoreTime = state.seekAfterLoad ?? (media.currentTime || lastPosition);
    const previous = switching?.previous;
    switching = null;
    dropStream();
    state.seekAfterLoad = restoreTime;
    if (previous && currentUrl && selected()) {
      restore(previous);
      if (state.wantPlaying) void start();
      return;
    }
    currentUrl = '';
    media.removeAttribute('src');
    media.load();
    if (selected() && !pending) void load({mode: source.needsConvert ? 'auto' : 'lite'});
  }

  function openStream(mode, request) {
    if (!mediaInfo || segmentFailed || !shouldSaveTraffic() || !state.automatic) return null;
    const large = mediaInfo.bitrate > (slowNetwork() ? 1000000 : 3000000);
    const special = !['h264','vp8','vp9','av1'].includes(mediaInfo.videoCodec) || mode === 'auto' || mode === 'transcode';
    if (!(large || special || request.quality) || mediaInfo.duration < 6 || mode === 'native') return null;
    let next;
    try {
      next = createSegmentStream({
        media, api, sessionId, filePath, info: mediaInfo, signal,
        initialTime: position(), onMetrics: result => { if (stream === next) stats = result; },
        onStatus: value => { if (stream === next) streamMessage = value; },
        onError: () => { if (next) queueMicrotask(() => recoverStream(next)); },
        onQuality: quality => {
          if (stream !== next) return;
          streamQuality = quality;
          player.dataset.stream = quality;
          render();
        }
      });
    } catch {
      diagnostic.report('分段');
      return null;
    }
    return next;
  }
  let lastPosition = 0;
  let frame = 0;
  let busyTimer = 0;
  let revealTimer = 0;
  let stallTimer = 0;
  let lastSeek = 0;
  let stableSince = 0;
  let lastChange = 0;
  const stallTimes = [];
  const selected = () => !signal.aborted && isSelectedPlayback(media);

  // 先按记住的比例把位置占好，加载完也不会把页面顶得一跳。
  const applyRatio = (width, height) => {
    if (!width || !height) return;
    if (card.style.getPropertyValue('--cmp-natural-width') === `${width}px` &&
        card.style.getPropertyValue('--cmp-ratio') === (width / height).toFixed(4)) return;
    card.style.setProperty('--cmp-ratio', (width / height).toFixed(4));
    card.style.setProperty('--cmp-natural-width', `${width}px`);
    card.dataset.sized = 'true';
  };
  const remembered = readRememberedSize(filePath);
  if (remembered) applyRatio(remembered[0], remembered[1]);

  const centerButton = iconButton('cmp-video-center', '播放', playIcon());
  const info = createInfoBadge();
  const status = document.createElement('div');
  status.className = 'cmp-video-status';
  status.hidden = true;
  const spinner = document.createElement('div');
  spinner.className = 'cmp-video-spinner';
  spinner.hidden = true;
  const controls = document.createElement('div');
  controls.className = 'cmp-video-controls';
  const playButton = iconButton('cmp-video-button cmp-video-play', '播放', playIcon());
  const time = document.createElement('span');
  time.className = 'cmp-video-time';
  time.textContent = '0:00 / 0:00';
  const progress = rangeInput('cmp-video-progress', '视频进度');
  const rateButton = createRateButton('cmp-video-rate');
  const qualityButton = document.createElement('button');
  qualityButton.type = 'button';
  qualityButton.className = 'cmp-video-quality';
  qualityButton.hidden = true;
  qualityButton.textContent = '流畅';
  const muteButton = iconButton('cmp-video-button cmp-video-mute', '静音', volumeIcon(false));
  const fullscreenButton = iconButton('cmp-video-button cmp-video-full', '全屏', fullscreenIcon(false));
  controls.append(playButton, time, progress, qualityButton, rateButton, muteButton, fullscreenButton);
  player.append(media, info, status, spinner, centerButton, controls);

  const retryButton = document.createElement('button');
  retryButton.type = 'button';
  retryButton.className = 'cmp-video-status';
  retryButton.textContent = '重试';
  retryButton.style.pointerEvents = 'auto';
  retryButton.style.top = 'calc(50% + 54px)';
  retryButton.hidden = true;
  player.append(retryButton);

  const duration = () => Number.isFinite(media.duration) && media.duration > 0
    ? media.duration : mediaInfo?.duration || 0;
  const position = () => state.seekAfterLoad ?? media.currentTime;
  const getQuality = () => ({ label: streamQuality || qualityLabel[state.quality] || state.quality, ...stats });
  const qualityLabel = { native: '原画', lite: '流畅', tiny: '省流', transcode: '转码' };

  function showStatus(text) {
    if (status.textContent !== text) status.textContent = text;
    if (status.hidden !== !text) status.hidden = !text;
  }

  function render() {
    const playing = String(state.wantPlaying);
    if (renderedPlaying !== playing) {
      renderedPlaying = playing;
      player.dataset.playing = playing;
      for (const button of [centerButton, playButton]) {
        button.setAttribute('aria-label', state.wantPlaying ? '暂停' : '播放');
        button.innerHTML = state.wantPlaying ? pauseIcon() : playIcon();
      }
    }
    const quality = streamQuality || qualityLabel[state.quality] || '自动';
    qualityButton.hidden = !shouldSaveTraffic() || !currentUrl || source.needsConvert ||
      !['native', 'lite'].includes(currentMode) || (source.liteAvailable === false && !stream);
    qualityButton.textContent = quality;
    qualityButton.dataset.lite = String(state.quality !== 'native');
    qualityButton.dataset.auto = String(state.automatic);
    qualityButton.title = state.automatic ? '自动画质，点击固定原画' :
      state.quality === 'native' ? '固定原画，点击换流畅' : '固定流畅，点击恢复自动';
    qualityButton.setAttribute('aria-label', `画质 ${quality}，${qualityButton.title}`);
    retryButton.hidden = !failure;
  }

  function bufferedSeconds() {
    const at = media.currentTime;
    for (let index = 0; index < media.buffered.length; index += 1) {
      if (media.buffered.start(index) <= at && media.buffered.end(index) > at) {
        return media.buffered.end(index) - at;
      }
    }
    return 0;
  }

  function update() {
    if (frame || signal.aborted) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const total = duration();
      const at = state.dragging ? Number(progress.value) / 1000 * total : position();
      const ratio = total ? Math.min(1, at / total) : 0;
      const value = String(Math.round(ratio * 1000));
      if (!state.dragging && progress.value !== value) progress.value = value;
      const label = `${formatTime(at)} / ${formatTime(total)}`;
      if (time.textContent !== label) time.textContent = label;
      const remaining = bufferedSeconds();
      const fill = `${(ratio * 100).toFixed(2)}%`;
      const end = remaining && total ? Math.min(100, (media.currentTime + remaining) / total * 100) : 0;
      const buffered = `${end.toFixed(2)}%`;
      if (progress.style.getPropertyValue('--cmp-progress') !== fill) progress.style.setProperty('--cmp-progress', fill);
      if (progress.style.getPropertyValue('--cmp-buffered') !== buffered) progress.style.setProperty('--cmp-buffered', buffered);
      if (player.dataset.busy === 'true' && !pending && !failure) {
        const phase = media.readyState < 2 && remaining > 0 ? '正在解码' : streamMessage || '等待网络';
        showStatus(`${phase} · 可播约 ${remaining.toFixed(1)} 秒`);
      }
    });
  }

  function syncBusy() {
    const busy = Boolean(pending || switching || (state.wantPlaying && (media.paused || media.readyState < 3)));
    if (!busy) {
      clearTimeout(busyTimer);
      busyTimer = 0;
      spinner.hidden = true;
      delete player.dataset.busy;
      if (!failure) showStatus('');
    } else if (!busyTimer && spinner.hidden) {
      busyTimer = setTimeout(() => {
        busyTimer = 0;
        spinner.hidden = false;
        player.dataset.busy = 'true';
        update();
      }, 220);
    }
    update();
  }

  let infoRequest;
  function loadInfo() {
    infoRequest ??= readMediaInfo(api, filePath).then((result) => {
      if (!result || signal.aborted) return;
      mediaInfo = result;
      setInfo(info, mediaInfo);
      update();
      if (!media.videoWidth && result.width && result.height) {
        applyRatio(result.width, result.height);
        rememberSize(filePath, result.width, result.height);
      }
    }).catch(() => {});
    return infoRequest;
  }

  let coverTimer = 0;
  let coverObserver;
  function scheduleCover() {
    clearTimeout(coverTimer);
    coverTimer = setTimeout(async () => {
      if (signal.aborted || started) return;
      coverObserver?.disconnect();
      void loadInfo();
      const poster = await readPoster(api, filePath).catch(() => '');
      if (signal.aborted || started || media.readyState >= 2) return;
      if (poster) media.poster = poster;
      else diagnostic.report('封面');
    }, 350);
  }
  if ('IntersectionObserver' in window) {
    coverObserver = new IntersectionObserver((entries) => {
      if (entries.at(-1)?.isIntersecting) scheduleCover();
      else clearTimeout(coverTimer);
    });
    coverObserver.observe(player);
  } else {
    scheduleCover();
  }

  // 只在用户点播、重试或手动换画质时登记，晚到的请求不能抢回播放权。
  function cancelPlayback() {
    state.wantPlaying = false;
    state.playToken += 1;
    pending?.abort();
    pending = null;
    clearTimeout(stallTimer);
    stallTimer = 0;
    stableSince = 0;
    if (switching) {
      const previous = switching.previous;
      if (stream && switching.url === stream.url) dropStream();
      switching = null;
      if (previous) restore(previous);
      else {
        media.removeAttribute('src');
        media.load();
      }
    }
    source.setMode(currentMode);
    media.pause();
    releasePlayback(media);
    render();
    syncBusy();
  }

  function select() {
    if (signal.aborted) return;
    if (!selected()) selectPlayback(media, cancelPlayback);
    started = true;
    clearTimeout(coverTimer);
    coverObserver?.disconnect();
    void loadInfo();
  }

  function seekTo(seconds) {
    if (signal.aborted || !Number.isFinite(seconds)) return;
    const target = Math.max(0, Math.min(seconds, duration() || Infinity));
    lastSeek = Date.now();
    stableSince = 0;
    stallTimes.length = 0;
    clearTimeout(stallTimer);
    stallTimer = 0;
    state.seekAfterLoad = target;
    lastPosition = target;
    if (media.readyState >= 1 && media.getAttribute('src') && !media.error) {
      try {
        media.currentTime = target;
        state.seekAfterLoad = null;
      } catch {}
    }
    update();
  }

  function fail(error, request) {
    diagnostic.report(request.stage || '播放');
    const message = error?.message || '视频打不开，请检查文件和网络';
    failure = { resume: state.wantPlaying, ...request, message };
    if (!currentUrl || media.error || !media.getAttribute('src')) state.wantPlaying = false;
    if (!state.wantPlaying) releasePlayback(media);
    render();
    syncBusy();
    showStatus(message);
  }

  async function start() {
    if (!selected() || !state.wantPlaying) return;
    const token = ++state.playToken;
    try {
      await media.play();
      if (token === state.playToken && (!selected() || !state.wantPlaying)) media.pause();
    } catch (error) {
      if (!selected() || token !== state.playToken || !state.wantPlaying || media.error) return;
      cancelPlayback();
      fail(error, { mode: currentMode });
    }
  }

  function restore(previous) {
    source.setMode(currentMode);
    state.seekAfterLoad = state.seekAfterLoad ?? previous.at;
    const rate = media.playbackRate;
    media.src = currentUrl;
    media.load();
    media.playbackRate = rate;
  }

  function finishSwitch() {
    if (!switching || !selected() || media.readyState < 2 || media.seeking) return;
    const { url, mode, quality } = switching;
    switching = null;
    currentUrl = url;
    checkedCache = false;
    currentMode = mode;
    state.quality = quality;
    lastChange = Date.now();
    stableSince = 0;
    stallTimes.length = 0;
    media.removeAttribute('poster');
    render();
    syncBusy();
    if (state.wantPlaying) void start();
    else releasePlayback(media);
  }

  async function load(request = {}) {
    if (!selected()) return;
    pending?.abort();
    const local = new AbortController();
    pending = local;
    const valid = () => selected() && pending === local && !local.signal.aborted;
    const mode = request.mode ?? currentMode;
    failure = null;
    render();
    syncBusy();
    showStatus(request.network ? '网络中断，正在重连' : '电脑准备中');
    let url;
    try {
      if (request.retry) {
        diagnostic.clearPlayback();
        await source.retry();
        if (!valid()) return;
        infoRequest = null;
        await loadInfo();
        if (!valid()) return;
      }
      source.setMode(mode);
      if (shouldSaveTraffic() && mode !== 'native') {
        await loadInfo();
        if (!valid()) return;
        if (request.retry) segmentFailed = false;
        const candidate = openStream(mode, request);
        if (candidate) {
          dropStream();
          stream = candidate;
          url = candidate.url;
          player.dataset.stream = '等待首帧';
        }
      }
      url ??= await source.get((value) => {
        if (valid()) showStatus(`电脑准备中 ${Math.round(value * 100)}%`);
      }, local.signal);
      if (!valid()) return;
      if (!url) throw new Error('找不到视频，请检查文件');
      if (request.quality && url === currentUrl) { pending = null; render(); syncBusy(); return; }
    } catch (error) {
      if (!valid()) return;
      pending = null;
      const stage = source.mode === 'native' ? '播放' : '转码';
      source.setMode(currentMode);
      fail(error, { ...request, mode, stage });
      return;
    }
    pending = null;
    const nextMode = stream && url === stream.url ? 'lite' : source.actual === 'native' ? 'native' : source.mode;
    const quality = stream && url === stream.url ? 'segment' : nextMode === 'lite' && source.liteAvailable !== false
      ? (source.tiny ? 'tiny' : 'lite') : nextMode === 'transcode' ? 'transcode' : 'native';
    // 地址到手才读位置和倍速，准备期间的拖动、调速和暂停都算数。
    const at = state.seekAfterLoad ?? (media.error ? lastPosition : media.currentTime);
    const rate = media.playbackRate;
    const previous = currentUrl && !media.error && media.getAttribute('src') && !currentUrl.startsWith('blob:') ? { at, rate } : null;
    if (stream && url !== stream.url) {
      dropStream();
      currentUrl = '';
    }
    switching = { url, mode: nextMode, quality, previous, request };
    state.seekAfterLoad = at > 0 ? at : null;
    state.playToken += 1;
    media.preload = 'auto';
    media.src = url;
    media.load();
    media.playbackRate = rate;
    showStatus('等待网络');
    syncBusy();
  }

  function retry() {
    if (!failure || signal.aborted) return;
    const request = failure;
    select();
    networkRetries = 0;
    state.wantPlaying = request.resume;
    void load({ ...request, retry: true });
  }

  function togglePlay() {
    if (state.wantPlaying) {
      cancelPlayback();
      return;
    }
    if (failure) {
      failure.resume = true;
      retry();
      return;
    }
    select();
    state.wantPlaying = true;
    render();
    syncBusy();
    if (pending || switching) return;
    if (currentUrl && !media.error && media.getAttribute('src')) void start();
    else void load();
  }

  function switchQuality(mode) {
    if (pending || switching || !currentUrl) return;
    select();
    void load({ mode, quality: true, resume: state.wantPlaying });
  }

  function stepFrame(direction) {
    if (!currentUrl || switching) return;
    cancelPlayback();
    review.step(direction);
  }

  // 全屏：先问系统要真全屏，要不到就在网页里自己铺满，手机上也一定有全屏可用。
  // 播放器住在小房间里，外面只看得到“门”，所以先问小房间自己，再看外面是不是门在全屏。
  const fullscreenElement = () => {
    const inner = player.getRootNode()?.fullscreenElement;
    if (inner) return inner;
    const outer = document.fullscreenElement || document.webkitFullscreenElement || null;
    return outer === host ? player : outer;
  };
  // 所有卡片共用一个全屏归属。只有拿到归属的卡片能动滚动和方向锁。
  const ownsFullscreen = () => createVideoPlayer.fullscreenOwner === fullscreen;
  let orientationLocked = false;
  let entering = false;
  let fullToken = 0;
  let fullscreenEvents = null;

  function syncFullscreen() {
    if (!ownsFullscreen()) return;
    const active = state.pseudo || fullscreenElement() === player;
    if (player.dataset.fullscreen === String(active)) return;
    player.dataset.fullscreen = String(active);
    fullscreenButton.setAttribute('aria-label', active ? '退出全屏' : '全屏');
    fullscreenButton.innerHTML = fullscreenIcon(active);
    if (!active) return;
    reveal();
    if (!orientationLocked && isTouchDevice() && media.videoWidth && media.videoWidth >= media.videoHeight) {
      try {
        if (globalThis.screen?.orientation?.lock) {
          orientationLocked = true;
          screen.orientation.lock('landscape')?.catch?.(() => {});
        }
      } catch {}
    }
  }

  function enterPseudo() {
    if (!ownsFullscreen() || state.pseudo || !host.isConnected) return;
    holder = document.createElement('div');
    holder.className = 'cmp-video-holder';
    holder.style.height = `${Math.round(card.getBoundingClientRect().height)}px`;
    host.replaceWith(holder);
    document.body.append(host);
    card.dataset.pseudo = 'true';
    host.dataset.pseudo = 'true';
    player.dataset.pseudo = 'true';
    state.pseudo = true;
    document.documentElement.classList.add('cmp-no-scroll');
    syncFullscreen();
    card.focus({ preventScroll: true });
  }

  function exitSystemFullscreen() {
    if (fullscreenElement() !== player) return;
    try {
      const exit = document.exitFullscreen ?? document.webkitExitFullscreen;
      return exit?.call(document)?.catch?.(() => {});
    } catch {}
  }

  function leaveFullscreen() {
    if (!ownsFullscreen()) return;
    fullscreenEvents?.abort();
    fullscreenEvents = null;
    entering = false;
    fullToken += 1;
    if (state.pseudo) {
      state.pseudo = false;
      delete card.dataset.pseudo;
      delete host.dataset.pseudo;
      delete player.dataset.pseudo;
      document.documentElement.classList.remove('cmp-no-scroll');
      if (holder?.isConnected) holder.replaceWith(host);
      else host.remove();
      holder = null;
    }
    if (orientationLocked) {
      orientationLocked = false;
      try { screen.orientation?.unlock?.(); } catch {}
    }
    player.dataset.fullscreen = 'false';
    fullscreenButton.setAttribute('aria-label', '全屏');
    fullscreenButton.innerHTML = fullscreenIcon(false);
    createVideoPlayer.fullscreenOwner = null;
    return exitSystemFullscreen();
  }

  const fullscreen = { leave: leaveFullscreen };
  async function toggleFullscreen() {
    if (ownsFullscreen()) return leaveFullscreen();
    const previous = createVideoPlayer.fullscreenOwner?.leave();
    createVideoPlayer.fullscreenOwner = fullscreen;
    entering = true;
    fullscreenEvents = new AbortController();
    listenFullscreen(fullscreenEvents.signal);
    const token = ++fullToken;
    const valid = () => ownsFullscreen() && !signal.aborted && token === fullToken;
    if (previous) await previous;
    if (!valid()) return;
    try {
      if (document.fullscreenEnabled !== false && player.requestFullscreen) {
        await player.requestFullscreen();
      } else if (player.webkitRequestFullscreen) {
        player.webkitRequestFullscreen();
        await new Promise((resolve) => setTimeout(resolve, 240));
      }
    } catch {}
    if (!valid()) {
      if (!ownsFullscreen()) exitSystemFullscreen();
      return;
    }
    entering = false;
    if (fullscreenElement() === player) syncFullscreen();
    else if (host.isConnected) enterPseudo();
    else leaveFullscreen();
  }

  function listenFullscreen(signal) {
    for (const name of ['fullscreenchange', 'webkitfullscreenchange']) {
      document.addEventListener(name, () => {
        if (!ownsFullscreen() || state.pseudo) return;
        if (fullscreenElement() === player) syncFullscreen();
        else if (!entering) leaveFullscreen();
      }, { signal });
    }
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !ownsFullscreen()) return;
      event.preventDefault();
      leaveFullscreen();
    }, { signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) leaveFullscreen();
    }, { signal });
    window.addEventListener('pagehide', leaveFullscreen, { signal });
  }

  // 手机上没有“鼠标移上去”，播放时控件会自己收起，点一下画面再叫出来。
  const controlsHidden = () => isTouchDevice() && state.wantPlaying && player.dataset.reveal !== 'true';
  function reveal() {
    player.dataset.reveal = 'true';
    clearTimeout(revealTimer);
    if (state.dragging) return;
    revealTimer = setTimeout(() => {
      delete player.dataset.reveal;
    }, 3000);
  }
  const onPictureTap = () => {
    // 手机上播放时，点画面只管“叫出/收起控件”，要暂停就点中间那个键，免得手一碰就停。
    if (state.dragging) return;
    if (isTouchDevice() && state.wantPlaying) {
      if (player.dataset.reveal === 'true') {
        clearTimeout(revealTimer);
        delete player.dataset.reveal;
      } else {
        reveal();
      }
      return;
    }
    togglePlay();
  };
  // 回复被拆掉又重建时，卡片要回到新位置。正在铺满的话只把占位块放过去，画面不动。
  card.cmpPlace = (container) => {
    if (!state.pseudo) {
      container.append(host);
      return;
    }
    holder ??= document.createElement('div');
    holder.className = 'cmp-video-holder';
    container.append(holder);
  };

  // 控件露着的时候，手指在上面点、拖都会把“自动收起”的倒计时重新算，不会点到一半消失。
  controls.addEventListener('pointerdown', () => {
    if (!controlsHidden()) reveal();
  }, { signal });

  centerButton.addEventListener('click', (event) => {
    event.stopPropagation();
    togglePlay();
  }, { signal });
  playButton.addEventListener('click', (event) => {
    event.stopPropagation();
    togglePlay();
  }, { signal });
  media.addEventListener('click', onPictureTap, { signal });
  rateButton.addEventListener('click', (event) => {
    event.stopPropagation();
    cycleRate(media, rateButton);
  }, { signal });
  muteButton.addEventListener('click', (event) => {
    event.stopPropagation();
    media.muted = !media.muted;
    muteButton.setAttribute('aria-label', media.muted ? '取消静音' : '静音');
    muteButton.innerHTML = volumeIcon(media.muted);
  }, { signal });
  fullscreenButton.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    toggleFullscreen().catch(() => {});
  }, { signal });
  retryButton.addEventListener('click', (event) => {
    event.stopPropagation();
    retry();
  }, { signal });
  qualityButton.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    reveal();
    if (pending || switching) return;
    if (state.automatic) {
      state.automatic = false;
      if (state.quality !== 'native') switchQuality('native');
    } else if (state.quality === 'native') {
      switchQuality('lite');
    } else {
      state.automatic = true;
      if (shouldSaveTraffic() && !stream && !segmentFailed) switchQuality('lite');
    }
    render();
  }, { signal });

  // 手指按住时只预览。竖向滚动、系统取消和失去焦点都还原进度。
  progress.style.touchAction = 'pan-y';
  let pointer = null;
  let cancelled = false;
  let dragEvents;
  function finishDrag(commit) {
    if (!state.dragging) return;
    dragEvents?.abort();
    dragEvents = null;
    state.dragging = false;
    pointer = null;
    cancelled = !commit;
    if (commit && duration()) seekTo(Number(progress.value) / 1000 * duration());
    if (!commit) progress.value = String(Math.round(position() / (duration() || 1) * 1000));
    reveal();
    update();
  }
  progress.addEventListener('pointerdown', (event) => {
    event.stopPropagation();
    if (pointer) return;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    dragEvents = new AbortController();
    window.addEventListener('blur', () => finishDrag(false), { signal: dragEvents.signal });
    cancelled = false;
    state.dragging = true;
    reveal();
    clearTimeout(stallTimer);
    stallTimer = 0;
    stableSince = 0;
    progress.setPointerCapture?.(event.pointerId);
  }, { signal });
  progress.addEventListener('pointermove', (event) => {
    if (!pointer || event.pointerId !== pointer.id || event.pointerType !== 'touch') return;
    const dx = Math.abs(event.clientX - pointer.x);
    const dy = Math.abs(event.clientY - pointer.y);
    if (dy > 8 && dy > dx) finishDrag(false);
  }, { signal });
  progress.addEventListener('input', () => {
    if (cancelled) return;
    state.dragging = true;
    reveal();
    update();
  }, { signal });
  progress.addEventListener('keydown', () => { cancelled = false; }, { signal });
  progress.addEventListener('change', () => {
    if (!pointer && !cancelled) finishDrag(true);
  }, { signal });
  progress.addEventListener('pointerup', (event) => {
    if (pointer && event.pointerId === pointer.id) finishDrag(true);
  }, { signal });
  for (const name of ['pointercancel', 'lostpointercapture', 'blur']) {
    progress.addEventListener(name, () => finishDrag(false), { signal });
  }
  queueMicrotask(() => {
    if (!signal.aborted) bindMediaKeys(player.closest('.cmp-card') ?? player, { togglePlay, stepFrame }, signal);
  });

  media.addEventListener('loadedmetadata', () => {
    applyRatio(media.videoWidth, media.videoHeight);
    rememberSize(filePath, media.videoWidth, media.videoHeight);
    if (state.seekAfterLoad != null) seekTo(state.seekAfterLoad);
    lastPosition = position();
    syncBusy();
  }, { signal });
  for (const name of ['loadeddata', 'canplay', 'seeked']) {
    media.addEventListener(name, () => {
      finishSwitch();
      if (media.readyState >= 2) media.removeAttribute('poster');
      syncBusy();
    }, { signal });
  }

  // 用实际新增的可播时长衡量接收速度。跳转后的缓冲不能算成网速变快。
  let sample = null;
  let receiveSpeed = 0;
  function measureSpeed(now, remaining) {
    if (!sample || sample.url !== currentUrl || sample.seek !== lastSeek) {
      sample = { url: currentUrl, seek: lastSeek, now, end: media.currentTime + remaining };
      receiveSpeed = 0;
      return;
    }
    const elapsed = (now - sample.now) / 1000;
    if (elapsed < 2) return;
    const end = media.currentTime + remaining;
    const gained = end - sample.end;
    if (gained > 0 && remaining > 0) receiveSpeed = gained / elapsed;
    else if (remaining < 3) receiveSpeed = 0;
    sample = { ...sample, now, end };
  }

  function canAdjust() {
    return !stream && selected() && state.wantPlaying && state.automatic && shouldSaveTraffic() &&
      !pending && !switching && !state.dragging && !media.seeking && !failure &&
      Date.now() - lastSeek > 3000 && ['native', 'lite'].includes(currentMode);
  }

  function downgrade() {
    clearTimeout(stallTimer);
    stallTimer = 0;
    if (!canAdjust() || bufferedSeconds() > 2) return;
    if (state.quality === 'native') { if (source.liteAvailable === false) source.useTiny(); switchQuality('lite'); }
    else if (state.quality === 'lite' && source.useTiny()) switchQuality('lite');
  }

  media.addEventListener('waiting', () => {
    syncBusy();
    stableSince = 0;
    if (!canAdjust() || media.currentTime < 0.5 || bufferedSeconds() > 2) return;
    const now = Date.now();
    while (stallTimes.length && now - stallTimes[0] > STALL_WINDOW_MS) stallTimes.shift();
    stallTimes.push(now);
    if (stallTimes.length >= 2) downgrade();
    else if (!stallTimer) stallTimer = setTimeout(downgrade, STALL_LONG_MS);
  }, { signal });
  media.addEventListener('stalled', syncBusy, { signal });
  media.addEventListener('progress', syncBusy, { signal });
  media.addEventListener('timeupdate', () => {
    syncBusy();
    if (switching || media.error || media.seeking) return;
    lastPosition = media.currentTime;
    if (!selected() || !state.wantPlaying || media.paused) return;
    const now = Date.now();
    const remaining = bufferedSeconds();
    measureSpeed(now, remaining);
    if (media.currentTime > 0 && media.readyState >= 3 && remaining > 2) networkRetries = 0;
    if (!canAdjust() || remaining < 10 || receiveSpeed < media.playbackRate * 1.5) {
      stableSince = 0;
      return;
    }
    stableSince ||= now;
    if (state.quality !== 'native' && now - stableSince >= 20000 && now - lastChange >= 30000) {
      switchQuality('native');
    }
  }, { signal });
  media.addEventListener('playing', () => {
    if (!selected() || !state.wantPlaying) {
      media.pause();
      return;
    }
    clearTimeout(stallTimer);
    stallTimer = 0;
    media.removeAttribute('poster');
    syncBusy();
  }, { signal });
  media.addEventListener('play', () => {
    if (!selected() || !state.wantPlaying) {
      media.pause();
      return;
    }
    if (!state.dragging) {
      clearTimeout(revealTimer);
      delete player.dataset.reveal;
    }
    syncBusy();
  }, { signal });
  media.addEventListener('pause', () => {
    if (!media.paused || switching || media.error || media.ended || !state.wantPlaying) return;
    cancelPlayback();
  }, { signal });
  media.addEventListener('ended', () => {
    if (selected() && media.ended) cancelPlayback();
  }, { signal });

  media.addEventListener('error', () => {
    if (!selected() || !media.getAttribute('src') || !media.error) return;
    if (stream && media.getAttribute('src') === stream.url) { recoverStream(stream); return; }
    const code = media.error.code;
    const failed = switching;
    switching = null;
    const mode = failed?.mode ?? currentMode;
    const request = { mode, ...failed?.request };
    if (failed?.previous) {
      restore(failed.previous);
      fail(new Error('画质切换失败，已恢复原画面'), request);
      if (state.wantPlaying) void start();
      return;
    }
    state.seekAfterLoad ??= media.currentTime || lastPosition;
    if (pending) return;
    if (code === 2 && networkRetries < 2 && navigator.onLine !== false) {
      networkRetries += 1;
      void load({ mode, network: true });
      return;
    }
    if (code === 3 || (code === 4 && navigator.onLine !== false)) {
      // 文件失效时先确认原片还在，避免把断网或缺文件当成编码问题。
      const local = new AbortController();
      pending = local;
      showStatus('正在检查文件');
      syncBusy();
      invokeMedia(api, 'media/info', { path: filePath }).then((result) => {
        if (!selected() || pending !== local || local.signal.aborted) return;
        pending = null;
        if (!result || result.error) {
          fail(new Error('文件已失效，请检查路径'), { mode });
          return;
        }
        // 缓存副本可能被清掉了，先让后台核对一次，仍打不开才换格式。
        if (code === 4 && mode !== 'native' && !checkedCache) {
          checkedCache = true;
          void load({ mode });
          return;
        }
        source.setMode(mode);
        if (source.fallback()) void load({ mode: source.mode });
        else fail(new Error('视频解码失败'), { mode });
      }).catch(() => {
        if (!selected() || pending !== local || local.signal.aborted) return;
        pending = null;
        fail(new Error('无法确认文件，请检查网络和路径'), { mode });
      });
      return;
    }
    fail(new Error(code === 2 ? '网络中断，请重试' : '视频加载失败，请重试'), { mode });
  }, { signal });

  const review = bindReviewTools({
    api, filePath, sessionId, media, player, progress, signal, info,
    getInfo: () => mediaInfo, seekTo, getQuality
  });

  signal.addEventListener('abort', () => {
    pending?.abort();
    pending = null;
    switching = null;
    state.playToken += 1;
    coverObserver?.disconnect();
    clearTimeout(coverTimer);
    clearTimeout(revealTimer);
    clearTimeout(busyTimer);
    clearTimeout(stallTimer);
    cancelAnimationFrame(frame);
    dragEvents?.abort();
    leaveFullscreen();
    dropStream();
    review.destroy();
    releasePlayback(media);
    media.pause();
    media.removeAttribute('src');
    media.load();
    player.remove();
  }, { once: true });
  render();
  return player;
}

function createAudioPlayer(filePath, sessionId, api, diagnostic) {
  const signal = api.signal;
  const player = document.createElement('div');
  player.className = 'cmp-audio-player';
  player.dataset.playing = 'false';

  const audio = document.createElement('audio');
  audio.preload = 'none';
  const source = createSource(api, sessionId, filePath);

  if (signal.aborted) return player;

  let attempt = null;
  let seekAfterLoad = null;
  let reconnects = 0;
  let checkedPath = false;
  let needsRetry = false;
  let dragging = false;
  let visible = false;
  let dwellTimer = 0;
  let reconnectTimer = 0;
  let mediaNode = null;
  let audioContext = null;

  const button = iconButton('cmp-audio-toggle', '播放', playIcon());
  const visual = document.createElement('div');
  visual.className = 'cmp-audio-visual';
  const canvas = document.createElement('canvas');
  canvas.className = 'cmp-audio-spectrum';
  canvas.setAttribute('aria-hidden', 'true');
  const progress = rangeInput('cmp-audio-progress', '音频进度');
  visual.append(canvas, progress);
  const time = document.createElement('span');
  time.className = 'cmp-audio-time';
  time.textContent = '0:00 / 0:00';
  const rateButton = createRateButton('cmp-audio-rate');
  const info = createInfoBadge();

  const errorBox = document.createElement('div');
  errorBox.className = 'cmp-audio-error';
  errorBox.hidden = true;
  const message = document.createElement('span');
  message.setAttribute('role', 'status');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = '重试';
  errorBox.append(message, retry);

  let audioInfo = null;
  let peaks = placeholderPeaks();
  let analyser = null;
  let frequencyData = null;
  let waveData = null;
  let pulse = 0;
  let frame = 0;
  let statusText = '';
  // 画布的大小和颜色先记下来，画的时候直接用，不用每次都让浏览器重新量一遍页面（那样很卡）。
  const context = canvas.getContext('2d');
  let canvasWidth = 0;
  let canvasHeight = 0;
  let barColor = '';
  const refreshColor = () => {
    barColor = getComputedStyle(player).color;
  };
  const duration = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (audioInfo?.duration || 0));

  // 平时画整段声音的高低；播放时换成实时频谱，像音乐软件那样跳动。
  const draw = () => {
    if (!visible || document.hidden || signal.aborted || !canvasWidth || !canvas.isConnected || !context) return;
    const scale = window.devicePixelRatio || 1;
    const width = canvasWidth;
    const height = canvasHeight;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    context.clearRect(0, 0, width, height);
    const total = duration();
    const shown = dragging ? Number(progress.value) / 1000 : (total ? position() / total : 0);
    const gap = Math.min(2 * scale, width / WAVEFORM_BARS * 0.4);
    const barWidth = (width - gap * (WAVEFORM_BARS - 1)) / WAVEFORM_BARS;
    const live = analyser && !audio.paused && attempt;
    let level = 0;
    if (live) {
      analyser.getByteFrequencyData(frequencyData);
      analyser.getByteTimeDomainData(waveData);
      let sum = 0;
      for (const value of waveData) {
        const centered = (value - 128) / 128;
        sum += centered * centered;
      }
      level = Math.min(1, Math.sqrt(sum / waveData.length) * 3.2);
      pulse += 0.12 + level * 0.18;
    }
    for (let index = 0; index < WAVEFORM_BARS; index += 1) {
      const band = live ? frequencyBand(frequencyData, index, audioContext.sampleRate) : 0;
      const ripple = 0.5 + Math.sin(pulse + index * 0.48) * 0.28 + Math.sin(pulse * 0.63 - index * 0.21) * 0.22;
      const groove = level * ripple * (0.55 + peaks[index] * 0.45);
      const amount = Math.max(0.12, Math.min(1, live ? peaks[index] * 0.2 + groove * 0.72 + band * 0.62 : peaks[index]));
      const barHeight = Math.max(3 * scale, amount * height);
      const x = index * (barWidth + gap);
      const y = (height - barHeight) / 2;
      context.globalAlpha = index / WAVEFORM_BARS <= shown ? 0.82 : 0.2;
      context.fillStyle = barColor;
      roundedBar(context, x, y, barWidth, barHeight, Math.min(barWidth / 2, 2 * scale));
    }
    context.globalAlpha = 1;
  };
  const position = () => seekAfterLoad ?? audio.currentTime;
  const update = () => {
    const total = duration();
    const at = dragging ? Number(progress.value) / 1000 * total : position();
    const label = statusText || `${formatTime(at)} / ${formatTime(total)}`;
    if (time.textContent !== label) time.textContent = label;
    if (!dragging) progress.value = String(Math.round((total ? at / total : 0) * 1000));
    draw();
  };
  const animate = () => {
    frame = 0;
    if (!visible || document.hidden || !canvasWidth || !canvas.isConnected || signal.aborted || !attempt || audio.paused || !analyser) return;
    draw();
    frame = requestAnimationFrame(animate);
  };
  const render = () => {
    const playing = Boolean(attempt);
    if (player.dataset.playing !== String(playing)) {
      player.dataset.playing = String(playing);
      button.setAttribute('aria-label', playing ? '暂停' : '播放');
      button.innerHTML = playing ? pauseIcon() : playIcon();
    }
    player.dataset.busy = String(playing && audio.paused);
    cancelAnimationFrame(frame);
    frame = 0;
    update();
    if (visible && canvasWidth && canvas.isConnected && playing && !audio.paused && analyser) {
      frame = requestAnimationFrame(animate);
    }
  };

  // 点击时就唤醒声音。频谱接不上时，仍然让音频自己出声。
  const connectAnalyser = () => {
    let next;
    try {
      sharedAudioContext ??= new AudioContext();
      audioContext = sharedAudioContext;
      if (audioContext.state !== 'running') {
        const request = attempt;
        audioContext.resume().then(() => {
          if (selected(request) && audioContext.state === 'running') {
            connectAnalyser();
            render();
          }
        }).catch(() => {});
        return;
      }
      if (mediaNode) return;
      next = audioContext.createAnalyser();
      next.fftSize = 256;
      next.smoothingTimeConstant = 0.72;
      next.connect(audioContext.destination);
      mediaNode = audioContext.createMediaElementSource(audio);
      mediaNode.connect(next);
      analyser = next;
      frequencyData = new Uint8Array(analyser.frequencyBinCount);
      waveData = new Uint8Array(analyser.fftSize);
    } catch {
      next?.disconnect();
      analyser = null;
      if (mediaNode) mediaNode.connect(audioContext.destination);
    }
  };

  // 每次点播都有自己的取消信号。旧请求再晚回来也不能抢走声音。
  const selected = (request) => request === attempt && !request.signal.aborted &&
    !signal.aborted && isSelectedPlayback(audio);
  const stop = () => {
    const previous = attempt;
    attempt = null;
    previous?.abort();
    clearTimeout(reconnectTimer);
    statusText = '';
    audio.pause();
    releasePlayback(audio);
    render();
  };
  const fail = (error, stage = '播放') => {
    diagnostic.report(stage);
    needsRetry = true;
    message.textContent = error?.message || '音频暂时无法播放';
    errorBox.hidden = false;
    stop();
  };
  const play = async (request) => {
    if (!selected(request)) return;
    try {
      await audio.play();
      if (!selected(request)) return;
      render();
    } catch (error) {
      if (!selected(request) || audio.error) return;
      fail(error);
    }
  };

  const load = async (request, retrySource = false) => {
    if (!selected(request)) return;
    statusText = '准备中';
    render();
    try {
      if (retrySource) {
        diagnostic.clearPlayback();
        await source.retry();
        if (!selected(request)) return;
      }
      const url = await source.get((value) => {
        if (!selected(request)) return;
        statusText = `转换中 ${Math.round(value * 100)}%`;
        update();
      }, request.signal);
      if (!selected(request)) return;
      if (!url) throw new Error('音频地址为空');
      statusText = '';
      const rate = audio.playbackRate;
      audio.preload = 'metadata';
      audio.src = url;
      audio.load();
      audio.playbackRate = rate;
      void play(request);
    } catch (error) {
      if (selected(request)) fail(error, source.mode === 'native' ? '播放' : '转码');
    }
  };
  const begin = () => {
    if (signal.aborted || attempt) return;
    const request = new AbortController();
    attempt = request;
    selectPlayback(audio, stop);
    if (!selected(request)) return;
    reconnects = 0;
    checkedPath = false;
    errorBox.hidden = true;
    connectAnalyser();
    render();
    const retrySource = needsRetry;
    needsRetry = false;
    if (retrySource || !audio.getAttribute('src') || audio.error) void load(request, retrySource);
    else void play(request);
  };
  const togglePlay = () => {
    if (attempt) stop();
    else begin();
  };
  const recover = async () => {
    const code = audio.error?.code;
    const previous = attempt;
    if (!code || !previous || !selected(previous)) return;
    // 先记住最后一次拖动的位置，再让旧地址的播放结果失效。
    seekAfterLoad ??= audio.currentTime;
    const request = new AbortController();
    attempt = request;
    previous.abort();
    audio.removeAttribute('src');
    audio.load();
    if (code === 2 || navigator.onLine === false) {
      if (reconnects >= 2) {
        fail(new Error('网络连接中断，请恢复网络后重试'));
        return;
      }
      statusText = '正在重连';
      render();
      reconnectTimer = setTimeout(() => {
        if (selected(request)) void load(request);
      }, 600 * ++reconnects);
      return;
    }
    if (code === 3 || (code === 4 && !checkedPath)) {
      if (code === 4) checkedPath = true;
      statusText = '检查文件';
      render();
      try {
        // 绕过旧的时长记录，重新确认原文件。取地址时再核对缓存副本。
        const info = await invokeMedia(api, 'media/info', { path: filePath });
        if (!selected(request)) return;
        if (!info || info.error) throw new Error('文件已失效，请检查路径');
        if (code === 3 && !source.fallback()) throw new Error('音频解码失败');
        void load(request);
      } catch (error) {
        if (selected(request)) fail(error);
      }
      return;
    }
    fail(new Error(code === 3 ? '音频解码失败' : '音频无法打开，请检查文件或网络'));
  };

  const seekTo = (target) => {
    const total = duration();
    if (!total) return;
    const value = Math.max(0, Math.min(total - 0.05, target));
    if (audio.readyState < 1 || !audio.getAttribute('src')) {
      seekAfterLoad = value;
      return;
    }
    try {
      audio.currentTime = value;
      seekAfterLoad = null;
    } catch {
      seekAfterLoad = value;
    }
  };
  const seekBy = (direction) => {
    seekTo(position() + direction * 5);
    update();
  };

  button.addEventListener('click', (event) => {
    event.stopPropagation();
    togglePlay();
  }, { signal });
  rateButton.addEventListener('click', (event) => {
    event.stopPropagation();
    cycleRate(audio, rateButton);
  }, { signal });
  retry.addEventListener('click', (event) => {
    event.stopPropagation();
    begin();
  }, { signal });

  // 拖动只预览，松手才跳。键盘调整直接生效，系统取消触摸时回到原位置。
  const commitSeek = () => {
    dragging = false;
    seekTo(Number(progress.value) / 1000 * duration());
    update();
  };
  progress.addEventListener('pointerdown', () => {
    dragging = true;
  }, { signal });
  progress.addEventListener('input', () => {
    if (dragging) update();
    else commitSeek();
  }, { signal });
  progress.addEventListener('pointerup', () => {
    if (dragging) commitSeek();
  }, { signal });
  progress.addEventListener('pointercancel', () => {
    dragging = false;
    update();
  }, { signal });

  audio.addEventListener('loadedmetadata', () => {
    if (seekAfterLoad != null) seekTo(seekAfterLoad);
    update();
  }, { signal });
  audio.addEventListener('timeupdate', update, { signal });
  audio.addEventListener('waiting', render, { signal });
  audio.addEventListener('playing', () => {
    if (!attempt || !selected(attempt)) {
      audio.pause();
      return;
    }
    connectAnalyser();
    render();
  }, { signal });
  audio.addEventListener('pause', () => {
    if (attempt && audio.paused && !audio.error && !audio.ended && audio.readyState >= 1 && !statusText) stop();
  }, { signal });
  audio.addEventListener('ended', () => {
    if (!audio.ended) return;
    seekAfterLoad = null;
    stop();
  }, { signal });
  audio.addEventListener('error', recover, { signal });

  // 画布大小变了（包括第一次出现）才重新量一次，顺便记下当前颜色。
  let resizeFrame = 0;
  const resizeObserver = new ResizeObserver(([entry]) => {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => resizeCanvas(entry));
  });
  function resizeCanvas(entry) {
    const scale = window.devicePixelRatio || 1;
    const width = Math.round(entry.contentRect.width * scale);
    const height = Math.round(entry.contentRect.height * scale);
    if (!width || !height) {
      canvasWidth = 0;
      render();
      return;
    }
    canvasWidth = width;
    canvasHeight = height;
    refreshColor();
    render();
  }
  resizeObserver.observe(canvas);
  // 换了深浅色主题时，鼠标一移上来就跟着换颜色。
  player.addEventListener('pointerenter', () => {
    refreshColor();
    draw();
  }, { signal });
  // 快速划过只画占位。停下来才问电脑要时长和波形，始终等点播才取播放地址。
  let preview = null;
  let previewReady = false;
  const updateVisibility = (inView) => {
    visible = inView && !document.hidden;
    clearTimeout(dwellTimer);
    if (!visible) {
      preview?.abort();
      preview = null;
    } else if (!preview && !previewReady) {
      dwellTimer = setTimeout(() => {
        if (!visible || signal.aborted || !canvas.isConnected) return;
        preview = new AbortController();
        const local = preview.signal;
        readMediaInfo(api, filePath).then((nextInfo) => {
          if (!nextInfo || local.aborted) return;
          audioInfo = nextInfo;
          setInfo(info, nextInfo);
          update();
        });
        loadWaveform(api, filePath, local).then((nextPeaks) => {
          if (local.aborted) return;
          previewReady = true;
          if (nextPeaks) peaks = nextPeaks;
          else diagnostic.report('波形');
          draw();
        });
      }, 300);
    }
    render();
  };
  let inView = !('IntersectionObserver' in window);
  const observer = inView ? null : new IntersectionObserver((entries) => {
    inView = entries[entries.length - 1].isIntersecting;
    updateVisibility(inView);
  });
  observer?.observe(canvas);
  document.addEventListener('visibilitychange', () => updateVisibility(inView), { signal });
  if (inView) updateVisibility(true);
  signal.addEventListener('abort', () => {
    stop();
    clearTimeout(dwellTimer);
    preview?.abort();
    observer?.disconnect();
    resizeObserver.disconnect();
    cancelAnimationFrame(resizeFrame);
    mediaNode?.disconnect();
    analyser?.disconnect();
    mediaNode = null;
    analyser = null;
    audio.removeAttribute('src');
    audio.load();
  }, { once: true });
  queueMicrotask(() => {
    if (!signal.aborted) bindMediaKeys(player.closest('.cmp-card') ?? player, { togglePlay, stepFrame: seekBy }, signal);
  });

  player.append(audio, button, visual, time, rateButton, info, errorBox);
  return player;
}

// 只取 56 个数字。拿不到时继续用占位波形和实时频谱，不再下载整段声音。
async function loadWaveform(api, filePath, signal) {
  if (signal.aborted) return null;
  try {
    const result = await invokeMedia(api, 'media/waveform', { path: filePath });
    const peaks = result?.peaks;
    if (signal.aborted || !Array.isArray(peaks) || peaks.length !== WAVEFORM_BARS) return null;
    return peaks.every((value) => Number.isFinite(value) && value >= 0.18 && value <= 1) ? peaks : null;
  } catch {
    return null;
  }
}

function bindReviewTools({ api, filePath, sessionId, media, player, progress, signal, info, getInfo, seekTo, getQuality }) {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const prefix = 'cmp.review.';
  const storageKey = prefix + 'positions';
  const preferencesKey = prefix + 'preferences';
  const read = key => {
    try { return JSON.parse(localStorage.getItem(key)) || {}; }
    catch { return {}; }
  };
  const write = (key, value) => {
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch { return false; }
    return true;
  };
  const settings = () => read(preferencesKey);
  const duration = () => getInfo()?.duration || media.duration || 0;
  const version = () => String(getInfo()?.version ?? '');
  const listen = (element, name, action) => element.addEventListener(name, action, options);
  const create = (tag, className, text = '') => {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  };
  const button = (label, action) => {
    const node = create('button', '', label);
    node.type = 'button';
    listen(node, 'click', action);
    return node;
  };

  const panel = create('div', 'cmp-review-panel');
  const image = create('img', 'cmp-review-image');
  const thumbnail = create('img', 'cmp-review-thumbnail');
  const caption = create('div', 'cmp-review-caption');
  const details = create('div', 'cmp-review-details');
  const report = create('pre', 'cmp-review-report');
  const actions = create('div', 'cmp-review-actions');
  const controls = create('div', 'cmp-review-actions');
  const original = button('原片帧', () => inspect(0));
  const previous = button('上一帧', () => inspect(-1));
  const next = button('下一帧', () => inspect(1));
  const diagnostics = button('诊断', toggleReport);
  const close = button('关闭', closePanel);
  const showThumbs = button('缩略图', () => toggleSetting('thumbnails'));
  const resume = button('续播', () => toggleSetting('resume'));
  const clear = button('清除记录', () => {
    if (write(storageKey, {})) details.textContent = '已清除续播记录';
  });
  const copy = button('复制诊断', async () => {
    try {
      await navigator.clipboard.writeText(report.textContent);
      copy.textContent = '已复制';
    } catch {
      copy.textContent = '请手动复制';
    }
  });
  actions.append(original, previous, next, diagnostics, close);
  controls.append(showThumbs, resume, clear, copy);
  panel.append(actions, details, caption, report, controls);
  panel.hidden = image.hidden = thumbnail.hidden = report.hidden = copy.hidden = true;
  image.alt = '原片画面';
  thumbnail.alt = '';
  player.append(image, thumbnail, panel);
  const attributes = ['role', 'tabindex', 'title', 'aria-expanded'];
  const initial = attributes.map(name => info.getAttribute(name));
  info.setAttribute('role', 'button');
  info.tabIndex = 0;
  info.title = '审片与设置';
  info.setAttribute('aria-expanded', 'false');

  let frameId = 0;
  let thumbId = 0;
  let thumbTimer;
  let selected;
  let pointer;
  let touched = false;
  let resumed = false;
  let lastSave = 0;
  let lastPosition = 0;
  let savedVersion = '';
  let reviewTarget;
  let stepping = false;
  let queuedStep = 0;
  const deadlines = new Set();

  function clearFrame() {
    frameId++;
    queuedStep = 0;
    stepping = false;
    selected = reviewTarget = undefined;
    image.hidden = true;
    image.removeAttribute('src');
    caption.textContent = '';
  }

  function clearThumbnail() {
    thumbId++;
    clearTimeout(thumbTimer);
    thumbnail.hidden = true;
    thumbnail.removeAttribute('src');
  }

  function closePanel() {
    clearFrame();
    panel.hidden = report.hidden = copy.hidden = true;
    info.setAttribute('aria-expanded', 'false');
    clearInterval(reportTimer);
  }

  function refreshSettings() {
    const config = settings();
    showThumbs.textContent = '缩略图 ' + (config.thumbnails === false ? '关' : '开');
    resume.textContent = '续播 ' + (config.resume === false ? '关' : '开');
  }

  function toggleSetting(name) {
    const config = settings();
    config[name] = config[name] === false;
    if (!write(preferencesKey, config)) {
      details.textContent = '无法保存设置';
      return;
    }
    if (config.thumbnails === false) clearThumbnail();
    refreshSettings();
  }

  function openPanel() {
    panel.hidden = false;
    info.setAttribute('aria-expanded', 'true');
    const metadata = getInfo() || {};
    const size = metadata.size ? (metadata.size / 1048576).toFixed(1) + ' MB' : '';
    const rate = metadata.bitrate ? (metadata.bitrate / 1000000).toFixed(2) + ' Mbps' : '';
    details.textContent = [info.textContent, size, rate].filter(Boolean).join(' · ');
    original.disabled = previous.disabled = next.disabled = !media.paused;
    refreshSettings();
  }

  function togglePanel(event) {
    event.stopPropagation();
    if (panel.hidden) openPanel();
    else closePanel();
  }
  listen(info, 'click', togglePanel);
  listen(info, 'keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      togglePanel(event);
    }
  });
  for (const node of [info, panel]) {
    for (const type of ['pointerdown', 'pointerup', 'click', 'keydown']) {
      listen(node, type, event => event.stopPropagation());
    }
  }

  async function requestPicture(kind, time, direction = 0) {
    const deadline = {};
    deadlines.add(deadline);
    try {
      return await Promise.race([
        invokeMedia(api, 'media/' + kind, { path: filePath, time, direction }),
        new Promise((_, reject) => {
          deadline.reject = reject;
          deadline.timer = setTimeout(() => reject(new Error('读取超时')), kind === 'frame' ? 16000 : 8000);
        })
      ]);
    } finally {
      clearTimeout(deadline.timer);
      deadlines.delete(deadline);
    }
  }

  async function inspect(direction) {
    if (!media.paused || controller.signal.aborted) return;
    if (stepping && direction) {
      queuedStep = Math.max(-12, Math.min(12, queuedStep + direction));
      return;
    }
    if (panel.hidden) openPanel();
    const time = selected ?? media.currentTime;
    const id = ++frameId;
    const sourceVersion = version();
    stepping = true;
    caption.textContent = '读取原片…';
    try {
      const result = await requestPicture('frame', time, direction);
      if (id !== frameId || !media.paused) return;
      if (sourceVersion !== version()) return clearFrame();
      selected = result.time;
      image.src = result.dataUrl;
      image.hidden = false;
      caption.textContent = '原片 JPEG · ' + result.time.toFixed(6) + ' 秒 · 仅供审片';
      if (direction) {
        touched = true;
        reviewTarget = result.time;
        seekTo(result.time);
      }
    } catch {
      if (id === frameId) caption.textContent = '无法读取该帧，请检查片头、片尾或解码工具';
    } finally {
      if (id === frameId) {
        stepping = false;
        if (queuedStep) {
          const nextDirection = Math.sign(queuedStep);
          queuedStep -= nextDirection;
          inspect(nextDirection);
        }
      }
    }
  }

  function step(direction) {
    if (controller.signal.aborted || ![-1, 1].includes(direction)) return;
    media.pause();
    touched = true;
    if (!panel.hidden && (selected !== undefined || stepping)) return inspect(direction);
    const rate = getInfo()?.frameRate || 30;
    seekTo(Math.max(0, Math.min(duration() || Infinity, media.currentTime + direction / rate)));
  }

  listen(progress, 'pointerdown', event => {
    if (pointer) return;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    touched = true;
    closePanel();
  });
  function finishDrag(event) {
    if (event?.pointerId !== undefined && event.pointerId !== pointer?.id) return;
    pointer = undefined;
    clearThumbnail();
  }
  listen(progress, 'pointermove', event => {
    if (!pointer || event.pointerId !== pointer.id || event.pointerType !== 'touch') return;
    const dx = Math.abs(event.clientX - pointer.x);
    const dy = Math.abs(event.clientY - pointer.y);
    if (dy > 8 && dy > dx) finishDrag(event);
  });
  listen(progress, 'input', () => {
    touched = true;
    closePanel();
    clearThumbnail();
    const total = duration();
    if (!pointer || !total || settings().thumbnails === false) return;
    const ratio = Number(progress.value) / Number(progress.max || 1000);
    const time = Math.max(0, Math.min(total - 0.05, ratio * total));
    const id = thumbId;
    const sourceVersion = version();
    thumbTimer = setTimeout(async () => {
      try {
        const result = await requestPicture('thumbnail', time);
        if (id !== thumbId || sourceVersion !== version() || settings().thumbnails === false) return;
        const track = progress.getBoundingClientRect();
        const box = player.getBoundingClientRect();
        thumbnail.style.left = (track.left - box.left + track.width * ratio) + 'px';
        thumbnail.src = result.dataUrl;
        thumbnail.hidden = false;
      } catch {
        if (id === thumbId) clearThumbnail();
      }
    }, 180);
  });
  for (const type of ['pointerup', 'pointercancel', 'blur', 'lostpointercapture']) {
    listen(progress, type, finishDrag);
  }
  listen(window, 'blur', finishDrag);
  listen(media, 'seeking', () => {
    if (reviewTarget !== undefined && Math.abs(media.currentTime - reviewTarget) < 0.001) return;
    clearFrame();
    touched = true;
  });
  listen(media, 'emptied', clearFrame);
  listen(media, 'play', () => {
    clearFrame();
    if (report.hidden) closePanel();
    else original.disabled = previous.disabled = next.disabled = true;
  });
  listen(media, 'pause', () => {
    original.disabled = previous.disabled = next.disabled = false;
  });

  // 同一路径换片时用新版本覆盖旧记录，播放器只在第一次播放时恢复位置。
  function savePosition(ended = false) {
    const currentVersion = version();
    if (!currentVersion || duration() < 60 || settings().resume === false) return;
    const time = media.currentTime;
    if (!ended && (!resumed || !Number.isFinite(time) || (time === lastPosition && savedVersion === currentVersion))) return;
    const entries = read(storageKey);
    delete entries[filePath];
    if (!ended && time >= 5 && time < duration() - 5) entries[filePath] = { version: currentVersion, time };
    write(storageKey, Object.fromEntries(Object.entries(entries).slice(-80)));
    lastPosition = time;
    savedVersion = currentVersion;
    lastSave = Date.now();
  }

  function restorePosition() {
    if (resumed || !version() || !duration()) return;
    resumed = true;
    if (duration() < 60 || settings().resume === false) return;
    const entry = read(storageKey)[filePath];
    if (!entry) return;
    if (entry.version !== version()) return savePosition(true);
    if (!touched && media.currentTime < 0.5 && entry.time >= 5 && entry.time < duration() - 5) {
      seekTo(entry.time);
    }
  }
  listen(media, 'play', restorePosition);
  listen(media, 'timeupdate', () => {
    if (!media.paused && !resumed) restorePosition();
    if (!media.paused && Date.now() - lastSave >= 5000) savePosition();
  });
  listen(media, 'pause', () => savePosition());
  listen(media, 'seeked', () => savePosition());
  listen(media, 'ended', () => savePosition(true));

  let clickAt;
  let firstFrameMs;
  let callbackId;
  let stalledAt;
  let stalls = 0;
  let stalledMs = 0;
  let reportTimer;
  const start = performance.now();
  player.addEventListener('click', event => {
    if (!media.paused || !event.target.closest('.cmp-video-center, .cmp-video-play, video')) return;
    clickAt = performance.now();
    firstFrameMs = undefined;
  }, { ...options, capture: true });
  function firstFrame() {
    if (clickAt !== undefined && !media.paused) firstFrameMs = Math.round(performance.now() - clickAt);
    clickAt = undefined;
    callbackId = undefined;
  }
  listen(media, 'play', () => {
    if (clickAt === undefined || !media.requestVideoFrameCallback) return;
    if (callbackId !== undefined) media.cancelVideoFrameCallback?.(callbackId);
    callbackId = media.requestVideoFrameCallback(firstFrame);
  });
  listen(media, 'waiting', () => {
    if (!media.paused && !media.seeking && stalledAt === undefined) {
      stalls++;
      stalledAt = performance.now();
    }
  });
  for (const type of ['playing', 'pause', 'seeking', 'ended', 'emptied']) {
    listen(media, type, () => {
      if (stalledAt !== undefined) stalledMs += performance.now() - stalledAt;
      stalledAt = undefined;
    });
  }

  function updateReport() {
    const current = media.currentTime;
    let playable = 0;
    for (let i = 0; i < media.buffered.length; i++) {
      if (media.buffered.start(i) <= current && current <= media.buffered.end(i)) {
        playable = media.buffered.end(i) - current;
        break;
      }
    }
    const quality = getQuality?.();
    const convertMs = quality?.transcodeMs ?? getInfo()?.transcodeMs;
    const source = media.currentSrc;
    const received = source && performance.getEntriesByName?.(source, 'resource')
      .filter(item => item.startTime >= start && item.transferSize > 0 && item.encodedBodySize > 0 && item.responseEnd > item.responseStart)
      .at(-1);
    const speed = received ? (received.encodedBodySize * 0.008 / (received.responseEnd - received.responseStart)).toFixed(2) + ' Mbps' : '未知';
    const dropped = media.getVideoPlaybackQuality?.().droppedVideoFrames;
    const elapsed = stalledMs + (stalledAt === undefined ? 0 : performance.now() - stalledAt);
    const ms = value => Number.isFinite(value) ? Math.round(value) + ' ms' : '未知';
    // 只导出测量值，避免把文件、会话和登录信息带出去。
    report.textContent = [
      '画质 ' + (quality?.label || '未知') + ' · 线路未知', '点击至首帧 ' + ms(firstFrameMs), quality?.encoder ? '片段准备 ' + ms(quality.prepareMs) + ' · ' + quality.encoder : '转码 ' + ms(convertMs),
      '最近接收速度 ' + (quality?.speed ? quality.speed + ' Mbps' : speed), '可播 ' + playable.toFixed(2) + ' 秒',
      '停顿 ' + stalls + ' 次 · ' + ms(elapsed), '掉帧 ' + (dropped ?? '未知')
    ].join('\n');
  }

  function toggleReport() {
    report.hidden = copy.hidden = !report.hidden;
    clearInterval(reportTimer);
    if (!report.hidden) {
      updateReport();
      reportTimer = setInterval(updateReport, 1000);
    }
  }

  function destroy() {
    if (controller.signal.aborted) return;
    savePosition(media.ended);
    controller.abort();
    signal.removeEventListener('abort', destroy);
    closePanel();
    clearThumbnail();
    if (callbackId !== undefined) media.cancelVideoFrameCallback?.(callbackId);
    for (const deadline of deadlines) deadline.reject(new Error('审片已关闭'));
    for (const node of [panel, image, thumbnail]) node.remove();
    attributes.forEach((name, index) => {
      if (initial[index] === null) info.removeAttribute(name);
      else info.setAttribute(name, initial[index]);
    });
  }
  if (signal.aborted) destroy();
  else signal.addEventListener('abort', destroy, { once: true });
  return { step, destroy };
}

function loadSizeStore() {
  if (sizeStore) return sizeStore;
  try {
    sizeStore = JSON.parse(localStorage.getItem(SIZE_STORE_KEY) || '{}') || {};
  } catch {
    sizeStore = {};
  }
  return sizeStore;
}

function readRememberedSize(filePath) {
  const size = loadSizeStore()[filePath];
  return Array.isArray(size) && size[0] > 0 && size[1] > 0 ? size : null;
}

let sizeFlush = 0;

function rememberSize(filePath, width, height) {
  if (!width || !height) return;
  const store = loadSizeStore();
  const old = store[filePath];
  if (old?.[0] === width && old?.[1] === height) return;
  // 删掉再放回去，让它排到最新；超过上限就丢掉最早记的。
  delete store[filePath];
  store[filePath] = [width, height];
  const keys = Object.keys(store);
  for (const key of keys.slice(0, Math.max(0, keys.length - SIZE_STORE_LIMIT))) delete store[key];
  if (sizeFlush) return;
  sizeFlush = setTimeout(() => {
    sizeFlush = 0;
    try { localStorage.setItem(SIZE_STORE_KEY, JSON.stringify(store)); } catch {}
  }, 450);
}

function createRateButton(className) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = '1×';
  button.setAttribute('aria-label', '播放速度 1 倍');
  return button;
}

function cycleRate(media, button) {
  const current = PLAYBACK_RATES.indexOf(media.playbackRate);
  const next = PLAYBACK_RATES[(current + 1) % PLAYBACK_RATES.length] ?? 1;
  media.playbackRate = next;
  button.textContent = `${next}×`;
  button.setAttribute('aria-label', `播放速度 ${next} 倍`);
}

function bindMediaKeys(target, actions, signal) {
  if (!target || target.dataset.cmpKeysBound) return;
  target.dataset.cmpKeysBound = 'true';
  target.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target instanceof HTMLButtonElement || event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement) return;
    if (event.key === ' ' || event.code === 'Space') {
      event.preventDefault();
      actions.togglePlay();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      actions.stepFrame(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      actions.stepFrame(1);
    }
  }, { signal });
}

function createInfoBadge() {
  const info = document.createElement('div');
  info.className = 'cmp-media-info';
  info.hidden = true;
  return info;
}

function setInfo(element, info) {
  const parts = [];
  if (info.width && info.height) parts.push(`${info.width}×${info.height}`);
  if (info.duration) parts.push(formatPreciseTime(info.duration));
  if (info.frameRate) parts.push(`${formatNumber(info.frameRate)} fps`);
  if (info.sampleRate) parts.push(`${formatNumber(info.sampleRate / 1000)} kHz`);
  if (info.videoCodec || info.audioCodec) parts.push([info.videoCodec, info.audioCodec].filter(Boolean).join(' / ').toUpperCase());
  element.textContent = parts.join(' · ');
  element.hidden = parts.length === 0;
}

function placeholderPeaks() {
  return Array.from({ length: WAVEFORM_BARS }, (_, index) => 0.28 + Math.abs(Math.sin(index * 0.67)) * 0.36);
}

function frequencyBand(data, index, sampleRate) {
  // 按人耳的感觉把低音到高音铺满整条，避免所有动静挤在最前面。
  const minFrequency = 40;
  const maxFrequency = Math.min(16000, sampleRate / 2);
  const startFrequency = minFrequency * (maxFrequency / minFrequency) ** (index / WAVEFORM_BARS);
  const endFrequency = minFrequency * (maxFrequency / minFrequency) ** ((index + 1) / WAVEFORM_BARS);
  const hzPerBin = sampleRate / 2 / data.length;
  const start = Math.max(0, Math.floor(startFrequency / hzPerBin));
  const end = Math.min(data.length - 1, Math.max(start, Math.ceil(endFrequency / hzPerBin)));
  let strongest = 0;
  for (let bin = start; bin <= end; bin += 1) strongest = Math.max(strongest, data[bin]);
  return strongest / 255;
}

function roundedBar(context, x, y, width, height, radius) {
  context.beginPath();
  if (context.roundRect) context.roundRect(x, y, width, height, radius);
  else context.rect(x, y, width, height);
  context.fill();
}

function iconButton(className, label, icon) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.setAttribute('aria-label', label);
  button.innerHTML = icon;
  return button;
}

function rangeInput(className, label) {
  const input = document.createElement('input');
  input.className = className;
  input.type = 'range';
  input.min = '0';
  input.max = '1000';
  input.value = '0';
  input.setAttribute('aria-label', label);
  return input;
}

function playIcon() {
  return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.25 3.6v8.8L12 8 5.25 3.6Z"/></svg>';
}

function pauseIcon() {
  return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.6 3.2h2.3v9.6H4.6V3.2Zm4.5 0h2.3v9.6H9.1V3.2Z"/></svg>';
}

function volumeIcon(muted) {
  return muted
    ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 6h2.2L8 3.4v9.2L4.7 10H2.5V6Zm8.2.1 3.8 3.8m0-3.8-3.8 3.8"/></svg>'
    : '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 6h2.2L8 3.4v9.2L4.7 10H2.5V6Zm7.8-.5a3.5 3.5 0 0 1 0 5m1.8-6.8a6 6 0 0 1 0 8.6"/></svg>';
}

function fullscreenIcon(active) {
  return active
    ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2.5v3.5H2.5M10 2.5v3.5h3.5M6 13.5V10H2.5M10 13.5V10h3.5"/></svg>'
    : '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/></svg>';
}

// 从链接上读出文件路径。完整路径直接用；像 Outputs/a.mp4 这种相对路径，用项目文件夹补全。
function readLocalPath(element, cwd = '') {
  const raw = element.getAttribute('data-file-path') || element.getAttribute('title') || element.getAttribute('href') || '';
  let value = raw.trim().replace(/^打开\s+/, '');
  // 网址不是本机文件，直接跳过，免得把 https://x.com/a.mp4 当成相对路径拼上去。
  if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^file:/i.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) return null;
  if (/^file:\/\//i.test(value)) {
    try {
      const address = new URL(value);
      if (address.host && address.host !== 'localhost') return null;
      value = decodeURIComponent(address.pathname).replace(/^\/([A-Za-z]:\/)/, '$1');
    } catch {
      return null;
    }
  }
  if (!fileKind(value)) value = value.replace(/[?#].*$/, '');
  if (value.startsWith('//')) return null;
  if (isAbsolutePath(value)) return value;
  return resolveRelative(cwd, value);
}

// 把相对路径接到项目文件夹后面，顺手处理 ./ 和 ../，不允许跳出盘符根目录。
function resolveRelative(cwd, value) {
  if (!cwd || !isAbsolutePath(cwd) || !value || value.startsWith('~')) return null;
  try {
    value = decodeURIComponent(value);
  } catch {}
  const windows = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('\\\\');
  const separator = windows ? '\\' : '/';
  const head = windows ? cwd.replace(/[\\/]+$/, '') : cwd.replace(/\/+$/, '');
  const parts = head.split(/[\\/]/);
  for (const part of value.split(/[\\/]/)) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length <= 1) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join(separator);
}

function fileKind(filePath) {
  const ext = extension(filePath);
  if (VIDEO_EXTENSIONS.has(ext) || CONVERT_VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (AUDIO_EXTENSIONS.has(ext) || CONVERT_AUDIO_EXTENSIONS.has(ext)) return 'audio';
  return null;
}

function needsConvert(filePath) {
  const ext = extension(filePath);
  return CONVERT_VIDEO_EXTENSIONS.has(ext) || CONVERT_AUDIO_EXTENSIONS.has(ext);
}

function mediaUrl(sessionId, filePath) {
  return `/api/workspace-file/media?${new URLSearchParams({ sessionId, path: filePath })}`;
}

function errorText(error) {
  const element = document.createElement('div');
  element.className = 'cmp-error';
  element.textContent = error instanceof Error ? error.message : String(error);
  return element;
}

function isAbsolutePath(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\');
}

function basename(filePath) {
  return filePath.split(/[\\/]/).pop() || filePath;
}

function formatNumber(value) {
  return Number(value.toFixed(3)).toString();
}

function formatPreciseTime(seconds) {
  const safe = Math.max(0, seconds);
  const minutes = Math.floor(safe / 60);
  const rest = safe - minutes * 60;
  return `${minutes}:${rest.toFixed(2).padStart(5, '0')}`;
}

function formatTime(seconds) {
  const safeSeconds = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(safeSeconds / 60)}:${String(safeSeconds % 60).padStart(2, '0')}`;
}

function extension(filePath) {
  const name = basename(filePath).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot) : '';
}
