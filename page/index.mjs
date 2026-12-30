const methods = {
  status: 'media/tools-status',
  download: 'media/tools-download',
  cancel: 'media/tools-cancel-download',
};

// 后端成功时不返回下载地址，页面也要能展示这次发布固定的包和校验值。
const fixedSource = {
  url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-win64-lgpl-8.1.zip',
  sha256: '71fbe73320f381dac1812015af60f78563e0d10e96d4b4d0e0156723fe1c78a8',
};

// 只带出已知错误类型，避免把后端日志里的文件名和登录信息复制出去。
function explainError(error) {
  const message = String(error?.code ?? '') + ' ' + String(error?.message ?? error);
  if (/固定值不符/i.test(message)) return '下载地址或 SHA-256 与固定值不符，请重新检测。';
  if (/sha.?256|checksum|hash|校验/i.test(message))
    return 'SHA-256 校验失败，请核对发布方提供的校验值。';
  if (/ENOSPC|空间不足/i.test(message)) return '磁盘空间不足，请先腾出空间。';
  if (/EACCES|EPERM|权限/i.test(message)) return '目录访问被拒绝，请检查宿主的写入权限。';
  if (/timeout|timed out|超时/i.test(message)) return '连接超时，请检查宿主网络。';
  if (/network|ECONN|ENOTFOUND|fetch|网络/i.test(message)) return '网络连接失败，请检查宿主网络。';
  if (/Windows x64|FFMPEG_DIR/i.test(message)) return '请检查宿主平台和 FFMPEG_DIR 配置。';
  if (/解压/i.test(message)) return '解压或运行检查失败，请检查系统兼容性和安全软件。';
  if (/unknown method|not found|unsupported|未注册|不支持/i.test(message))
    return '接口或平台暂不可用，请核对插件版本和宿主支持情况。';
  const http = message.match(/\bHTTP\s+([45]\d\d)\b/i);
  return http ? '下载服务返回 HTTP ' + http[1] : '操作失败，请在宿主端检查插件日志。';
}

function sourceInfo(data) {
  const source = data.downloadSource ?? data.source;
  const address = source?.url ?? data.downloadUrl ?? data.url ?? source;
  const hash = source?.sha256 ?? data.sha256 ?? data.expectedSha256;
  const sha256 = typeof hash === 'string' && /^[a-f\d]{64}$/i.test(hash) ? hash.toLowerCase() : '';
  let url;
  try {
    const parsed = new URL(address);
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password &&
        !parsed.search && !parsed.hash && !/[?#]/.test(address)) url = parsed;
  } catch {
    // 源地址缺失时，等后端提供完整信息。
  }
  return {
    address: url?.href ?? '',
    report: url?.href === fixedSource.url ? fixedSource.url : url ? '后端指定的 HTTPS 来源' : '待后端提供',
    sha256,
  };
}

export function mount(root, api) {
  if (api.signal.aborted) return;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const panel = root.ownerDocument.createElement('section');
  panel.className = 'media-tools';
  panel.innerHTML = `
    <section class="tools-card">
      <header class="tools-heading">
        <h1>媒体预览增强</h1>
        <span data-id="status" role="status">检测中</span>
      </header>
      <p data-id="summary"></p>
      <div data-id="progress" hidden>
        <progress aria-label="下载进度" max="100" value="0" hidden></progress>
        <span data-id="percent" role="status"></span>
      </div>
      <div class="tool-row">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m10 9 5 3-5 3z"/></svg>
        <div><strong>FFmpeg</strong><p>生成封面、音频波形，转换播放格式</p></div>
        <span data-id="ffmpeg">待检测</span>
      </div>
      <div class="tool-row">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6M7 11V9m3 4V7m3 4V9"/></svg>
        <div><strong>FFprobe</strong><p>读取时长、分辨率和编码信息</p></div>
        <span data-id="ffprobe">待检测</span>
      </div>
      <div class="tools-actions">
        <button type="button" data-id="download" hidden>下载增强工具</button>
        <button type="button" data-id="cancel" hidden>取消下载</button>
        <button type="button" data-id="check" disabled>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2 6M20 5v6h-6"/></svg>重新检测
        </button>
      </div>
      <details data-id="details">
        <summary>工具详情</summary>
        <dl>
          <dt>工具目录</dt><dd data-id="path">待检测</dd>
          <dt>FFmpeg</dt><dd data-id="ffmpegBuild"></dd>
          <dt>FFprobe</dt><dd data-id="ffprobeBuild"></dd>
          <dt>下载地址</dt><dd data-id="source"></dd>
          <dt>SHA-256</dt><dd data-id="hash"></dd>
        </dl>
        <p>自动下载仅支持 Windows x64，使用 FFmpeg-Builds 的 LGPL 版本。许可证随下载包提供。</p>
      </details>
      <div data-id="confirm" hidden>
        <p>请核对工具详情中的下载地址和 SHA-256 校验值。</p>
        <div class="tools-actions">
          <button type="button" data-id="approve">确认下载</button>
          <button type="button" data-id="reject">取消</button>
        </div>
      </div>
    </section>
    <section class="tools-card" data-id="diagnostics" hidden>
      <h2>需要帮忙排查？</h2>
      <textarea data-id="report" aria-label="给 AI 的排查文本" readonly rows="5"></textarea>
      <div class="tools-actions">
        <button type="button" data-id="copy">复制给 AI</button>
        <span data-id="copied" role="status"></span>
      </div>
    </section>`;
  root.replaceChildren(panel);
  const field = id => panel.querySelector('[data-id="' + id + '"]');
  const show = (id, value) => { field(id).textContent = value; };
  const listen = (id, handler) => field(id).addEventListener('click', handler, { signal });
  const progress = panel.querySelector('progress');
  let timer;
  let operation = 0;
  let state = 'checking';
  let source = sourceInfo(fixedSource);
  let platform = '未知';
  let canDownload = false;
  let trackingDownload = false;
  show('source', source.address);
  show('hash', source.sha256);

  function cleanup() {
    if (signal.aborted) return;
    lifetime.abort();
    clearTimeout(timer);
    panel.remove();
  }
  api.signal.addEventListener('abort', cleanup, { once: true, signal });

  function update(next, message, phase = next) {
    state = next;
    const busy = next === 'downloading' || next === 'cancelling';
    const labels = {
      checking: '检测中', downloading: '下载中', verifying: '校验中', extracting: '解压中',
      validating: '检测中', installed: '安装中', cancelling: '取消中', confirm: '等待确认',
      ready: '已就绪', failed: '需要处理', cancelled: '已取消', idle: '待配置',
    };
    field('download').hidden = !canDownload || !['idle', 'cancelled', 'failed'].includes(next);
    field('download').disabled = field('download').hidden;
    field('check').hidden = busy || next === 'confirm';
    field('check').disabled = busy || next === 'checking';
    field('cancel').hidden = !busy || phase === 'installed';
    field('cancel').disabled = next === 'cancelling' || phase === 'installed';
    field('progress').hidden = !busy || !['downloading', 'verifying', 'extracting'].includes(phase);
    progress.hidden = true;
    show('percent', '');
    field('confirm').hidden = next !== 'confirm';
    if (next === 'confirm') field('details').open = true;
    field('approve').disabled = !source.address || !source.sha256;
    field('diagnostics').hidden = true;
    show('summary', message);
    field('status').dataset.state = next;
    show('status', labels[phase] ?? labels[next]);
  }

  function showVersion(name, version, ready) {
    const full = version || (ready ? '已通过检测' : '未检测到');
    const short = String(full).match(/^[nv]?(\d+\.\d+(?:\.\d+)?)/i)?.[1];
    show(name, short ? 'v' + short : ready ? '可用' : version ? '已检测到' : '未检测到');
    show(name + 'Build', full);
  }

  function diagnose(status, error, next) {
    const host = { desktop: '桌面端', web: '网页端' }[api.hostTarget] ?? '未知端';
    field('report').value = [
      '请帮我排查 CodexHost 聊天媒体预览的 FFmpeg 和 FFprobe 安装情况。',
      '状态：' + status,
      '宿主平台：' + host + ' / ' + platform,
      '插件版本：0.2.5',
      '来源：' + source.report,
      '预期 SHA-256：' + (source.sha256 || '待核对'),
      '错误：' + (error || '无'),
      '下一步：' + next,
    ].join('\n');
    field('diagnostics').hidden = false;
    show('copied', '');
  }

  function display(data) {
    const os = data.platform ?? data.os;
    if (typeof os === 'string' && /^(win32|windows|darwin|macos|linux)([- /](x64|arm64|ia32))?$/i.test(os)) platform = os;
    if (data.downloadSource || data.downloadUrl || data.url || data.needsConfirmation || data.source?.url) {
      source = sourceInfo(data);
      show('source', source.address || '待后端提供');
      show('hash', source.sha256 || '待后端提供');
    }
    if (data.needsConfirmation) {
      update('confirm', '等待确认下载来源和 SHA-256');
      if (field('approve').disabled) {
        const error = '缺少有效的 HTTPS 地址或 SHA-256。';
        show('summary', error + '请重新检测。');
        diagnose('等待确认', error, '请核对发布方的地址和校验值，再重新检测。');
      }
      return;
    }
    const phase = data.download?.state;
    canDownload = data.canDownload ?? canDownload;
    const ffmpeg = data.ffmpeg?.version ?? data.ffmpegVersion ?? data.version;
    const ffprobe = data.ffprobe?.version ?? data.ffprobeVersion;
    const ready = data.ready ?? data.available ?? Boolean(ffmpeg && ffprobe);
    showVersion('ffmpeg', ffmpeg, ready);
    showVersion('ffprobe', ffprobe, ready);
    const paths = [data.ffmpeg?.path ?? data.ffmpegPath, data.ffprobe?.path ?? data.ffprobePath];
    paths[0] ??= data.path;
    show('path', data.directory ?? data.dir ?? (paths.filter(Boolean).join('\n') || '未检测到'));
    canDownload = !ready && data.canDownload !== false && data.downloadSupported !== false;
    if (data.error || data.ok === false || data.status === 'failed' || phase === 'error') {
      throw data.error || data.download?.reason || data.reason || data;
    }
    const stages = {
      checking: '正在检查已有工具…', downloading: '正在下载…', verifying: '正在核对 SHA-256…',
      extracting: '正在解压…', validating: '正在检查工具能否运行…', installed: '正在完成安装…',
      cancelling: '正在取消下载…',
    };
    const active = stages[phase] || data.downloading || data.status === 'downloading' || data.download?.active;
    if (active) {
      trackingDownload = true;
      const stage = phase || 'downloading';
      update(stage === 'cancelling' ? 'cancelling' : 'downloading', stages[stage] || '正在下载…', stage);
      if (stage === 'downloading') {
        const info = data.progress ?? data.download ?? data;
        const total = info.totalBytes ?? info.total;
        const received = info.receivedBytes ?? info.downloadedBytes ?? info.received;
        const percent = info.percent ?? data.percent ?? (total > 0 ? received / total * 100 : info);
        if (Number.isFinite(percent)) {
          progress.value = Math.min(100, Math.max(0, percent));
          progress.hidden = false;
          show('percent', Math.floor(progress.value) + '%');
        } else {
          show('percent', received ? '已下载 ' + (received / 1048576).toFixed(1) + ' MiB' : '等待数据…');
        }
      } else if (stage === 'verifying' || stage === 'extracting') {
        show('percent', stage === 'verifying' ? '文件已下载' : '校验已通过');
      }
    } else if (phase === 'cancelled' || data.cancelled) {
      trackingDownload = false;
      update('cancelled', '已取消下载，仍可直接播放浏览器支持的格式。');
    } else {
      if (ready) update('ready', '可直接在聊天中预览音视频，无需额外设置。');
      else update('idle', canDownload ? '常见格式可直接播放。下载两个工具即可启用以下功能。' :
        '常见格式可直接播放。请在电脑上安装这两个工具，并设置 FFMPEG_DIR 或 PATH。');
      if (trackingDownload) finish(ready);
    }
  }

  function fail(error, action) {
    trackingDownload = false;
    const detail = explainError(error);
    const status = action + '失败';
    update('failed', status + '。' + detail);
    diagnose(status, detail, '处理上述问题后点击重新检测。');
  }

  async function check() {
    const id = ++operation;
    clearTimeout(timer);
    update('checking', '正在检测…');
    try {
      const result = await api.backend.invoke(methods.status, { refresh: true });
      if (signal.aborted || id !== operation) return;
      display(result);
      if (state === 'downloading' || state === 'cancelling') watch(id);
    } catch (error) {
      if (!signal.aborted && id === operation) fail(error, '检测');
    }
  }

  function watch(id) {
    timer = setTimeout(async () => {
      try {
        const result = await api.backend.invoke(methods.status);
        if (signal.aborted || id !== operation) return;
        display(result);
        if (state === 'downloading' || state === 'cancelling') watch(id);
      } catch (error) {
        if (!signal.aborted && id === operation) {
          fail(error, '下载');
        }
      }
    }, 1000);
  }

  function finish(ready) {
    trackingDownload = false;
    if (!ready) diagnose('下载结束，工具尚未齐备', '未检测到完整工具', '重新检测并核对工具目录。');
  }

  async function download(confirmed) {
    const id = ++operation;
    trackingDownload = true;
    const params = { url: source.address, sha256: source.sha256, confirmed };
    field('details').open = false;
    update('downloading', '正在检查下载条件…', 'checking');
    try {
      const result = await api.backend.invoke(methods.download, params);
      if (signal.aborted || id !== operation) return;
      if (result?.needsConfirmation || result?.download?.state) {
        display(result);
        if (state === 'downloading' || state === 'cancelling') watch(id);
        return;
      }
      if (result?.error || result?.ok === false || result?.status === 'failed') throw result.error ?? result;
      if (result?.cancelled) {
        trackingDownload = false;
        update('cancelled', '已取消下载，仍可直接播放浏览器支持的格式。');
        return;
      }
      const status = await api.backend.invoke(methods.status);
      if (signal.aborted || id !== operation) return;
      display(status);
      if (state === 'downloading' || state === 'cancelling') watch(id);
    } catch (error) {
      if (signal.aborted || id !== operation) return;
      clearTimeout(timer);
      fail(error, '下载');
    }
  }

  listen('check', check);
  listen('download', () => download(false));
  listen('approve', () => download(true));
  listen('reject', () => {
    trackingDownload = false;
    update('cancelled', '已取消下载，仍可直接播放浏览器支持的格式。');
  });
  listen('cancel', async () => {
    const id = ++operation;
    clearTimeout(timer);
    update('cancelling', '正在取消下载…');
    try {
      const result = await api.backend.invoke(methods.cancel);
      if (signal.aborted || id !== operation) return;
      if (result?.error || result?.ok === false) throw result.error ?? result;
      if (result?.download?.state) {
        display(result);
        if (state === 'downloading' || state === 'cancelling') watch(id);
        return;
      }
      trackingDownload = false;
      update('cancelled', '已取消下载，仍可直接播放浏览器支持的格式。');
    } catch (error) {
      if (!signal.aborted && id === operation) fail(error, '取消下载');
    }
  });
  listen('copy', async () => {
    const report = field('report');
    try {
      await navigator.clipboard.writeText(report.value);
      if (!signal.aborted) show('copied', '已复制');
    } catch {
      if (signal.aborted) return;
      report.focus();
      report.select();
      show('copied', '已选中文本，请手动复制。');
    }
  });
  check();
  return cleanup;
}
