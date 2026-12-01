'use strict';
// Download TikTok / Instagram posts without watermark, as video+music or music
// only, in HD or normal quality. Loaded after app.js and shares its globals.
//
// TikTok goes through the public tikwm.com API: it returns the original,
// watermark-free files and both it and TikTok's CDN allow cross-origin reads,
// so this works from a static page. Instagram has no such open API; it needs a
// cobalt server (https://github.com/imputnet/cobalt), set under "Server".
// Instagram's own files carry no watermark.

const TIKWM_API = 'https://www.tikwm.com/api/';
const COBALT_KEY = 'dl-cobalt';
// The app's own cobalt server (see render.yaml). Used when the user has not
// set one in "Server downloader". Empty until the server is deployed.
const DEFAULT_COBALT = 'https://story-hd-cobalt.onrender.com';
const dl = { result: null, busy: false };

function dlPlatform(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
  if (/(^|\.)tiktok\.com$/.test(host)) return 'tiktok';
  if (/(^|\.)instagram\.com$/.test(host) || host === 'instagr.am') return 'instagram';
  return '';
}

// Pulls the first link out of pasted text ("Check this out! https://vt.tiktok.com/...").
function dlCleanUrl(text) {
  const m = /https?:\/\/[^\s"'<>]+/i.exec(text || '');
  return m ? m[0].replace(/[),.]+$/, '') : '';
}

function dlStatus(text, pct) {
  $('dlStatus').textContent = text;
  $('dlBar').hidden = pct == null;
  if (pct != null) $('dlBar').firstElementChild.style.width = Math.max(0, Math.min(100, pct)) + '%';
}

function dlError(msg) {
  $('dlError').textContent = msg || '';
  $('dlError').hidden = !msg;
}

function dlSafeName(text) {
  return (text || '').replace(/#\S+/g, '').replace(/[^\p{L}\p{N} _-]+/gu, '')
    .trim().replace(/\s+/g, '_').slice(0, 40);
}

function cobaltConf() {
  try {
    const c = JSON.parse(localStorage.getItem(COBALT_KEY) || '{}');
    const url = (c.url || '').trim() || DEFAULT_COBALT;
    return { url: url.replace(/\/+$/, ''), key: (c.key || '').trim() };
  } catch (_) { return { url: DEFAULT_COBALT.replace(/\/+$/, ''), key: '' }; }
}

/* ---------- resolving a link to downloadable files ---------- */

// Returns { title, author, cover, items: [{ label, url, ext, kind, extractAudio? }] }
async function resolveTikTok(url, wantAudio, hd) {
  const res = await fetch(TIKWM_API + '?hd=1&url=' + encodeURIComponent(url), {
    credentials: 'omit',
  });
  if (!res.ok) throw new Error('Server TikTok sedang sibuk (' + res.status + '). Coba lagi sebentar.');
  const json = await res.json();
  if (json.code !== 0 || !json.data) {
    throw new Error('Video tidak ditemukan. Pastikan link benar dan videonya publik.\n' + (json.msg || ''));
  }
  const d = json.data;
  const id = d.id || Date.now();
  const author = d.author ? '@' + (d.author.unique_id || d.author.nickname || '') : '';
  const base = `TikTok_${dlSafeName(d.author && d.author.unique_id) || id}_${id}`;
  const out = { title: d.title || '', author, cover: httpsOnly(d.cover || d.origin_cover), items: [] };
  const music = httpsOnly(d.music || (d.music_info && d.music_info.play));
  const musicTitle = d.music_info ? [d.music_info.title, d.music_info.author].filter(Boolean).join(' - ') : '';
  out.musicTitle = musicTitle;
  const hdUrl = httpsOnly(d.hdplay);
  const sdUrl = httpsOnly(d.play);

  if (Array.isArray(d.images) && d.images.length && !wantAudio) {
    // Photo slideshow post: no video file, offer the photos and the song.
    d.images.forEach((src, i) => {
      if (httpsOnly(src)) out.items.push({ label: `Foto ${i + 1}`, url: src, ext: 'jpg', kind: 'image', name: `${base}_${i + 1}.jpg` });
    });
    if (music) out.items.push({ label: 'Lagu', url: music, ext: 'mp3', kind: 'audio', name: `${base}.mp3` });
    return out;
  }

  if (wantAudio) {
    if (hd && (hdUrl || sdUrl)) {
      // HD music: the original AAC track, copied out of the best video untouched.
      out.items.push({
        label: 'Musik HD', url: hdUrl || sdUrl, ext: 'm4a', kind: 'audio',
        name: `${base}_HD.m4a`, extractAudio: true, fallback: music && { url: music, ext: 'mp3', name: `${base}.mp3` },
      });
    } else if (music) {
      out.items.push({ label: 'Musik', url: music, ext: 'mp3', kind: 'audio', name: `${base}.mp3` });
    } else if (sdUrl) {
      out.items.push({ label: 'Musik', url: sdUrl, ext: 'm4a', kind: 'audio', name: `${base}.m4a`, extractAudio: true });
    }
  } else {
    const pick = hd ? (hdUrl || sdUrl) : (sdUrl || hdUrl);
    if (pick) {
      out.items.push({
        label: hd ? 'Video Full HD' : 'Video', url: pick, ext: 'mp4', kind: 'video',
        name: `${base}${hd ? '_FullHD' : ''}.mp4`, upscale: hd,
      });
    }
  }
  if (!out.items.length) throw new Error('File video tidak ditemukan di postingan ini.');
  return out;
}

async function resolveCobalt(url, wantAudio, hd, platform) {
  const conf = cobaltConf();
  if (!conf.url) {
    const err = new Error(platform === 'instagram'
      ? 'Download Instagram butuh server downloader. Buka “Server downloader” di bawah dan isi alamat server cobalt.'
      : 'Server downloader belum diatur.');
    err.needsServer = true;
    throw err;
  }
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
  if (conf.key) headers.Authorization = 'Api-Key ' + conf.key;
  let res;
  // A free server sleeps when idle and needs up to a minute to wake up.
  const slow = setTimeout(() => dlStatus('Membangunkan server… (bisa sampai 1 menit)', 10), 6000);
  try {
    res = await fetch(conf.url + '/', {
      method: 'POST',
      credentials: 'omit',
      headers,
      body: JSON.stringify({
        url,
        downloadMode: wantAudio ? 'audio' : 'auto',
        videoQuality: hd ? '1080' : '720',
        audioFormat: 'mp3',
        audioBitrate: hd ? '320' : '128',
        filenameStyle: 'basic',
        tiktokFullAudio: true,
      }),
    });
  } catch (_) {
    throw new Error('Server downloader tidak bisa dihubungi. Periksa alamatnya di “Server downloader”.');
  } finally {
    clearTimeout(slow);
  }
  const json = await res.json().catch(() => ({}));
  if (json.status === 'error' || !res.ok) {
    const code = String((json.error && json.error.code) || res.status);
    if (/fetch\.empty|content\.post|link\.unsupported/.test(code)) {
      throw new Error('Postingan tidak bisa diambil. Pastikan akunnya publik dan linknya benar (Reels / postingan, bukan profil atau story).\n(' + code + ')');
    }
    if (/rate|fetch\.fail|fetch\.critical/.test(code)) {
      throw new Error('Instagram sedang membatasi server. Coba lagi beberapa menit lagi.\n(' + code + ')');
    }
    throw new Error('Server downloader menolak link ini (' + code + '). Pastikan postingan publik.');
  }
  const tag = platform === 'instagram' ? 'Instagram' : 'TikTok';
  const stamp = Date.now();
  const out = { title: '', author: '', cover: '', items: [] };
  const ext = wantAudio ? 'mp3' : 'mp4';
  const kind = wantAudio ? 'audio' : 'video';
  const label = wantAudio ? 'Musik' + (hd ? ' HD' : '') : (hd ? 'Video Full HD' : 'Video');
  if (json.status === 'tunnel' || json.status === 'redirect') {
    out.items.push({
      label, url: json.url, ext, kind, upscale: hd && !wantAudio,
      name: json.filename || `${tag}_${stamp}.${ext}`,
    });
  } else if (json.status === 'picker') {
    if (wantAudio && json.audio) {
      out.items.push({ label, url: json.audio, ext: 'mp3', kind: 'audio', name: json.audioFilename || `${tag}_${stamp}.mp3` });
    } else {
      (json.picker || []).forEach((p, i) => {
        const isVid = p.type === 'video' || p.type === 'gif';
        out.items.push({
          label: (isVid ? 'Video ' : 'Foto ') + (i + 1), url: p.url, ext: isVid ? 'mp4' : 'jpg',
          kind: isVid ? 'video' : 'image', name: `${tag}_${stamp}_${i + 1}.${isVid ? 'mp4' : 'jpg'}`,
          upscale: hd && isVid,
        });
        if (!out.cover && p.thumb) out.cover = httpsOnly(p.thumb);
      });
    }
  }
  if (!out.items.length) throw new Error('Tidak ada file yang bisa diunduh dari link ini.');
  return out;
}

/* ---------- fetching ---------- */

async function dlFetch(url, onPct) {
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) throw new Error('Unduhan gagal (' + res.status + ').');
  const total = +res.headers.get('Content-Length') || 0;
  if (!res.body || !total) return res.blob();
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    onPct(got / total);
  }
  return new Blob(parts, { type: res.headers.get('Content-Type') || '' });
}

// Copies the sound track out of a video without re-encoding (no quality loss).
async function extractAudio(videoBlob, name) {
  const f = await getFFmpeg();
  const inPath = await mountInput(f, new File([videoBlob], 'dlsrc.mp4', { type: 'video/mp4' }), 'dlsrc.mp4');
  try {
    const code = await run(f, ['-hide_banner', '-y', '-i', inPath, '-vn', '-map', '0:a:0', '-c:a', 'copy', 'dl.m4a'], 0);
    if (code !== 0) throw new Error('Gagal memisahkan musik dari video.');
    const data = await f.readFile('dl.m4a');
    if (!data || !data.length) throw new Error('Video ini tidak punya suara.');
    return new File([data], name, { type: 'audio/mp4' });
  } finally {
    await unmountInput(f, 'dlsrc.mp4');
    await cleanup(f, ['dl.m4a']);
  }
}

// TikTok and Instagram mostly serve 720p or less, even as "HD". For real Full
// HD the video is rebuilt at 1080p: Lanczos scaling, a light sharpen to bring
// back edge detail, and a high-quality H.264 encode. The sound is copied as is.
// Videos that are already 1080p or more are left untouched.
const FULL_HD = 1080;

function videoInfo(blob) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    const url = URL.createObjectURL(blob);
    const done = (info) => { URL.revokeObjectURL(url); resolve(info); };
    v.muted = true;
    v.preload = 'metadata';
    v.onloadedmetadata = () => done({ w: v.videoWidth, h: v.videoHeight, d: v.duration });
    v.onerror = () => done(null);
    setTimeout(() => done(null), 15000);
    v.src = url;
  });
}

function fullHdSize(w, h) {
  const k = FULL_HD / Math.min(w, h);
  const even = (n) => Math.round(n / 2) * 2;
  return { w: even(w * k), h: even(h * k) };
}

let dlEncodeTotal = 0;
let dlLogHooked = null;

async function upscaleToFullHd(blob, info, name) {
  const f = await getFFmpeg();
  if (dlLogHooked !== f) {
    dlLogHooked = f;
    f.on('log', ({ message }) => {
      if (!dlEncodeTotal) return;
      const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(message);
      if (!m) return;
      const p = Math.min(1, (+m[1] * 3600 + +m[2] * 60 + +m[3]) / dlEncodeTotal);
      dlStatus(`Meningkatkan ke Full HD 1080p… ${Math.round(p * 100)}%`, 30 + p * 69);
    });
  }
  const size = fullHdSize(info.w, info.h);
  const inPath = await mountInput(f, new File([blob], 'dlhd.mp4', { type: 'video/mp4' }), 'dlhd.mp4');
  dlEncodeTotal = info.d || 0;
  try {
    const code = await run(f, [
      '-hide_banner', '-y', '-i', inPath,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', `scale=${size.w}:${size.h}:flags=lanczos,unsharp=5:5:0.7:5:5:0,format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
      '-profile:v', 'high', '-level', '4.2',
      '-c:a', 'copy', '-movflags', '+faststart', 'dlhd_out.mp4',
    ], 0);
    if (code !== 0) throw ffmpegError();
    const data = await f.readFile('dlhd_out.mp4');
    if (!data || !data.length) throw new Error('Hasil Full HD kosong.');
    return new File([data], name, { type: 'video/mp4' });
  } finally {
    dlEncodeTotal = 0;
    await unmountInput(f, 'dlhd.mp4');
    await cleanup(f, ['dlhd_out.mp4']);
  }
}

async function makeFullHd(blob, item) {
  const info = await videoInfo(blob);
  const original = new File([blob], item.name, { type: 'video/mp4' });
  if (!info || !info.w || !info.h) return original;
  if (Math.min(info.w, info.h) >= FULL_HD) {
    item.res = `${info.w}×${info.h} (asli)`;
    return original;
  }
  dlStatus('Meningkatkan ke Full HD 1080p…', 30);
  try {
    const file = await withEngineFallback(() => upscaleToFullHd(blob, info, item.name));
    const size = fullHdSize(info.w, info.h);
    item.res = `${size.w}×${size.h} (dari ${info.w}×${info.h})`;
    return file;
  } catch (err) {
    console.warn('Full HD upscale failed, keeping original', err);
    item.res = `${info.w}×${info.h} (asli, gagal ditingkatkan)`;
    return original;
  }
}

const MIME = { mp4: 'video/mp4', mp3: 'audio/mpeg', m4a: 'audio/mp4', jpg: 'image/jpeg' };

async function getItemFile(item) {
  const span = item.upscale ? 30 : 90;
  const blob = await dlFetch(item.url, (p) => dlStatus(`Mengunduh ${item.label}… ${Math.round(p * 100)}%`, p * span));
  if (item.upscale) return makeFullHd(blob, item);
  if (!item.extractAudio) {
    return new File([blob], item.name, { type: MIME[item.ext] || blob.type });
  }
  dlStatus('Memisahkan musik dari video…', 95);
  try {
    return await withEngineFallback(() => extractAudio(blob, item.name));
  } catch (err) {
    if (!item.fallback) throw err;
    console.warn('audio copy failed, using TikTok mp3', err);
    const mp3 = await dlFetch(item.fallback.url, (p) => dlStatus(`Mengunduh musik… ${Math.round(p * 100)}%`, p * 90));
    return new File([mp3], item.fallback.name, { type: 'audio/mpeg' });
  }
}

function saveFile(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/* ---------- UI ---------- */

function dlSelected(group) {
  const on = document.querySelector(`#${group} .chip.on`);
  return on ? on.dataset.v : '';
}

function bindSeg(group) {
  document.querySelectorAll(`#${group} .chip`).forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll(`#${group} .chip`).forEach((b) => {
        b.classList.toggle('on', b === btn);
        b.setAttribute('aria-pressed', String(b === btn));
      });
    });
  });
}

function renderResult(r) {
  const box = $('dlResult');
  box.textContent = '';
  const head = el('div', 'dl-head');
  if (r.cover) {
    const img = el('img');
    img.alt = '';
    img.src = r.cover;
    head.appendChild(img);
  }
  const info = el('div');
  if (r.author) info.appendChild(el('div', 't', r.author));
  if (r.title) info.appendChild(el('div', 'a', r.title.slice(0, 140)));
  if (r.musicTitle) info.appendChild(el('div', 'a', '🎵 ' + r.musicTitle));
  head.appendChild(info);
  box.appendChild(head);
  if (r.note) box.appendChild(el('p', 'hint', r.note));

  r.items.forEach((item) => {
    const row = el('div', 'dl-item');
    row.appendChild(el('span', 'dl-label', (item.kind === 'audio' ? '🎵 ' : item.kind === 'image' ? '🖼️ ' : '🎬 ') + item.label));
    const save = el('button', 'chip on', '💾 Simpan');
    save.type = 'button';
    save.addEventListener('click', () => dlRun(item, row, 'save'));
    row.appendChild(save);
    const edit = el('button', 'chip', item.kind === 'audio' ? '🎶 Pakai sbg lagu' : '✏️ Edit di sini');
    edit.type = 'button';
    edit.addEventListener('click', () => dlRun(item, row, 'edit'));
    row.appendChild(edit);
    box.appendChild(row);
  });
  box.hidden = false;
}

async function dlRun(item, row, action) {
  if (dl.busy || state.busy) return;
  dl.busy = true;
  dlError('');
  row.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try {
    if (!item.file) item.file = await getItemFile(item);
    const file = item.file;
    dlStatus(`Selesai · ${file.name} · ${item.res ? item.res + ' · ' : ''}${fmtSize(file.size)}`, 100);
    if (action === 'save') {
      saveFile(file);
      toast('Tersimpan ke folder Download. Tanpa watermark.');
    } else if (file.type.startsWith('audio')) {
      setMusic(file, dl.result && dl.result.musicTitle ? 'Lagu: ' + dl.result.musicTitle : '');
      toast(state.media ? 'Musik dipasang ke story kamu.' : 'Musik siap. Sekarang pilih foto / video di langkah 1.');
      $(state.media ? 'musicCard' : 'mediaPick').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      setMedia(file);
      toast('Video dibuka. Atur efek lalu ketuk Proses.');
      $('settings').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  } catch (err) {
    console.error(err);
    const msg = err && err.message ? err.message : String(err);
    dlError(/Failed to fetch|NetworkError|Load failed/i.test(msg)
      ? 'Koneksi terputus atau file diblokir server. Coba lagi.'
      : msg);
    dlStatus('', null);
  } finally {
    dl.busy = false;
    row.querySelectorAll('button').forEach((b) => { b.disabled = false; });
  }
}

async function onDlSubmit(e) {
  e.preventDefault();
  if (dl.busy) return;
  const url = dlCleanUrl($('dlUrl').value);
  const platform = dlPlatform(url);
  dlError('');
  $('dlResult').hidden = true;
  if (!url || !platform) {
    dlError('Tempel link video TikTok atau Instagram (Reels / postingan).');
    return;
  }
  const wantAudio = dlSelected('dlFormat') === 'audio';
  const hd = dlSelected('dlQuality') === 'hd';
  dl.busy = true;
  $('dlGo').disabled = true;
  dlStatus('Mencari video…', 5);
  try {
    let r;
    if (platform === 'tiktok') {
      try {
        r = await resolveTikTok(url, wantAudio, hd);
      } catch (err) {
        // Second route when tikwm is down, if the user set up a server.
        if (!cobaltConf().url) throw err;
        console.warn('tikwm failed, trying cobalt', err);
        r = await resolveCobalt(url, wantAudio, hd, platform);
      }
    } else {
      r = await resolveCobalt(url, wantAudio, hd, platform);
    }
    dl.result = r;
    renderResult(r);
    dlStatus('Siap diunduh. Pilih Simpan atau langsung edit.', null);
  } catch (err) {
    console.error(err);
    const msg = err && err.message ? err.message : String(err);
    dlError(/Failed to fetch|NetworkError|Load failed/i.test(msg) ? 'Tidak ada koneksi internet atau server sibuk. Coba lagi.' : msg);
    if (err && err.needsServer) $('dlServer').open = true;
    dlStatus('', null);
  } finally {
    dl.busy = false;
    $('dlGo').disabled = false;
  }
}

function initDownloader() {
  bindSeg('dlFormat');
  bindSeg('dlQuality');
  $('dlForm').addEventListener('submit', onDlSubmit);
  $('dlPaste').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) $('dlUrl').value = dlCleanUrl(text) || text.trim();
    } catch (_) {
      $('dlUrl').focus();
      toast('Tekan lama kolom link lalu pilih Tempel.');
    }
  });
  const conf = cobaltConf();
  $('dlCobaltUrl').value = conf.url === DEFAULT_COBALT.replace(/\/+$/, '') ? '' : conf.url;
  if (DEFAULT_COBALT) $('dlCobaltUrl').placeholder = 'Bawaan: ' + DEFAULT_COBALT;
  $('dlCobaltKey').value = conf.key;
  $('dlCobaltSave').addEventListener('click', () => {
    const u = $('dlCobaltUrl').value.trim();
    if (u && !/^https:\/\//i.test(u)) {
      toast('Alamat server harus diawali https://');
      return;
    }
    localStorage.setItem(COBALT_KEY, JSON.stringify({ url: u, key: $('dlCobaltKey').value.trim() }));
    toast(u ? 'Server disimpan.' : 'Server dihapus.');
  });

  // Opened with ?url=... (e.g. from a bookmark or shared link text).
  const params = new URLSearchParams(location.search);
  const shared = dlCleanUrl(params.get('url') || params.get('text') || '');
  if (dlPlatform(shared)) {
    $('dlUrl').value = shared;
    $('dlCard').scrollIntoView({ block: 'start' });
    toast('Link diterima. Pilih format lalu ketuk Ambil.');
  }
}

initDownloader();
