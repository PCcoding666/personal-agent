// 工作台语音输入：优先走服务端百炼 ASR（qwen3-asr-flash）+ Typeless 二遍润色，
// 无服务端密钥时自动降级浏览器 Web Speech API（同样支持二遍润色）。

const MAX_RECORD_MS = 60_000;
const MIN_RECORD_MS = 300;
const PREFERRED_MIMES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/mp4',
];
const DIRECT_ASR_MIMES = new Set(['audio/webm', 'audio/ogg', 'audio/opus', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/flac']);

export function formatVoiceDuration(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function pickRecorderMime(isTypeSupported) {
  if (typeof isTypeSupported !== 'function') return '';
  for (const mime of PREFERRED_MIMES) {
    try {
      if (isTypeSupported(mime)) return mime;
    } catch { /* ignore */ }
  }
  return '';
}

export function needsWavTranscode(mimeType) {
  const base = String(mimeType || '').split(';')[0].trim().toLowerCase();
  return !DIRECT_ASR_MIMES.has(base);
}

/** 确定性本地口水词清理（离线或浏览器兜底时使用）。 */
export function cleanSpokenTextLocal(raw) {
  let s = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!s) return '';
  s = s.replace(/^(?:(?:诶|哎|唉|呃+|嗯+|啊+|哦+|噢+|那个|这个|就是说?|然后呢|怎么说呢|那啥)[，,、。.\s]*)+/u, '');
  s = s.replace(/([，,、；;。\s])(?:(?:呃+|嗯+|啊+|诶|哎|那个|就是说?|怎么说呢|然后呢|那啥)(?:[，,、\s]+|(?=[，,、；;。？！?!]|$)))+/gu, '$1');
  s = s.replace(/(帮我|请你|给我|查一下|看一下|打开|搜索|找一下|问一下|发一下|买一下|订一下)那个(?=\S)/gu, '$1');
  s = s.replace(/([\u4e00-\u9fff]{2,3})(?:[，,、\s]*\1)+/gu, '$1');
  return s
    .replace(/^[，,、；;：:\s]+/u, '')
    .replace(/([，,、；;])\1+/gu, '$1')
    .replace(/[，,、]\s*([。？！?!；;])/gu, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** 将转写结果按光标位置合并进输入框，仅在相邻 ASCII 单词/数字边界补空格。 */
export function mergeTranscript(existing, transcript, start, end) {
  const base = String(existing ?? '');
  const insert = String(transcript ?? '').trim();
  if (!insert) return { value: base, cursor: base.length, rangeStart: base.length, rangeEnd: base.length };
  const s = Number.isInteger(start) ? Math.max(0, Math.min(start, base.length)) : base.length;
  const e = Number.isInteger(end) ? Math.max(s, Math.min(end, base.length)) : s;
  const left = base.slice(0, s);
  const right = base.slice(e);
  const needLeftSpace = /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(insert);
  const needRightSpace = /[A-Za-z0-9]$/.test(insert) && /^[A-Za-z0-9]/.test(right);
  const mid = (needLeftSpace ? ' ' : '') + insert + (needRightSpace ? ' ' : '');
  const value = left + mid + right;
  const rangeStart = left.length + (needLeftSpace ? 1 : 0);
  const rangeEnd = rangeStart + insert.length;
  return { value, cursor: rangeEnd, rangeStart, rangeEnd };
}

/** 将单声道 Float32 PCM 编码为 16-bit WAV，供 Safari 等非 WebM/OGG 浏览器转码上传。 */
export function encodeMonoWav(samples, sampleRate = 16000) {
  const len = samples.length;
  const buffer = new ArrayBuffer(44 + len * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => { for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + len * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, len * 2, true);
  for (let i = 0; i < len; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return buffer;
}

async function transcodeToWav(blob) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AudioCtx || !OfflineCtx) return blob;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const targetRate = 16000;
    const frameCount = Math.max(1, Math.ceil(decoded.duration * targetRate));
    const offline = new OfflineCtx(1, frameCount, targetRate);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    const wav = encodeMonoWav(rendered.getChannelData(0), targetRate);
    return new Blob([wav], { type: 'audio/wav' });
  } finally {
    void ctx.close().catch(() => {});
  }
}

function speechRecognitionCtor() {
  return typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : undefined;
}

function canRecordAudio() {
  return typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== 'undefined';
}

function micErrorMessage(error) {
  const name = error?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return '未获得麦克风权限，请在浏览器地址栏允许访问麦克风。';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '未检测到可用的麦克风设备。';
  if (name === 'NotReadableError' || name === 'TrackStartError') return '麦克风正被其他应用占用，请关闭后重试。';
  if (name === 'AbortError' || name === 'TimeoutError') return '语音识别超时，请缩短录音后重试。';
  return error?.message || '语音输入失败，请重试。';
}

export function createVoiceInput({
  compose, button, bar, wave, timer, cancelButton, doneButton,
  isOnline, hasServerAsr, canUse, getSessionId, onTranscript, onError, onStateChange,
}) {
  let state = 'idle'; // 'idle' | 'recording' | 'transcribing'
  let mode = ''; // 'dashscope' | 'browser'
  let stream, recorder, audioCtx, analyser, chunks = [], startedAt = 0, tickTimer, maxTimer, animId;
  let recognition, browserFinal = '', browserInterim = '', browserCanceled = false;
  let levels = [];
  let activeEpoch = 0;

  const setState = (next, nextMode = '') => {
    state = next;
    mode = next === 'idle' ? '' : nextMode;
    compose.dataset.voice = next;
    bar.hidden = next === 'idle';
    button.setAttribute('aria-pressed', String(next === 'recording'));
    const label = next === 'recording' ? '正在录音，点击完成' : next === 'transcribing' ? '正在识别语音…' : '语音输入';
    button.title = label;
    button.setAttribute('aria-label', label);
    cancelButton.disabled = next !== 'recording';
    doneButton.disabled = next !== 'recording';
    onStateChange?.(next, mode);
  };

  function drawWave(level) {
    if (!wave || bar.hidden) return;
    const rect = wave.getBoundingClientRect();
    const width = Math.max(80, Math.round(rect.width || 220));
    const height = Math.max(24, Math.round(rect.height || 30));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (wave.width !== width * dpr || wave.height !== height * dpr) {
      wave.width = width * dpr;
      wave.height = height * dpr;
    }
    const ctx = wave.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const barW = 2.5, gap = 3.5, step = barW + gap;
    const count = Math.max(12, Math.floor(width / step));
    levels.push(Math.max(0.08, Math.min(1, level)));
    if (levels.length > count) levels = levels.slice(levels.length - count);
    const color = getComputedStyle(compose).color || '#888';
    ctx.fillStyle = color;
    const midY = height / 2;
    const startX = width - levels.length * step;
    for (let i = 0; i < count; i++) {
      const idx = i - (count - levels.length);
      const v = idx >= 0 ? levels[idx] : 0.08;
      const h = Math.max(3, v * (height - 6));
      const x = Math.round(i * step);
      const y = midY - h / 2;
      ctx.globalAlpha = idx >= 0 ? (0.35 + v * 0.65) : 0.18;
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(x, y, barW, h, barW / 2) : ctx.rect(x, y, barW, h);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    void startX;
  }

  function startWaveLoop() {
    const reduced = matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const buf = analyser ? new Uint8Array(analyser.fftSize) : null;
    let lastDraw = 0;
    const frame = ts => {
      if (state !== 'recording') return;
      if (ts - lastDraw >= 60) {
        lastDraw = ts;
        let level = 0.12;
        if (buf && analyser) {
          analyser.getByteTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) {
            const v = (buf[i] - 128) / 128;
            sum += v * v;
          }
          level = Math.min(1, Math.sqrt(sum / buf.length) * 4.5);
        } else if (!reduced) {
          level = 0.16 + Math.abs(Math.sin(ts / 280)) * 0.32;
        }
        drawWave(level);
      }
      animId = requestAnimationFrame(frame);
    };
    animId = requestAnimationFrame(frame);
  }

  function releaseMedia() {
    clearInterval(tickTimer); tickTimer = undefined;
    clearTimeout(maxTimer); maxTimer = undefined;
    if (animId) { cancelAnimationFrame(animId); animId = undefined; }
    if (stream) { for (const t of stream.getTracks()) t.stop(); stream = undefined; }
    if (audioCtx) { void audioCtx.close().catch(() => {}); audioCtx = undefined; }
    analyser = undefined;
    recorder = undefined;
    chunks = [];
    levels = [];
  }

  async function polishBrowserText(rawText) {
    const cleaned = cleanSpokenTextLocal(rawText);
    if (!isOnline()) return { text: cleaned || rawText, rawText, polished: (cleaned || rawText) !== rawText };
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch('/api/lab/polish', {
        method: 'POST',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: rawText }),
      });
      if (res.status === 401) { document.body.hidden = true; document.body.inert = true; location.assign('/login'); return null; }
      if (!res.ok) return { text: cleaned || rawText, rawText, polished: (cleaned || rawText) !== rawText };
      const data = await res.json();
      return { text: String(data.text ?? '').trim() || rawText, rawText, polished: Boolean(data.polished) };
    } catch {
      return { text: cleaned || rawText, rawText, polished: (cleaned || rawText) !== rawText };
    } finally {
      clearTimeout(t);
    }
  }

  async function uploadAndTranscribe(blob, epoch, originSession) {
    setState('transcribing', 'dashscope');
    timer.textContent = '正在识别并去除口水词…';
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 40_000);
    try {
      const payload = needsWavTranscode(blob.type) ? await transcodeToWav(blob) : blob;
      const mime = (payload.type || blob.type || 'audio/webm').split(';')[0].trim() || 'audio/webm';
      const res = await fetch('/api/lab/transcribe', {
        method: 'POST',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'content-type': mime },
        body: payload,
      });
      if (res.status === 401) { document.body.hidden = true; document.body.inert = true; location.assign('/login'); return; }
      const data = await res.json().catch(() => ({}));
      if (epoch !== activeEpoch || originSession !== getSessionId()) return;
      if (!res.ok) {
        if (res.status === 503 && data.fallback === 'browser' && speechRecognitionCtor()) {
          throw Error('服务端语音识别未启用，可再次点击使用浏览器语音输入。');
        }
        throw Error(data.error || '语音识别失败，请重试。');
      }
      const rawText = String(data.rawText ?? data.text ?? '').trim();
      const text = String(data.text ?? rawText).trim();
      if (!text && !rawText) {
        onError(Error('没有识别到清晰语音，请重试。'));
        return;
      }
      onTranscript({ text: text || rawText, rawText: rawText || text, polished: Boolean(data.polished && text && rawText && text !== rawText), engine: 'dashscope' });
    } catch (error) {
      if (epoch === activeEpoch && originSession === getSessionId()) onError(Error(micErrorMessage(error)));
    } finally {
      clearTimeout(t);
      if (epoch === activeEpoch) setState('idle');
    }
  }

  async function startDashscope(epoch) {
    const originSession = getSessionId();
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (error) {
      onError(Error(micErrorMessage(error)));
      return;
    }
    if (epoch !== activeEpoch || originSession !== getSessionId()) { releaseMedia(); return; }
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
        const src = audioCtx.createMediaStreamSource(stream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
      }
    } catch { /* 波形不可用不影响录音 */ }

    const mime = pickRecorderMime(t => MediaRecorder.isTypeSupported(t));
    try {
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (error) {
      releaseMedia();
      onError(Error(micErrorMessage(error)));
      return;
    }
    chunks = [];
    startedAt = Date.now();
    recorder.ondataavailable = e => { if (e.data && e.data.size > 0) chunks.push(e.data); };
    recorder.start(250);
    setState('recording', 'dashscope');
    timer.textContent = '0:00';
    tickTimer = setInterval(() => {
      if (state === 'recording') timer.textContent = formatVoiceDuration(Date.now() - startedAt);
    }, 200);
    maxTimer = setTimeout(() => { if (state === 'recording' && epoch === activeEpoch) void finish(); }, MAX_RECORD_MS);
    startWaveLoop();
  }

  function startBrowser(epoch) {
    const Ctor = speechRecognitionCtor();
    if (!Ctor) {
      onError(Error('当前浏览器不支持语音输入。'));
      return;
    }
    const originSession = getSessionId();
    browserFinal = '';
    browserInterim = '';
    browserCanceled = false;
    startedAt = Date.now();
    const rec = new Ctor();
    recognition = rec;
    rec.lang = 'zh-CN';
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = e => {
      if (epoch !== activeEpoch) return;
      let fin = '', inter = '';
      for (let i = 0; i < e.results.length; i++) {
        const res = e.results[i];
        const part = res[0]?.transcript || '';
        if (res.isFinal) fin += part;
        else inter += part;
      }
      browserFinal = fin;
      browserInterim = inter;
      const preview = (browserFinal + browserInterim).trim();
      timer.textContent = preview ? preview.slice(-18) : formatVoiceDuration(Date.now() - startedAt);
    };
    rec.onerror = e => {
      if (epoch !== activeEpoch || browserCanceled) return;
      const code = e.error || '';
      const msg = code === 'not-allowed' || code === 'service-not-allowed' ? '未获得麦克风权限，请在浏览器地址栏允许访问麦克风。'
        : code === 'network' ? '浏览器语音服务连接失败，请配置 DASHSCOPE_API_KEY 使用百炼语音识别。'
        : code === 'no-speech' ? '没有检测到说话声，请重试。'
        : '浏览器语音识别失败，请重试。';
      releaseMedia();
      recognition = undefined;
      setState('idle');
      onError(Error(msg));
    };
    rec.onend = async () => {
      if (epoch !== activeEpoch) return;
      recognition = undefined;
      releaseMedia();
      if (browserCanceled || originSession !== getSessionId()) { setState('idle'); return; }
      const rawText = (browserFinal + browserInterim).trim();
      if (!rawText) {
        setState('idle');
        onError(Error('没有识别到清晰语音，请重试。'));
        return;
      }
      setState('transcribing', 'browser');
      timer.textContent = '正在去除口水词…';
      const result = await polishBrowserText(rawText);
      if (epoch !== activeEpoch || originSession !== getSessionId()) return;
      setState('idle');
      if (result) {
        onTranscript({ text: result.text, rawText: result.rawText, polished: result.polished && result.text !== result.rawText, engine: 'browser' });
      }
    };
    try {
      rec.start();
    } catch (error) {
      recognition = undefined;
      onError(Error(micErrorMessage(error)));
      return;
    }
    setState('recording', 'browser');
    timer.textContent = '0:00';
    tickTimer = setInterval(() => {
      if (state === 'recording' && !(browserFinal || browserInterim)) timer.textContent = formatVoiceDuration(Date.now() - startedAt);
    }, 200);
    maxTimer = setTimeout(() => { if (state === 'recording' && epoch === activeEpoch) void finish(); }, MAX_RECORD_MS);
    startWaveLoop();
  }

  async function start() {
    if (state === 'recording') { await finish(); return; }
    if (state === 'transcribing' || !canUse()) return;
    const epoch = ++activeEpoch;
    const preferServer = hasServerAsr() && isOnline() && canRecordAudio();
    if (preferServer) {
      await startDashscope(epoch);
      return;
    }
    if (speechRecognitionCtor()) {
      startBrowser(epoch);
      return;
    }
    if (!window.isSecureContext) {
      onError(Error('语音输入需要本机地址（localhost）或 HTTPS 连接。'));
    } else if (!canRecordAudio()) {
      onError(Error('当前浏览器不支持麦克风录音或语音识别。'));
    } else {
      onError(Error('服务端语音识别未就绪且浏览器不支持原生语音识别。'));
    }
  }

  async function finish() {
    if (state !== 'recording') return;
    const epoch = activeEpoch;
    const originSession = getSessionId();
    if (mode === 'browser') {
      if (recognition) { try { recognition.stop(); } catch { setState('idle'); } }
      return;
    }
    const elapsed = Date.now() - startedAt;
    const rec = recorder;
    const recordedChunks = chunks;
    if (!rec) { releaseMedia(); setState('idle'); return; }
    const mime = rec.mimeType || 'audio/webm';
    const stopped = new Promise(resolve => {
      rec.addEventListener('stop', resolve, { once: true });
      try { if (rec.state !== 'inactive') rec.stop(); else resolve(); } catch { resolve(); }
    });
    await stopped;
    const blob = new Blob(recordedChunks, { type: mime });
    releaseMedia();
    if (epoch !== activeEpoch || originSession !== getSessionId()) { setState('idle'); return; }
    if (elapsed < MIN_RECORD_MS || blob.size === 0) {
      setState('idle');
      onError(Error('说话时间太短，请清晰说出指令后再点完成。'));
      return;
    }
    await uploadAndTranscribe(blob, epoch, originSession);
  }

  function cancel() {
    activeEpoch++;
    if (mode === 'browser' && recognition) {
      browserCanceled = true;
      try { recognition.abort(); } catch { /* ignore */ }
      recognition = undefined;
    }
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop(); } catch { /* ignore */ }
    }
    releaseMedia();
    if (state !== 'idle') setState('idle');
  }

  function supported() {
    return canRecordAudio() || Boolean(speechRecognitionCtor());
  }

  function sync() {
    const serverReady = hasServerAsr() && isOnline() && canRecordAudio();
    const browserReady = Boolean(speechRecognitionCtor());
    const allowed = canUse();
    const available = allowed && (serverReady || browserReady);
    button.hidden = !supported() && !hasServerAsr();
    button.disabled = state === 'transcribing' || !available;
    if (!allowed && state !== 'idle') cancel();
    if (state === 'idle') {
      const label = !available ? '当前不可使用语音输入'
        : serverReady ? '语音输入（百炼识别 + 去口水词）' : '语音输入（浏览器识别 + 去口水词）';
      button.title = label;
      button.setAttribute('aria-label', label);
    }
  }

  function hintText() {
    if (state === 'recording') return mode === 'browser' ? '浏览器语音识别中 · Esc 取消' : '录音中 · 点 ✓ 识别并去除口水词 · Esc 取消';
    if (state === 'transcribing') return '正在识别并去除口水词…';
    return '';
  }

  button.addEventListener('click', () => void start());
  cancelButton.addEventListener('click', () => cancel());
  doneButton.addEventListener('click', () => void finish());

  return {
    start, finish, cancel, sync, hintText,
    state: () => state,
  };
}
