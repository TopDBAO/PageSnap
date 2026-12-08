'use strict';

const $ = (id) => document.getElementById(id);
const els = {
  video: $('cameraVideo'), frame: $('cameraFrame'), placeholder: $('cameraPlaceholder'),
  status: $('statusText'), cameraStatus: $('cameraStatus'), cameraError: $('cameraError'),
  modePill: $('modePill'), modeText: $('modeText'), start: $('startButton'), finish: $('finishButton'),
  pageCount: $('pageCount'), pageCountChip: $('pageCountChip'), captureState: $('captureState'),
  lastCapture: $('lastCapture'), pageGrid: $('pageGrid'), emptyPages: $('emptyPages'),
  clear: $('clearButton'), reviewFooter: $('reviewFooter'), reviewCount: $('reviewCount'),
  name: $('documentName'), summaryName: $('sessionSummaryName'), summaryMeta: $('sessionSummaryMeta'),
  enhancement: $('enhancement'), autoCrop: $('autoCropToggle'), shadow: $('shadowToggle'), cropEngine: $('cropEngineStatus'), sound: $('soundToggle'), wake: $('wakeToggle'), ocr: $('ocrToggle'),
  storage: $('storageText'), saveIndicator: $('saveIndicator'), toast: $('toast'), flash: $('captureFlash'),
  help: $('helpDialog'), helpButton: $('helpButton'), helpDone: $('helpDone'),
  export: $('exportDialog'), exportTitle: $('exportTitle'), exportStatus: $('exportStatus'),
  exportProgress: $('exportProgress'), exportHint: $('exportHint'), exportClose: $('exportClose'),
  folderButton: $('folderButton'), folderName: $('folderName'), loadEngine: $('loadCropEngineButton'), reprocess: $('reprocessButton')
};

const DB_NAME = 'pagesnap-local-v1';
const DB_VERSION = 1;
const MAX_OUTPUT_SIDE = 2200;
const SAMPLE_W = 80;
const SAMPLE_H = 60;
const SAMPLE_INTERVAL_MS = 180;
const STABLE_THRESHOLD = 2.9;
const SCENE_CHANGE_THRESHOLD = 7.8;
const STABLE_SAMPLES_REQUIRED = 4;

let db;
let stream = null;
let scanning = false;
let monitorHandle = 0;
let lastSampleAt = 0;
let previousSignature = null;
let captureBaseline = null;
let stableSamples = 0;
let changeSeen = false;
let captureBusy = false;
let pages = [];
let wakeLock = null;
let toastTimer = 0;
let exportBusy = false;
let selectedDirectory = null;
let lastCaptureDuration = 0;
let currentCaptureStart = 0;
let stableStartedAt = 0;
let captureAudioContext = null;
let pdfLibLoadPromise = null;
let tesseractLoadPromise = null;
let openCvLoadPromise = null;
let openCvUnavailable = false;
let lastProcessingInfo = { cropDetected: false, lightingEnhanced: false };

function request(method, store, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, method === 'get' || method === 'getAll' ? 'readonly' : 'readwrite');
    const req = value === undefined ? tx.objectStore(store)[method]() : tx.objectStore(store)[method](value);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Local save failed'));
  });
}

async function openDatabase() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, DB_VERSION);
    open.onupgradeneeded = () => {
      const database = open.result;
      if (!database.objectStoreNames.contains('pages')) database.createObjectStore('pages', { keyPath: 'id' });
      if (!database.objectStoreNames.contains('meta')) database.createObjectStore('meta', { keyPath: 'key' });
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error || new Error('Could not open local storage'));
  });
}

async function saveMeta(key, value) {
  await request('put', 'meta', { key, value });
}
async function getMeta(key) {
  const item = await request('get', 'meta', key);
  return item ? item.value : undefined;
}


function loadExternalGlobal(urls, globalName) {
  if (window[globalName]) return Promise.resolve(window[globalName]);
  const promiseKey = globalName === 'PDFLib' ? 'pdfLibLoadPromise' : 'tesseractLoadPromise';
  if (promiseKey === 'pdfLibLoadPromise' && pdfLibLoadPromise) return pdfLibLoadPromise;
  if (promiseKey === 'tesseractLoadPromise' && tesseractLoadPromise) return tesseractLoadPromise;
  const task = (async () => {
    let lastError;
    for (const url of urls) {
      try {
        await new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = url;
          script.async = true;
          script.onload = () => window[globalName] ? resolve() : reject(new Error(`${globalName} did not initialize`));
          script.onerror = () => reject(new Error(`Could not load ${globalName}`));
          document.head.appendChild(script);
        });
        return window[globalName];
      } catch (error) { lastError = error; }
    }
    throw lastError || new Error(`Could not load ${globalName}`);
  })();
  if (promiseKey === 'pdfLibLoadPromise') pdfLibLoadPromise = task;
  else tesseractLoadPromise = task;
  return task;
}

// OpenCV is loaded automatically when a scan session starts, but it never
// blocks the interface or camera startup. Newer @techstark builds expose cv as
// a Promise; older builds expose a runtime object that becomes ready later.
function isOpenCvReady(candidate = window.cv) {
  return !!(candidate && typeof candidate.then !== 'function' && candidate.Mat &&
    candidate.MatVector && candidate.findContours && candidate.getPerspectiveTransform &&
    candidate.warpPerspective && candidate.imread && candidate.imshow);
}

function waitForOpenCvRuntime(timeoutMs = 35000) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    let settled = false;
    let watchedPromise = null;
    let pollTimer = 0;
    const finish = (error, cv) => {
      if (settled) return;
      settled = true;
      clearTimeout(pollTimer);
      if (error) reject(error);
      else {
        window.cv = cv;
        resolve(cv);
      }
    };
    const check = () => {
      if (settled) return;
      const candidate = window.cv;
      if (isOpenCvReady(candidate)) return finish(null, candidate);
      if (candidate && typeof candidate.then === 'function' && candidate !== watchedPromise) {
        watchedPromise = candidate;
        Promise.resolve(candidate).then(cv => {
          if (isOpenCvReady(cv)) finish(null, cv);
          else if (!settled) finish(new Error('OpenCV initialized without the required page-detection functions'));
        }).catch(error => finish(error || new Error('OpenCV initialization failed')));
      }
      if (performance.now() - started >= timeoutMs) {
        return finish(new Error('OpenCV initialization timed out'));
      }
      pollTimer = setTimeout(check, 100);
    };
    check();
  });
}

function loadOpenCvScript(url, timeoutMs = 18000) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.dataset.pagesnapOpenCv = 'true';
    const timeout = setTimeout(() => {
      script.remove();
      reject(new Error('OpenCV script download timed out'));
    }, timeoutMs);
    script.onload = () => { clearTimeout(timeout); resolve(script); };
    script.onerror = () => { clearTimeout(timeout); script.remove(); reject(new Error('Could not download OpenCV')); };
    document.head.appendChild(script);
  });
}

function preloadOpenCv(forceRetry = false) {
  if (isOpenCvReady()) return Promise.resolve(window.cv);
  // Never start two copies of OpenCV at once. A forced retry only replaces a
  // previously completed failure, not a detector that is currently loading.
  if (openCvLoadPromise && !openCvUnavailable) return openCvLoadPromise;
  if (openCvUnavailable && !forceRetry) return Promise.resolve(null);
  if (forceRetry) openCvLoadPromise = null;

  openCvUnavailable = false;
  openCvLoadPromise = (async () => {
    const urls = [
      'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@5.0.0-release.1/dist/opencv.js',
      'https://unpkg.com/@techstark/opencv-js@5.0.0-release.1/dist/opencv.js',
      'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.12.0-release.1/dist/opencv.js'
    ];
    let lastError = null;
    const overallDeadline = performance.now() + 65000;
    for (const url of urls) {
      const remaining = overallDeadline - performance.now();
      if (remaining <= 1500) break;
      try {
        if (els.cropEngine) els.cropEngine.textContent = 'Loading page detection engine… camera remains available.';
        // A compatibility object is needed by older OpenCV.js builds. Promise-
        // based builds ignore it and are normalized in waitForOpenCvRuntime.
        const moduleConfig = window.Module || {};
        const previousRuntime = moduleConfig.onRuntimeInitialized;
        moduleConfig.onRuntimeInitialized = function () {
          if (typeof previousRuntime === 'function') {
            try { previousRuntime(); } catch (_) {}
          }
        };
        window.Module = moduleConfig;
        await loadOpenCvScript(url, Math.min(18000, overallDeadline - performance.now()));
        const cv = await waitForOpenCvRuntime(Math.max(1500, Math.min(18000, overallDeadline - performance.now())));
        if (!isOpenCvReady(cv)) throw new Error('OpenCV runtime is not ready');
        if (els.cropEngine) els.cropEngine.textContent = 'Page detector ready · automatic correction is active.';
        if (els.loadEngine) {
          els.loadEngine.hidden = true;
          els.loadEngine.disabled = false;
        }
        return cv;
      } catch (error) {
        lastError = error;
        // Prevent a failed Promise/object from poisoning the next CDN attempt.
        try { delete window.cv; } catch (_) { window.cv = undefined; }
        document.querySelectorAll('script[data-pagesnap-opencv="true"]').forEach(node => node.remove());
      }
    }
    openCvUnavailable = true;
    if (els.cropEngine) els.cropEngine.textContent = 'Page detector could not initialize. Retrying is available; images will not be silently described as corrected.';
    if (els.loadEngine) {
      els.loadEngine.hidden = false;
      els.loadEngine.disabled = false;
      els.loadEngine.textContent = 'Retry page detector';
    }
    console.error('PageSnap OpenCV unavailable:', lastError);
    return null;
  })();
  return openCvLoadPromise;
}

function showToast(message, duration = 2400) {
  els.toast.textContent = message;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), duration);
}

function setStatus(message, state = 'ready') {
  els.status.textContent = message;
  els.cameraStatus.classList.toggle('scanning', state === 'scanning');
  els.modePill.classList.toggle('active', state === 'scanning' || state === 'camera');
  els.modeText.textContent = state === 'scanning' ? 'Auto scan active' : state === 'camera' ? 'Camera ready' : 'Camera off';
  els.captureState.textContent = state === 'scanning' ? 'Scanning' : state === 'camera' ? 'Ready' : 'Paused';
}

function setSaveIndicator(saved) {
  els.saveIndicator.innerHTML = saved ? '<i></i> Saved on this device' : '<i style="background:#f3ba69"></i> Saving…';
}

function safeFileName(value) {
  const cleaned = (value || 'My book scan').trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/\s+/g, ' ').replace(/[. ]+$/g, '');
  return (cleaned || 'My book scan').slice(0, 80);
}

async function loadStoredPages() {
  const [storedPages, savedName] = await Promise.all([request('getAll', 'pages'), getMeta('documentName')]);
  pages = (storedPages || []).sort((a, b) => (a.order ?? a.createdAt) - (b.order ?? b.createdAt));
  if (savedName) els.name.value = savedName;
  updateSessionName();
  renderPages();
  updateStorageEstimate();
}

function updateSessionName() {
  const name = safeFileName(els.name.value);
  els.summaryName.textContent = `${name}.pdf`;
  els.summaryMeta.textContent = pages.length ? `${pages.length} saved page${pages.length === 1 ? '' : 's'} · autosaved` : 'Ready for your first page';
}

function renderPages() {
  els.pageGrid.innerHTML = '';
  els.pageCount.textContent = String(pages.length);
  els.pageCountChip.textContent = `${pages.length} page${pages.length === 1 ? '' : 's'}`;
  els.reviewCount.textContent = `${pages.length} page${pages.length === 1 ? '' : 's'}`;
  els.emptyPages.hidden = pages.length > 0;
  els.reviewFooter.hidden = pages.length === 0;
  els.clear.disabled = pages.length === 0;
  els.finish.disabled = pages.length === 0 || exportBusy;
  if (els.reprocess) els.reprocess.hidden = pages.length === 0;
  pages.forEach((page, index) => {
    const card = document.createElement('article');
    card.className = 'page-card';
    const image = document.createElement('img');
    const objectUrl = URL.createObjectURL(page.blob);
    image.src = objectUrl;
    image.alt = `Scanned page ${index + 1}`;
    image.loading = 'lazy';
    image.addEventListener('load', () => URL.revokeObjectURL(objectUrl), { once: true });
    card.appendChild(image);
    const footer = document.createElement('div');
    footer.className = 'page-card-footer';
    const title = document.createElement('div');
    title.className = 'page-card-title';
    title.textContent = `Page ${index + 1}`;
    footer.appendChild(title);
    const state = document.createElement('div');
    state.className = `page-card-state ${page.processing && page.processing.cropDetected ? 'success' : 'warning'}`;
    state.textContent = page.processing && page.processing.cropDetected
      ? 'Page cropped and straightened'
      : page.processing && page.processing.enginePending
        ? 'Detector was still loading · reprocess this page'
        : page.processing && page.processing.engineReady
          ? 'No clear page outline · original kept'
          : 'Not perspective-corrected';
    footer.appendChild(state);
    const actions = document.createElement('div');
    actions.className = 'page-card-actions';
    const left = makeMiniAction('←', 'Move page earlier', () => movePage(index, -1), index === 0);
    const right = makeMiniAction('→', 'Move page later', () => movePage(index, 1), index === pages.length - 1);
    const remove = makeMiniAction('×', 'Delete page', () => deletePage(index), false, 'delete');
    actions.append(left, right, remove);
    footer.appendChild(actions);
    card.appendChild(footer);
    els.pageGrid.appendChild(card);
  });
  updateSessionName();
}

function makeMiniAction(text, label, handler, disabled, extraClass = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `mini-action ${extraClass}`.trim();
  button.textContent = text;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.disabled = disabled;
  button.addEventListener('click', handler);
  return button;
}

async function persistOrder() {
  for (let i = 0; i < pages.length; i++) {
    pages[i].order = i;
    await request('put', 'pages', pages[i]);
  }
}

async function movePage(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= pages.length) return;
  [pages[index], pages[target]] = [pages[target], pages[index]];
  await persistOrder();
  renderPages();
}

async function deletePage(index) {
  const page = pages[index];
  if (!page) return;
  await request('delete', 'pages', page.id);
  pages.splice(index, 1);
  await persistOrder();
  renderPages();
  updateStorageEstimate();
  showToast(`Page ${index + 1} deleted`);
}

async function updateStorageEstimate() {
  const bytes = pages.reduce((total, page) => total + (page.blob && page.blob.size ? page.blob.size : 0), 0);
  const kb = bytes / 1024;
  const mb = bytes / (1024 * 1024);
  const savedSize = mb >= 1 ? `${mb.toFixed(2)} MB` : `${Math.max(1, Math.round(kb))} KB`;
  els.storage.textContent = `${savedSize} · ${pages.length} page${pages.length === 1 ? '' : 's'}`;
}

async function ensureCamera() {
  if (stream && stream.getVideoTracks().some(track => track.readyState === 'live')) return;
  els.cameraError.hidden = true;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('This browser cannot access the camera. Open PageSnap in a recent browser over HTTPS.');
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1440 },
        frameRate: { ideal: 30, max: 30 }
      }
    });
  } catch (error) {
    if (error && (error.name === 'OverconstrainedError' || error.name === 'ConstraintNotSatisfiedError')) {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'environment' } });
    } else {
      throw error;
    }
  }
  els.video.srcObject = stream;
  await els.video.play();
  els.frame.classList.add('live');
  setStatus('Camera ready', 'camera');
  const track = stream.getVideoTracks()[0];
  try {
    const capabilities = track.getCapabilities ? track.getCapabilities() : {};
    if (capabilities.focusMode && capabilities.focusMode.includes('continuous')) {
      await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    }
  } catch (_) { /* Autofocus controls differ by browser. */ }
}

function showCameraError(error) {
  const message = error && error.name === 'NotAllowedError'
    ? 'Camera permission was denied. Allow camera access in your browser settings, then tap Start scanning again.'
    : error && error.name === 'NotFoundError'
      ? 'No camera was found on this device.'
      : error && error.name === 'NotReadableError'
        ? 'The camera is busy in another app. Close other camera apps and try again.'
        : (error && error.message) || 'The camera could not be started.';
  els.cameraError.textContent = message;
  els.cameraError.hidden = false;
  setStatus('Camera unavailable', 'off');
}

function sampleFrame() {
  if (!els.video.videoWidth || !els.video.videoHeight) return null;
  const canvas = $('analysisCanvas');
  canvas.width = SAMPLE_W;
  canvas.height = SAMPLE_H;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(els.video, 0, 0, SAMPLE_W, SAMPLE_H);
  const rgba = context.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
  const data = new Uint8Array(SAMPLE_W * SAMPLE_H);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
    data[j] = (rgba[i] * 0.299 + rgba[i + 1] * 0.587 + rgba[i + 2] * 0.114) | 0;
  }
  return data;
}

function frameDifference(a, b) {
  if (!a || !b || a.length !== b.length) return 100;
  let total = 0;
  for (let i = 0; i < a.length; i++) total += Math.abs(a[i] - b[i]);
  return total / a.length;
}

// A lightweight paper/print heuristic. This is not page-edge detection; it
// merely avoids triggering on very dark or nearly featureless camera views.
function looksLikePage(signature) {
  if (!signature) return false;
  let sum = 0, sumSq = 0, bright = 0, dark = 0;
  for (let i = 0; i < signature.length; i++) {
    const value = signature[i];
    sum += value;
    sumSq += value * value;
    if (value > 155) bright++;
    if (value < 75) dark++;
  }
  const n = signature.length;
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  return mean > 105 && bright / n > 0.18 && dark / n < 0.35 && Math.sqrt(variance) > 16;
}

async function requestWakeLock() {
  if (!els.wake.checked || !('wakeLock' in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch (_) { /* Wake Lock is best-effort. */ }
}

async function releaseWakeLock() {
  if (wakeLock) {
    try { await wakeLock.release(); } catch (_) {}
    wakeLock = null;
  }
}

function primeAudio() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx && !captureAudioContext) captureAudioContext = new AudioCtx();
    if (captureAudioContext && captureAudioContext.state === 'suspended') void captureAudioContext.resume();
  } catch (_) { /* Sound is optional on browsers that block it. */ }
}

async function startScanning() {
  if (scanning) {
    scanning = false;
    cancelAnimationFrame(monitorHandle);
    els.start.querySelector('span').textContent = 'Resume scanning';
    els.start.querySelector('svg').innerHTML = '<path d="M8 5.8a2 2 0 0 1 3-1.73l8.5 4.9a2 2 0 0 1 0 3.46l-8.5 4.9A2 2 0 0 1 8 15.6z"/>';
    setStatus('Scanning paused', 'camera');
    await releaseWakeLock();
    showToast('Scanning paused. Your pages are saved.');
    return;
  }
  try {
    primeAudio();
    // Start downloading/initializing the detector in parallel with camera
    // permission and startup. The UI never waits for the WASM engine.
    const detectorTask = els.autoCrop.checked ? preloadOpenCv() : Promise.resolve(null);
    await ensureCamera();
    if (detectorTask) {
      detectorTask.then(engine => {
        if (engine) {
          if (els.cropEngine) els.cropEngine.textContent = 'Page detector ready · automatic correction is active.';
        } else if (els.cropEngine) {
          els.cropEngine.textContent = 'Page detector unavailable. Use Retry page detector; scans remain saved without perspective correction.';
        }
      }).catch(() => {});
    }
    scanning = true;
    stableSamples = 0;
    changeSeen = false;
    previousSignature = sampleFrame();
    // Preserve the previous captured-page baseline when resuming, so the current
    // page is not captured a second time just because scanning was paused.
    lastSampleAt = 0;
    els.start.querySelector('span').textContent = 'Pause scanning';
    els.start.querySelector('svg').innerHTML = '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>';
    setStatus('Hold page still…', 'scanning');
    if (els.autoCrop.checked && !isOpenCvReady() && els.cropEngine) els.cropEngine.textContent = 'Loading page detector in the background. The first correction may take longer.';
    await requestWakeLock();
    monitorHandle = requestAnimationFrame(monitorLoop);
    showToast('Auto scanning started. Hold the first page still.');
  } catch (error) {
    showCameraError(error);
  }
}

async function stopScanning() {
  scanning = false;
  cancelAnimationFrame(monitorHandle);
  await releaseWakeLock();
  if (stream) {
    stream.getTracks().forEach(track => track.stop());
    stream = null;
  }
  els.video.srcObject = null;
  els.frame.classList.remove('live');
  els.start.querySelector('span').textContent = 'Start scanning';
  els.start.querySelector('svg').innerHTML = '<path d="M8 5.8a2 2 0 0 1 3-1.73l8.5 4.9a2 2 0 0 1 0 3.46l-8.5 4.9A2 2 0 0 1 8 15.6z"/>';
  setStatus('Camera off', 'off');
}

function monitorLoop(now) {
  if (!scanning) return;
  if (now - lastSampleAt >= SAMPLE_INTERVAL_MS) {
    lastSampleAt = now;
    const current = sampleFrame();
    if (current) {
      const motion = frameDifference(previousSignature, current);
      if (captureBaseline) {
        const sceneChange = frameDifference(captureBaseline, current);
        if (sceneChange >= SCENE_CHANGE_THRESHOLD) changeSeen = true;
      }
      if (motion <= STABLE_THRESHOLD) {
        if (stableSamples === 0) stableStartedAt = performance.now();
        stableSamples++;
      } else {
        stableSamples = 0;
        stableStartedAt = 0;
      }
      previousSignature = current;

      const pageLike = looksLikePage(current);
      if (!captureBusy && stableSamples >= STABLE_SAMPLES_REQUIRED && (!captureBaseline || changeSeen) && pageLike) {
        currentCaptureStart = stableStartedAt || performance.now();
        void capturePage();
      } else if (!captureBusy && captureBaseline && !changeSeen) {
        setStatus('Page saved · show the next page', 'scanning');
      } else if (!captureBusy && stableSamples >= STABLE_SAMPLES_REQUIRED && !pageLike) {
        setStatus('Point at a well-lit book page…', 'scanning');
      } else if (!captureBusy && (stableSamples === 0 || stableSamples < STABLE_SAMPLES_REQUIRED)) {
        setStatus(captureBaseline ? 'Waiting for next page…' : 'Hold page still…', 'scanning');
      }
    }
  }
  monitorHandle = requestAnimationFrame(monitorLoop);
}

async function getCaptureBlob() {
  const track = stream && stream.getVideoTracks()[0];
  if (track && 'ImageCapture' in window) {
    try {
      const imageCapture = new ImageCapture(track);
      // Prefer the camera's higher-resolution still photo, but do not let a slow
      // browser camera hold up the fast-scanning workflow. Fall back after 1 s.
      const photo = await Promise.race([
        imageCapture.takePhoto(),
        new Promise(resolve => setTimeout(() => resolve(null), 1000))
      ]);
      if (photo && photo.size > 50000) return photo;
    } catch (_) { /* Not all browsers/phones support high-resolution still capture. */ }
  }
  const video = els.video;
  const canvas = document.createElement('canvas');
  const width = video.videoWidth || 1280;
  const height = video.videoHeight || 720;
  const scale = Math.min(1, MAX_OUTPUT_SIDE / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext('2d', { alpha: false }).drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise(resolve => canvas.toBlob(blob => resolve(blob), 'image/jpeg', 0.9));
}

function otsuThreshold(histogram, total) {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * histogram[i];
  let sumBackground = 0;
  let weightBackground = 0;
  let bestVariance = -1;
  let threshold = 165;
  for (let t = 0; t < 256; t++) {
    weightBackground += histogram[t];
    if (!weightBackground) continue;
    const weightForeground = total - weightBackground;
    if (!weightForeground) break;
    sumBackground += t * histogram[t];
    const meanBackground = sumBackground / weightBackground;
    const meanForeground = (sum - sumBackground) / weightForeground;
    const variance = weightBackground * weightForeground * (meanBackground - meanForeground) ** 2;
    if (variance > bestVariance) { bestVariance = variance; threshold = t; }
  }
  return Math.min(210, Math.max(105, threshold));
}

function orderQuad(points) {
  // Sort around the centroid first. Unlike min(x+y)/max(x+y) alone, this
  // avoids choosing the same point twice when the page is rotated steeply.
  const cx = points.reduce((sum, point) => sum + point.x, 0) / 4;
  const cy = points.reduce((sum, point) => sum + point.y, 0) / 4;
  const ordered = points.slice().sort((a, b) =>
    Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let first = 0;
  let best = Infinity;
  for (let i = 0; i < 4; i++) {
    const score = ordered[i].x + ordered[i].y;
    if (score < best) { best = score; first = i; }
  }
  return [0, 1, 2, 3].map(offset => ordered[(first + offset) % 4]);
}

function polygonArea(points) {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const next = points[(i + 1) % points.length];
    area += points[i].x * next.y - next.x * points[i].y;
  }
  return Math.abs(area / 2);
}

function quadGeometry(points) {
  const [tl, tr, br, bl] = points;
  const lengths = [
    Math.hypot(tr.x - tl.x, tr.y - tl.y),
    Math.hypot(br.x - bl.x, br.y - bl.y),
    Math.hypot(bl.x - tl.x, bl.y - tl.y),
    Math.hypot(br.x - tr.x, br.y - tr.y)
  ];
  const width = (lengths[0] + lengths[1]) / 2;
  const height = (lengths[2] + lengths[3]) / 2;
  const aspect = width / Math.max(1, height);
  const minSide = Math.min(...lengths);
  const angles = [];
  for (let i = 0; i < 4; i++) {
    const a = points[(i + 3) % 4];
    const b = points[i];
    const c = points[(i + 1) % 4];
    const v1 = { x: a.x - b.x, y: a.y - b.y };
    const v2 = { x: c.x - b.x, y: c.y - b.y };
    const cosine = (v1.x * v2.x + v1.y * v2.y) /
      Math.max(1, Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y));
    angles.push(Math.acos(Math.max(-1, Math.min(1, cosine))) * 180 / Math.PI);
  }
  return { width, height, aspect, minSide, angles };
}

function edgeSupport(points, edgeData, width, height) {
  let hits = 0;
  let samples = 0;
  for (let side = 0; side < 4; side++) {
    const a = points[side];
    const b = points[(side + 1) % 4];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    const count = Math.max(18, Math.min(100, Math.round(length / 8)));
    for (let i = 3; i < count - 3; i++) {
      const t = i / (count - 1);
      const x = Math.round(a.x + (b.x - a.x) * t);
      const y = Math.round(a.y + (b.y - a.y) * t);
      let found = false;
      for (let oy = -2; oy <= 2 && !found; oy++) {
        for (let ox = -2; ox <= 2; ox++) {
          const px = x + ox, py = y + oy;
          if (px >= 0 && py >= 0 && px < width && py < height && edgeData[py * width + px] > 0) {
            found = true;
            break;
          }
        }
      }
      if (found) hits++;
      samples++;
    }
  }
  return samples ? hits / samples : 0;
}

function detectPageQuad(cv, sourceCanvas) {
  // Work on a smaller frame for speed, but scale the chosen corners back to
  // the capture resolution before perspective correction.
  const maxDetectSide = 1100;
  const scale = Math.min(1, maxDetectSide / Math.max(sourceCanvas.width, sourceCanvas.height));
  const detectCanvas = document.createElement('canvas');
  detectCanvas.width = Math.max(1, Math.round(sourceCanvas.width * scale));
  detectCanvas.height = Math.max(1, Math.round(sourceCanvas.height * scale));
  detectCanvas.getContext('2d', { willReadFrequently: true })
    .drawImage(sourceCanvas, 0, 0, detectCanvas.width, detectCanvas.height);

  let src, gray, blurred, edges, cannyKernel, closeKernel, edgeDilated;
  const owned = [];
  const candidates = [];
  try {
    src = cv.imread(detectCanvas);
    gray = new cv.Mat();
    blurred = new cv.Mat();
    edges = new cv.Mat();
    edgeDilated = new cv.Mat();
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0);
    cv.Canny(blurred, edges, 35, 110);
    cannyKernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    cv.dilate(edges, edgeDilated, cannyKernel);

    const w = detectCanvas.width;
    const h = detectCanvas.height;
    const imageArea = w * h;
    const minArea = imageArea * 0.105;

    function addMaskCandidates(mask, sourceName) {
      const contours = new cv.MatVector();
      const hierarchy = new cv.Mat();
      owned.push(contours, hierarchy);
      cv.findContours(mask, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < contours.size(); i++) {
        const contour = contours.get(i);
        const contourArea = Math.abs(cv.contourArea(contour));
        if (contourArea < minArea || contourArea > imageArea * 0.985) {
          contour.delete();
          continue;
        }
        const perimeter = cv.arcLength(contour, true);
        const epsilonValues = [0.012, 0.018, 0.025, 0.034, 0.045];
        for (const epsilonRatio of epsilonValues) {
          const approx = new cv.Mat();
          cv.approxPolyDP(contour, approx, epsilonRatio * perimeter, true);
          if (approx.rows === 4 && cv.isContourConvex(approx)) {
            const raw = [];
            for (let j = 0; j < 4; j++) {
              const point = approx.intPtr(j, 0);
              raw.push({ x: point[0], y: point[1] });
            }
            const quad = orderQuad(raw);
            const areaRatio = polygonArea(quad) / imageArea;
            const geometry = quadGeometry(quad);
            const inside = quad.every(point => point.x >= 1 && point.y >= 1 && point.x < w - 1 && point.y < h - 1);
            const angleOK = geometry.angles.every(angle => angle >= 34 && angle <= 146);
            const shapeOK = geometry.aspect >= 0.36 && geometry.aspect <= 1.75;
            // In this app a capture represents one book page, not a two-page spread.
            // Very wide outlines covering most of the frame are likely the whole open book.
            const likelyTwoPageSpread = geometry.aspect > 1.38 && areaRatio > 0.66;
            const sizeOK = geometry.minSide >= Math.min(w, h) * 0.105;
            if (inside && angleOK && shapeOK && !likelyTwoPageSpread && sizeOK && areaRatio >= 0.12 && areaRatio <= 0.94) {
              const support = edgeSupport(quad, edgeDilated.data, w, h);
              const borderDistance = Math.min(...quad.flatMap(point => [point.x, point.y, w - point.x, h - point.y]));
              const borderPenalty = borderDistance < Math.min(w, h) * 0.025 ? 0.15 : 0;
              const parallelA = Math.abs((quad[1].x - quad[0].x) * (quad[2].y - quad[3].y) - (quad[1].y - quad[0].y) * (quad[2].x - quad[3].x));
              const parallelB = Math.abs((quad[3].x - quad[0].x) * (quad[2].y - quad[1].y) - (quad[3].y - quad[0].y) * (quad[2].x - quad[1].x));
              const parallelScore = 1 / (1 + (parallelA + parallelB) / Math.max(1, geometry.width * geometry.height));
              const widePagePenalty = geometry.aspect > 1.12 ? Math.min(0.28, (geometry.aspect - 1.12) * 0.48) : 0;
              const hugeRegionPenalty = areaRatio > 0.72 ? Math.min(0.16, (areaRatio - 0.72) * 0.70) : 0;
              const score = support * 0.82 + Math.min(areaRatio, 0.72) * 0.25 + parallelScore * 0.12 - borderPenalty - widePagePenalty - hugeRegionPenalty;
              candidates.push({ points: quad, areaRatio, support, score, sourceName, aspect: geometry.aspect });
            }
          }
          approx.delete();
        }
        contour.delete();
      }
    }

    // A page can be clearer in an edge map, a global threshold or a local
    // threshold depending on paper colour and room lighting. Evaluate all three.
    addMaskCandidates(edgeDilated, 'edges');

    const otsu = new cv.Mat();
    owned.push(otsu);
    cv.threshold(blurred, otsu, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    const otsuInverse = new cv.Mat();
    owned.push(otsuInverse);
    cv.threshold(blurred, otsuInverse, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);

    const blockSize = Math.max(21, Math.min(51, (Math.floor(Math.min(w, h) / 28) | 1)));
    const adaptive = new cv.Mat();
    owned.push(adaptive);
    cv.adaptiveThreshold(blurred, adaptive, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, blockSize, 9);
    const adaptiveInverse = new cv.Mat();
    owned.push(adaptiveInverse);
    cv.adaptiveThreshold(blurred, adaptiveInverse, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, blockSize, 9);

    closeKernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7));
    const masks = [otsu, otsuInverse, adaptive, adaptiveInverse];
    masks.forEach((mask, index) => {
      const closed = new cv.Mat();
      owned.push(closed);
      cv.morphologyEx(mask, closed, cv.MORPH_CLOSE, closeKernel, new cv.Point(-1, -1), 2);
      addMaskCandidates(closed, ['bright', 'dark', 'local-bright', 'local-dark'][index]);
    });

    candidates.sort((a, b) => b.score - a.score);
    if (!candidates.length) return null;
    const best = candidates[0];
    // A weak outline is more dangerous than saving the uncropped original.
    if (best.score < 0.34 || best.support < 0.07) return null;
    return best.points.map(point => ({ x: point.x / scale, y: point.y / scale }));
  } catch (error) {
    console.warn('PageSnap page detection failed:', error);
    return null;
  } finally {
    [src, gray, blurred, edges, cannyKernel, edgeDilated, closeKernel, ...owned].forEach(mat => {
      if (mat && typeof mat.delete === 'function') {
        try { mat.delete(); } catch (_) {}
      }
    });
  }
}

function perspectiveCorrectCanvas(cv, sourceCanvas) {
  const quad = detectPageQuad(cv, sourceCanvas);
  if (!quad) return { canvas: sourceCanvas, detected: false };
  const [tl, tr, br, bl] = quad;
  // Averaging opposite sides avoids stretching the page to whichever side
  // happens to be longest in a perspective view.
  const top = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const bottom = Math.hypot(br.x - bl.x, br.y - bl.y);
  const left = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  const right = Math.hypot(br.x - tr.x, br.y - tr.y);
  const width = (top + bottom) / 2;
  const height = (left + right) / 2;
  if (!Number.isFinite(width + height) || width < 240 || height < 240) {
    return { canvas: sourceCanvas, detected: false };
  }
  const outputScale = Math.min(1, MAX_OUTPUT_SIDE / Math.max(width, height));
  const outWidth = Math.max(1, Math.round(width * outputScale));
  const outHeight = Math.max(1, Math.round(height * outputScale));
  let src, srcPoints, dstPoints, transform, warped;
  try {
    src = cv.imread(sourceCanvas);
    srcPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y]);
    dstPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, outWidth - 1, 0, outWidth - 1, outHeight - 1, 0, outHeight - 1]);
    transform = cv.getPerspectiveTransform(srcPoints, dstPoints);
    warped = new cv.Mat();
    cv.warpPerspective(src, warped, transform, new cv.Size(outWidth, outHeight), cv.INTER_CUBIC, cv.BORDER_REPLICATE);
    const output = document.createElement('canvas');
    output.width = outWidth;
    output.height = outHeight;
    cv.imshow(output, warped);
    return { canvas: output, detected: true };
  } catch (error) {
    console.warn('PageSnap perspective correction failed:', error);
    return { canvas: sourceCanvas, detected: false };
  } finally {
    [src, srcPoints, dstPoints, transform, warped].forEach(mat => {
      if (mat && typeof mat.delete === 'function') {
        try { mat.delete(); } catch (_) {}
      }
    });
  }
}

function histogramPercentile(histogram, total, percentile) {
  const target = Math.max(0, Math.min(total - 1, Math.floor(total * percentile)));
  let accumulated = 0;
  for (let i = 0; i < 256; i++) {
    accumulated += histogram[i];
    if (accumulated > target) return i;
  }
  return 255;
}

function correctUnevenLightingJS(sourceCanvas) {
  // CPU-only fallback. Estimate the paper's broad illumination at low resolution,
  // then apply a restrained gain mainly to paper pixels, not dark printed ink.
  try {
    const scale = Math.min(1, 320 / Math.max(sourceCanvas.width, sourceCanvas.height));
    const smallCanvas = document.createElement('canvas');
    smallCanvas.width = Math.max(48, Math.round(sourceCanvas.width * scale));
    smallCanvas.height = Math.max(48, Math.round(sourceCanvas.height * scale));
    const smallContext = smallCanvas.getContext('2d', { willReadFrequently: true });
    smallContext.drawImage(sourceCanvas, 0, 0, smallCanvas.width, smallCanvas.height);
    const smallImage = smallContext.getImageData(0, 0, smallCanvas.width, smallCanvas.height);
    const w = smallCanvas.width, h = smallCanvas.height;
    const gray = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < smallImage.data.length; i += 4, p++) {
      gray[p] = Math.round(smallImage.data[i] * 0.299 + smallImage.data[i + 1] * 0.587 + smallImage.data[i + 2] * 0.114);
    }

    const stride = w + 1;
    const integral = new Float64Array((w + 1) * (h + 1));
    for (let y = 1; y <= h; y++) {
      let rowSum = 0;
      for (let x = 1; x <= w; x++) {
        rowSum += gray[(y - 1) * w + (x - 1)];
        integral[y * stride + x] = integral[(y - 1) * stride + x] + rowSum;
      }
    }

    const radius = Math.max(12, Math.round(Math.min(w, h) * 0.11));
    const background = new Uint8Array(w * h);
    const histogram = new Uint32Array(256);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - radius), y1 = Math.min(h, y + radius + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - radius), x1 = Math.min(w, x + radius + 1);
        const sum = integral[y1 * stride + x1] - integral[y0 * stride + x1] - integral[y1 * stride + x0] + integral[y0 * stride + x0];
        const value = Math.round(sum / Math.max(1, (x1 - x0) * (y1 - y0)));
        const at = y * w + x;
        background[at] = value;
        histogram[value]++;
      }
    }

    const low = histogramPercentile(histogram, background.length, 0.12);
    const high = histogramPercentile(histogram, background.length, 0.88);
    if (high - low < 18) return { canvas: sourceCanvas, enhanced: false };
    const target = Math.max(205, Math.min(230, histogramPercentile(histogram, background.length, 0.68)));

    const output = document.createElement('canvas');
    output.width = sourceCanvas.width;
    output.height = sourceCanvas.height;
    const outCtx = output.getContext('2d', { willReadFrequently: true });
    outCtx.drawImage(sourceCanvas, 0, 0);
    const image = outCtx.getImageData(0, 0, output.width, output.height);
    const data = image.data;
    for (let y = 0; y < output.height; y++) {
      const my = Math.min(h - 1, Math.round(y * (h - 1) / Math.max(1, output.height - 1)));
      for (let x = 0; x < output.width; x++) {
        const mx = Math.min(w - 1, Math.round(x * (w - 1) / Math.max(1, output.width - 1)));
        const bg = Math.max(70, background[my * w + mx]);
        const desiredGain = Math.max(0.84, Math.min(1.20, Math.pow(target / bg, 0.62)));
        const i = (y * output.width + x) * 4;
        const luma = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
        // Ink is much darker than its local paper background. Protect it from
        // the illumination gain so letters do not fade or become gray.
        const paperWeight = Math.max(0, Math.min(1, (luma - bg * 0.40) / Math.max(1, bg * 0.60)));
        const gain = 1 + (desiredGain - 1) * paperWeight;
        data[i] = Math.min(250, Math.round(data[i] * gain));
        data[i + 1] = Math.min(250, Math.round(data[i + 1] * gain));
        data[i + 2] = Math.min(250, Math.round(data[i + 2] * gain));
      }
    }
    outCtx.putImageData(image, 0, 0);
    return { canvas: output, enhanced: true };
  } catch (error) {
    console.warn('PageSnap built-in lighting correction failed:', error);
    return { canvas: sourceCanvas, enhanced: false };
  }
}

function correctUnevenLighting(cv, sourceCanvas) {
  if (!cv || !cv.createCLAHE) return correctUnevenLightingJS(sourceCanvas);
  let src, lab, channels, light, small, smallBlur, background, enhancedLight, clahe, merged, rgba;
  try {
    src = cv.imread(sourceCanvas);
    lab = new cv.Mat();
    channels = new cv.MatVector();
    cv.cvtColor(src, lab, cv.COLOR_RGBA2Lab);
    cv.split(lab, channels);
    light = channels.get(0);

    // Estimate broad illumination rather than simply increasing local contrast.
    const smallW = Math.max(32, Math.round(light.cols / 5));
    const smallH = Math.max(32, Math.round(light.rows / 5));
    small = new cv.Mat();
    smallBlur = new cv.Mat();
    background = new cv.Mat();
    cv.resize(light, small, new cv.Size(smallW, smallH), 0, 0, cv.INTER_AREA);
    cv.GaussianBlur(small, smallBlur, new cv.Size(31, 31), 0, 0, cv.BORDER_REPLICATE);
    cv.resize(smallBlur, background, new cv.Size(light.cols, light.rows), 0, 0, cv.INTER_LINEAR);

    const bgData = smallBlur.data;
    const histogram = new Uint32Array(256);
    for (let i = 0; i < bgData.length; i++) histogram[bgData[i]]++;
    const low = histogramPercentile(histogram, bgData.length, 0.10);
    const high = histogramPercentile(histogram, bgData.length, 0.90);
    if (high - low < 11) return { canvas: sourceCanvas, enhanced: false };
    const target = Math.max(220, Math.min(247, histogramPercentile(histogram, bgData.length, 0.82)));

    const lData = light.data;
    const illumination = background.data;
    for (let i = 0; i < lData.length; i++) {
      const bg = Math.max(55, illumination[i]);
      const gain = Math.max(0.82, Math.min(1.48, Math.pow(target / bg, 0.78)));
      lData[i] = Math.min(252, Math.round(lData[i] * gain));
    }

    // A mild CLAHE pass restores letter contrast after illumination balancing.
    enhancedLight = new cv.Mat();
    clahe = cv.createCLAHE(1.12, new cv.Size(8, 8));
    clahe.apply(light, enhancedLight);
    channels.set(0, enhancedLight);
    merged = new cv.Mat();
    cv.merge(channels, merged);
    rgba = new cv.Mat();
    cv.cvtColor(merged, rgba, cv.COLOR_Lab2RGBA);

    const output = document.createElement('canvas');
    output.width = sourceCanvas.width;
    output.height = sourceCanvas.height;
    cv.imshow(output, rgba);
    return { canvas: output, enhanced: true };
  } catch (error) {
    console.warn('PageSnap OpenCV lighting correction failed; using fallback:', error);
    return correctUnevenLightingJS(sourceCanvas);
  } finally {
    [src, lab, channels, light, small, smallBlur, background, enhancedLight, clahe, merged, rgba].forEach(mat => {
      if (mat && typeof mat.delete === 'function') {
        try { mat.delete(); } catch (_) {}
      }
    });
  }
}

async function processImage(blob) {
  if (!blob) throw new Error('The camera returned an empty image.');
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, MAX_OUTPUT_SIDE / Math.max(bitmap.width, bitmap.height));
  let canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  let ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close && bitmap.close();

  // If auto-correction is enabled, join the background engine load started by
  // the scanner. This avoids silently saving the first pages uncorrected just
  // because WASM was still initializing. Later captures reuse the ready engine.
  let cv = isOpenCvReady(window.cv) ? window.cv : null;
  let enginePending = false;
  if (els.autoCrop.checked && !cv && openCvLoadPromise) {
    // Preserve the fast capture rhythm. Give the already-running detector a
    // short chance to finish; if it is still loading, save the photo safely
    // and mark it for later reprocessing instead of blocking the scan session.
    try {
      const result = await Promise.race([
        openCvLoadPromise.then(engine => ({ engine })),
        new Promise(resolve => setTimeout(() => resolve({ pending: true }), 2400))
      ]);
      cv = result.engine || null;
      enginePending = !!result.pending;
    } catch (_) { cv = null; }
  }

  let cropDetected = false;
  let lightingEnhanced = false;
  if (cv && els.autoCrop.checked) {
    const corrected = perspectiveCorrectCanvas(cv, canvas);
    canvas = corrected.canvas;
    cropDetected = corrected.detected;
    ctx = canvas.getContext('2d', { willReadFrequently: true });
  }
  if (els.shadow.checked) {
    const correctedLighting = correctUnevenLighting(cv, canvas);
    canvas = correctedLighting.canvas;
    lightingEnhanced = correctedLighting.enhanced;
    ctx = canvas.getContext('2d', { willReadFrequently: true });
  }

  lastProcessingInfo = { cropDetected, lightingEnhanced, engineReady: !!cv };
  const mode = els.enhancement.value;
  if (mode === 'bw' || mode === 'gray') {
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = image.data;
    const histogram = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) {
      const gray = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
      histogram[gray]++;
    }
    const threshold = otsuThreshold(histogram, canvas.width * canvas.height);
    for (let i = 0; i < d.length; i += 4) {
      let gray = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
      gray = mode === 'bw' ? (gray > threshold ? 255 : 0) : Math.min(255, Math.max(0, gray));
      d[i] = d[i + 1] = d[i + 2] = gray;
    }
    ctx.putImageData(image, 0, 0);
  }
  // Auto mode deliberately avoids a second global contrast boost: it can clip
  // already-bright paper and erase fine text detail. Lighting balancing above
  // is the only automatic tonal change.
  const outputBlob = await new Promise((resolve, reject) => canvas.toBlob(result => result ? resolve(result) : reject(new Error('Could not process this page image.')), 'image/jpeg', mode === 'bw' ? 0.9 : 0.9));
  return { blob: outputBlob, cropDetected, lightingEnhanced, engineReady: !!cv, enginePending };
}

function playCaptureFeedback() {
  if (!els.sound.checked) return;
  try {
    primeAudio();
    if (captureAudioContext) {
      const audio = captureAudioContext;
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(880, audio.currentTime);
      oscillator.frequency.setValueAtTime(1174, audio.currentTime + 0.075);
      gain.gain.setValueAtTime(0.0001, audio.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.13, audio.currentTime + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.19);
      oscillator.connect(gain).connect(audio.destination);
      oscillator.start();
      oscillator.stop(audio.currentTime + 0.2);
    }
  } catch (_) { /* Audio feedback is optional. */ }
  if (navigator.vibrate) navigator.vibrate([60, 30, 60]);
}

async function capturePage() {
  if (captureBusy || !scanning) return;
  captureBusy = true;
  stableSamples = 0;
  stableStartedAt = 0;
  setStatus('Capturing page…', 'scanning');
  try {
    const raw = await getCaptureBlob();
    const processed = await processImage(raw);
    const record = {
      id: `p-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      blob: processed.blob,
      createdAt: Date.now(),
      order: pages.length,
      ocrText: null,
      cropDetected: processed.cropDetected,
      lightingEnhanced: processed.lightingEnhanced,
      processing: { cropDetected: processed.cropDetected, lightingEnhanced: processed.lightingEnhanced, engineReady: processed.engineReady, enginePending: processed.enginePending, processedAt: Date.now() }
    };
    setSaveIndicator(false);
    await request('put', 'pages', record);
    pages.push(record);
    renderPages();
    setSaveIndicator(true);
    updateStorageEstimate();
    lastCaptureDuration = (performance.now() - currentCaptureStart) / 1000;
    els.lastCapture.textContent = `${lastCaptureDuration.toFixed(1)}s`;
    $('captureFlash').classList.remove('flash');
    void $('captureFlash').offsetWidth;
    $('captureFlash').classList.add('flash');
    playCaptureFeedback();
    captureBaseline = sampleFrame();
    changeSeen = false;
    stableSamples = 0;
    stableStartedAt = 0;
    const results = [];
    if (els.autoCrop.checked) results.push(processed.cropDetected ? 'page cropped and straightened' : (processed.enginePending ? 'detector still loading · original kept for later reprocessing' : (processed.engineReady ? 'page outline not confident · original kept' : 'detector unavailable · original kept')));
    if (els.shadow.checked) results.push(processed.lightingEnhanced ? 'lighting balanced' : 'lighting correction not needed or unavailable');
    const correctionLabel = results.length ? ` · ${results.join(' · ')}` : '';
    setStatus(`Page ${pages.length} saved${correctionLabel} · show the next page`, 'scanning');
    els.captureState.textContent = 'Waiting';
    if (results.some(result => result.includes('original kept'))) {
      showToast(`Page ${pages.length} saved. ${results.join('; ')}.`, 3000);
    }
  } catch (error) {
    setStatus('Capture failed · hold still and retry', 'scanning');
    showToast(error.message || 'Page capture failed.');
    captureBaseline = sampleFrame();
    changeSeen = false;
    stableStartedAt = 0;
  } finally {
    captureBusy = false;
  }
}

async function reprocessSavedPages() {
  if (!pages.length || exportBusy) return;
  if (!els.autoCrop.checked) {
    showToast('Turn on Automatic page correction before reprocessing.', 3500);
    return;
  }
  const candidates = pages.filter(page => !(page.processing && page.processing.cropDetected));
  if (!candidates.length) {
    showToast('All saved pages already have perspective correction.', 3200);
    return;
  }
  const button = els.reprocess;
  if (button) { button.disabled = true; button.textContent = 'Loading detector…'; }
  try {
    const cv = await preloadOpenCv(true);
    if (!cv) {
      showToast('Page detector did not load. Your saved scans were not changed.', 4200);
      return;
    }
    if (!confirm(`Reprocess ${candidates.length} uncorrected saved page${candidates.length === 1 ? '' : 's'}? Existing pages with successful correction will be left untouched.`)) return;
    if (button) button.textContent = 'Reprocessing…';
    let correctedCount = 0;
    for (let i = 0; i < candidates.length; i++) {
      const current = candidates[i];
      if (button) button.textContent = `Processing ${i + 1}/${candidates.length}…`;
      const processed = await processImage(current.blob);
      const updated = {
        ...current,
        blob: processed.blob,
        cropDetected: processed.cropDetected,
        lightingEnhanced: processed.lightingEnhanced,
        processing: { cropDetected: processed.cropDetected, lightingEnhanced: processed.lightingEnhanced, engineReady: processed.engineReady, enginePending: processed.enginePending, processedAt: Date.now() }
      };
      await request('put', 'pages', updated);
      const index = pages.findIndex(page => page.id === current.id);
      if (index >= 0) pages[index] = updated;
      if (processed.cropDetected) correctedCount++;
    }
    renderPages();
    updateStorageEstimate();
    showToast(`${candidates.length} page${candidates.length === 1 ? '' : 's'} checked · ${correctedCount} successfully cropped`, 4200);
  } catch (error) {
    showToast(error.message || 'Could not reprocess the saved pages.', 4200);
  } finally {
    if (button) { button.disabled = false; button.textContent = 'Reprocess saved pages'; }
  }
}

async function clearAllPages() {
  if (!pages.length) return;
  if (!confirm(`Delete all ${pages.length} saved pages from this device?`)) return;
  const ids = pages.map(page => page.id);
  for (const id of ids) await request('delete', 'pages', id);
  pages = [];
  captureBaseline = null;
  previousSignature = null;
  renderPages();
  updateStorageEstimate();
  showToast('All pages cleared.');
}

function setExportProgress(progress, status) {
  els.exportProgress.style.width = `${Math.max(0, Math.min(100, progress))}%`;
  if (status) els.exportStatus.textContent = status;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function chooseExportFolder() {
  if (!('showDirectoryPicker' in window)) {
    showToast('Folder selection is not available in this browser. PDF downloads will go to your Downloads folder.');
    return;
  }
  try {
    selectedDirectory = await window.showDirectoryPicker({ mode: 'readwrite' });
    els.folderName.textContent = selectedDirectory.name || 'Folder selected';
    showToast(`Export folder set: ${selectedDirectory.name}`);
  } catch (error) {
    if (error && error.name !== 'AbortError') showToast('Could not select that folder.');
  }
}

async function writeToSelectedFolder(blob, filename) {
  if (!selectedDirectory) return false;
  try {
    const permission = await selectedDirectory.requestPermission({ mode: 'readwrite' });
    if (permission !== 'granted') return false;
    const handle = await selectedDirectory.getFileHandle(filename, { create: true });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    return true;
  } catch (_) {
    return false;
  }
}

function normalizeOcrText(text) {
  return (text || '').replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

async function addOcrLayer(pdfPage, blob, pageWidth, pageHeight, font, worker) {
  const result = await worker.recognize(blob);
  const bitmap = await createImageBitmap(blob);
  const sx = pageWidth / bitmap.width;
  const sy = pageHeight / bitmap.height;
  bitmap.close && bitmap.close();
  const lines = result && result.data && result.data.lines ? result.data.lines : [];
  for (const line of lines) {
    const text = normalizeOcrText(line.text);
    if (!text) continue;
    const bbox = line.bbox || { x0: 0, y0: 0, x1: 0, y1: 0 };
    const size = Math.max(4, Math.min(22, (bbox.y1 - bbox.y0) * sy * 0.84));
    const x = Math.max(0, bbox.x0 * sx);
    const y = Math.max(0, pageHeight - bbox.y1 * sy);
    // Near-transparent searchable text: images remain visually unchanged.
    pdfPage.drawText(text, {
      x, y, size, font, color: window.PDFLib.rgb(0, 0, 0), opacity: 0.001,
      maxWidth: Math.max(size, (bbox.x1 - bbox.x0) * sx), lineHeight: size
    });
  }
}

async function exportPdf() {
  if (exportBusy || !pages.length) return;
  const uncorrected = pages.filter(page => !(page.processing && page.processing.cropDetected)).length;
  if (uncorrected > 0 && els.autoCrop.checked) {
    const proceed = confirm(`${uncorrected} of ${pages.length} saved page${pages.length === 1 ? '' : 's'} do not have confirmed perspective correction. Use “Reprocess saved pages” first, or export these original/unverified images anyway?`);
    if (!proceed) return;
  }
  exportBusy = true;
  await stopScanning();
  els.finish.disabled = true;
  els.exportTitle.textContent = 'Preparing your PDF';
  els.exportHint.textContent = els.ocr.checked ? 'OCR is enabled. Text recognition may take a while for large books.' : 'Your pages are being combined into one PDF.';
  els.export.showModal();
  setExportProgress(2, 'Setting up the document…');
  let worker = null;
  let ocrWarning = false;
  try {
    if (!window.PDFLib) {
      setExportProgress(3, 'Loading the PDF engine…');
      await loadExternalGlobal([
        'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js',
        'https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js'
      ], 'PDFLib');
    }
    const { PDFDocument, StandardFonts } = window.PDFLib;
    const pdf = await PDFDocument.create();
    pdf.setTitle(safeFileName(els.name.value));
    pdf.setSubject('Pages scanned with PageSnap');
    pdf.setCreator('PageSnap');
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    if (els.ocr.checked) {
      try {
        if (!window.Tesseract) {
          setExportProgress(4, 'Loading the OCR engine…');
          await loadExternalGlobal([
            'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js',
            'https://unpkg.com/tesseract.js@5/dist/tesseract.min.js'
          ], 'Tesseract');
        }
        worker = await window.Tesseract.createWorker('eng', 1, {
            logger: message => {
              if (message.status === 'recognizing text' && Number.isFinite(message.progress)) {
                const total = pages.length || 1;
                setExportProgress(5 + (Math.max(0, Math.min(1, message.progress)) * 3), `Preparing OCR engine…`);
              }
            }
        });
      } catch (_) { ocrWarning = true; }
    }
    for (let i = 0; i < pages.length; i++) {
      const item = pages[i];
      setExportProgress(8 + (i / pages.length) * 88, `Adding page ${i + 1} of ${pages.length}…`);
      const bytes = await item.blob.arrayBuffer();
      const image = await pdf.embedJpg(bytes);
      const width = 595.28;
      const height = width * (image.height / image.width);
      const page = pdf.addPage([width, height]);
      page.drawImage(image, { x: 0, y: 0, width, height });
      if (worker) {
        try {
          setExportProgress(8 + ((i + 0.25) / pages.length) * 88, `Recognizing text on page ${i + 1} of ${pages.length}…`);
          await addOcrLayer(page, item.blob, width, height, font, worker);
        } catch (_) {
          ocrWarning = true;
        }
      }
    }
    if (worker) {
      try { await worker.terminate(); } catch (_) {}
      worker = null;
    }
    setExportProgress(97, 'Finishing the PDF…');
    const bytes = await pdf.save({ useObjectStreams: true });
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const filename = `${safeFileName(els.name.value)}.pdf`;
    const savedToFolder = await writeToSelectedFolder(blob, filename);
    if (!savedToFolder) downloadBlob(blob, filename);
    setExportProgress(100, savedToFolder ? 'PDF saved to your selected folder.' : 'Your PDF download is ready.');
    els.exportTitle.textContent = 'PDF created';
    els.exportHint.textContent = ocrWarning ? 'The PDF was created, but OCR could not finish for every page. The scanned page images are still included.' : (els.ocr.checked ? 'Searchable text was added where recognition succeeded.' : 'All scanned pages are included in one PDF.');
    showToast(savedToFolder ? 'PDF saved to your chosen folder.' : 'PDF exported. Check your Downloads folder.');
    els.exportClose.textContent = 'Done';
  } catch (error) {
    els.exportTitle.textContent = 'Export could not finish';
    setExportProgress(0, error.message || 'Something went wrong while creating the PDF.');
    els.exportHint.textContent = 'Your scanned pages are still saved in this browser. You can try exporting again.';
    els.exportClose.textContent = 'Close';
  } finally {
    if (worker) { try { await worker.terminate(); } catch (_) {} }
    exportBusy = false;
    els.finish.disabled = pages.length === 0;
  }
}

function handleNameChange() {
  updateSessionName();
  saveMeta('documentName', els.name.value).catch(() => {});
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

function wireEvents() {
  els.start.addEventListener('click', startScanning);
  els.finish.addEventListener('click', exportPdf);
  els.clear.addEventListener('click', clearAllPages);
  els.name.addEventListener('input', handleNameChange);
  els.folderButton && els.folderButton.addEventListener('click', chooseExportFolder);
  if (els.loadEngine) {
    els.loadEngine.addEventListener('click', async () => {
      els.loadEngine.disabled = true;
      els.loadEngine.textContent = 'Loading detector…';
      try {
        const engine = await preloadOpenCv(true);
        if (engine) showToast('Page detector is ready.');
        else showToast('Page detector could not load. Check the visible status and retry later.', 4200);
      } finally {
        els.loadEngine.disabled = false;
        if (isOpenCvReady()) els.loadEngine.hidden = true;
        else { els.loadEngine.hidden = false; els.loadEngine.textContent = 'Retry page detector'; }
      }
    });
  }
  if (els.reprocess) els.reprocess.addEventListener('click', reprocessSavedPages);
  els.helpButton.addEventListener('click', () => els.help.showModal());
  els.helpDone.addEventListener('click', () => els.help.close());
  document.querySelector('.close-modal').addEventListener('click', () => els.help.close());
  els.exportClose.addEventListener('click', () => els.export.close());
  document.querySelectorAll('.close-export').forEach(button => button.addEventListener('click', () => els.export.close()));
  els.wake.addEventListener('change', () => { if (scanning) { if (els.wake.checked) void requestWakeLock(); else void releaseWakeLock(); } });
  window.addEventListener('pagehide', () => {
    scanning = false;
    if (stream) stream.getTracks().forEach(track => track.stop());
    void releaseWakeLock();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && scanning && els.wake.checked && !wakeLock) void requestWakeLock();
  });
}

async function initialize() {
  wireEvents();
  try {
    db = await openDatabase();
    await loadStoredPages();
    const [savedOcr, savedCrop, savedShadow] = await Promise.all([getMeta('ocrEnabled'), getMeta('autoCropEnabled'), getMeta('shadowEnabled')]);
    if (savedOcr !== undefined) els.ocr.checked = !!savedOcr;
    if (savedCrop !== undefined) els.autoCrop.checked = !!savedCrop;
    if (savedShadow !== undefined) els.shadow.checked = !!savedShadow;
    els.ocr.addEventListener('change', () => saveMeta('ocrEnabled', els.ocr.checked).catch(() => {}));
    els.autoCrop.addEventListener('change', () => { saveMeta('autoCropEnabled', els.autoCrop.checked).catch(() => {}); if (els.autoCrop.checked) void preloadOpenCv(); });
    els.shadow.addEventListener('change', () => saveMeta('shadowEnabled', els.shadow.checked).catch(() => {}));
    setSaveIndicator(true);
  } catch (error) {
    els.storage.textContent = 'Unavailable';
    showToast('Local autosave is unavailable. Try a recent browser with site storage enabled.', 4500);
  }
  registerServiceWorker();
  setStatus('Camera off', 'off');
  // OpenCV is deliberately NOT loaded at startup. It is optional and user-triggered.
}

initialize();
