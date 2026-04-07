import '@google/model-viewer';
import { buildPreviewFromFolder, buildPreviewFromZip, folderToZipFile } from './gltfBundlePreview.js';

const $ = (id) => document.getElementById(id);

const fileInput = $('file');
const folderInput = $('folder');
const fileNameEl = $('fileName');
const convertBtn = $('convert');
const ratioInput = $('ratio');
const ratioVal = $('ratioVal');
const ratioDown = $('ratioDown');
const ratioUp = $('ratioUp');
const texMaxInput = $('texMax');
const texMaxVal = $('texMaxVal');
const texDown = $('texDown');
const texUp = $('texUp');
const qualityInput = $('quality');
const qualityVal = $('qualityVal');
const qualityDown = $('qualityDown');
const qualityUp = $('qualityUp');
const dracoStrengthInput = $('dracoStrength');
const dracoStrengthVal = $('dracoStrengthVal');
const dracoDown = $('dracoDown');
const dracoUp = $('dracoUp');
const targetKBInput = $('targetKB');
const phaseEl = $('phase');
const progressPct = $('progressPct');
const progressFill = $('progressFill');
const statsEl = $('stats');
const outputSettingsHint = $('outputSettingsHint');
const outputDiskEnabled = $('outputDiskEnabled');
const outputPathInput = $('outputPathInput');
const serverCwdDisplay = $('serverCwdDisplay');
const outputResolvedPreview = $('outputResolvedPreview');
const outputSaveSettings = $('outputSaveSettings');
const outputResetDefault = $('outputResetDefault');
const stOutputDir = $('stOutputDir');
const stSavedPath = $('stSavedPath');
const mvOriginal = $('mvOriginal');
const mvConverted = $('mvConverted');

/** @type {() => void} */
let cleanupOriginal = () => {};
/** @type {string | null} */
let convertedObjectUrl = null;
/** @type {File | null} */
let currentFile = null;

function setOutputFormDisabled(disabled) {
  if (outputDiskEnabled) outputDiskEnabled.disabled = disabled;
  if (outputPathInput) outputPathInput.disabled = disabled;
  if (outputSaveSettings) outputSaveSettings.disabled = disabled;
  if (outputResetDefault) outputResetDefault.disabled = disabled;
}

function applyOutputLocationToForm(j) {
  const locked = Boolean(j.envLocked);
  if (outputSettingsHint) {
    outputSettingsHint.textContent = j.hint || '';
  }
  if (outputDiskEnabled) {
    outputDiskEnabled.checked = locked ? Boolean(j.diskSave) : Boolean(j.formEnabled);
  }
  if (outputPathInput) {
    if (locked) {
      outputPathInput.value = j.outputDir || '';
      outputPathInput.placeholder = '由环境变量指定';
    } else {
      outputPathInput.value = j.formPath || '';
      outputPathInput.placeholder = `留空 = 默认 ${j.defaultFolderName ?? 'converted-output'}（相对工作目录）`;
    }
  }
  if (serverCwdDisplay) {
    serverCwdDisplay.textContent = j.serverCwd || '—';
  }
  if (outputResolvedPreview) {
    outputResolvedPreview.textContent = j.diskSave && j.outputDir ? j.outputDir : '（不写盘）';
  }
  if (stOutputDir) {
    stOutputDir.textContent = j.diskSave && j.outputDir ? j.outputDir : '（未启用写盘）';
  }
  setOutputFormDisabled(locked);
}

function loadOutputLocation() {
  return fetch('/api/output-location')
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((j) => {
      applyOutputLocationToForm(j);
      return j;
    })
    .catch(() => {
      if (outputSettingsHint) {
        outputSettingsHint.textContent = '无法连接后端，请确认已启动服务。';
      }
      setOutputFormDisabled(true);
    });
}

loadOutputLocation();

if (outputSaveSettings) {
  outputSaveSettings.addEventListener('click', () => {
    const body = {
      enabled: outputDiskEnabled?.checked !== false,
      path: outputPathInput?.value?.trim() || '',
    };
    fetch('/api/output-location', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
      .then((r) => r.json().then((j) => ({ ok: r.ok, status: r.status, j })))
      .then(({ ok, status, j }) => {
        if (!ok) {
          alert(j?.error || `保存失败 HTTP ${status}`);
          return;
        }
        return loadOutputLocation();
      })
      .catch(() => alert('保存失败：网络错误'));
  });
}

if (outputResetDefault) {
  outputResetDefault.addEventListener('click', () => {
    if (outputDiskEnabled) outputDiskEnabled.checked = true;
    if (outputPathInput) outputPathInput.value = '';
    fetch('/api/output-location', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, path: '' }),
    })
      .then((r) => r.json().then((j) => ({ ok: r.ok, status: r.status, j })))
      .then(({ ok, status, j }) => {
        if (!ok) {
          alert(j?.error || `恢复失败 HTTP ${status}`);
          return;
        }
        return loadOutputLocation();
      })
      .catch(() => alert('恢复失败：网络错误'));
  });
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function setPhase(text) {
  phaseEl.textContent = text;
}

function setProgress(loaded, total) {
  if (!total || total <= 0) {
    progressFill.style.width = '0%';
    progressPct.textContent = '';
    return;
  }
  const pct = Math.min(100, Math.round((loaded / total) * 100));
  progressFill.style.width = `${pct}%`;
  progressPct.textContent = `${pct}%`;
}

function revoke(url) {
  if (url) URL.revokeObjectURL(url);
}

/**
 * @param {import('@google/model-viewer').ModelViewerElement} viewer
 * @param {string} blobUrl
 */
function assignModelSrc(viewer, blobUrl) {
  viewer.removeAttribute('src');
  viewer.src = '';
  queueMicrotask(() => {
    viewer.src = blobUrl;
  });
}

function isZipFile(file) {
  const n = file.name.toLowerCase();
  return n.endsWith('.zip') || file.type === 'application/zip' || file.type === 'application/x-zip-compressed';
}

function clampRatio(n) {
  const x = Math.min(1, Math.max(0.005, n));
  return Math.round(x * 200) / 200;
}

function setRatioValue(n) {
  const v = clampRatio(n);
  ratioInput.value = String(v);
  ratioVal.textContent = String(v);
}

function clampTexMax(n) {
  return Math.min(4096, Math.max(32, Math.round(n / 32) * 32));
}

function setTexMaxValue(n) {
  const v = clampTexMax(n);
  texMaxInput.value = String(v);
  texMaxVal.textContent = String(v);
}

function clampQuality(n) {
  const x = Math.min(75, Math.max(1, n));
  return Math.round(x);
}

function setQualityValue(n) {
  const v = clampQuality(n);
  qualityInput.value = String(v);
  qualityVal.textContent = String(v);
}

function clampDracoStrength(n) {
  return Math.min(100, Math.max(0, Math.round(n)));
}

function setDracoStrengthValue(n) {
  const v = clampDracoStrength(n);
  dracoStrengthInput.value = String(v);
  dracoStrengthVal.textContent = String(v);
}

ratioInput.addEventListener('input', () => {
  setRatioValue(parseFloat(ratioInput.value) || 0.18);
});
texMaxInput.addEventListener('input', () => {
  setTexMaxValue(parseInt(texMaxInput.value, 10) || 512);
});
qualityInput.addEventListener('input', () => {
  setQualityValue(parseInt(qualityInput.value, 10) || 75);
});

ratioDown.addEventListener('click', () => {
  setRatioValue(parseFloat(ratioInput.value) - 0.005);
});
ratioUp.addEventListener('click', () => {
  setRatioValue(parseFloat(ratioInput.value) + 0.005);
});
texDown.addEventListener('click', () => {
  setTexMaxValue(parseInt(texMaxInput.value, 10) - 32);
});
texUp.addEventListener('click', () => {
  setTexMaxValue(parseInt(texMaxInput.value, 10) + 32);
});
qualityDown.addEventListener('click', () => {
  setQualityValue(parseInt(qualityInput.value, 10) - 5);
});
qualityUp.addEventListener('click', () => {
  setQualityValue(parseInt(qualityInput.value, 10) + 5);
});
dracoDown.addEventListener('click', () => {
  setDracoStrengthValue(parseInt(dracoStrengthInput.value, 10) - 10);
});
dracoUp.addEventListener('click', () => {
  setDracoStrengthValue(parseInt(dracoStrengthInput.value, 10) + 10);
});
dracoStrengthInput.addEventListener('input', () => {
  setDracoStrengthValue(parseInt(dracoStrengthInput.value, 10) || 50);
});

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (!file) return;

  folderInput.value = '';
  cleanupOriginal();
  cleanupOriginal = () => {};
  revoke(convertedObjectUrl);
  convertedObjectUrl = null;
  currentFile = file;
  fileNameEl.textContent = file.name;
  convertBtn.disabled = false;
  statsEl.hidden = true;

  mvConverted.removeAttribute('src');
  mvConverted.src = '';

  const name = file.name.toLowerCase();

  if (name.endsWith('.gltf')) {
    currentFile = null;
    convertBtn.disabled = true;
    fileInput.value = '';
    fileNameEl.textContent = '未选择文件';
    alert(
      '单独的 .gltf 无法在浏览器里加载 textures/ 等外部资源。\n请：\n1）导出为单个 GLB，或\n2）把整个资源目录打成 ZIP 后上传。'
    );
    setPhase('就绪');
    return;
  }

  try {
    if (isZipFile(file)) {
      setPhase('解析 ZIP…');
      const { viewerSrc, revokeAll } = await buildPreviewFromZip(file);
      cleanupOriginal = revokeAll;
      assignModelSrc(mvOriginal, viewerSrc);
    } else if (name.endsWith('.glb')) {
      const u = URL.createObjectURL(file);
      cleanupOriginal = () => URL.revokeObjectURL(u);
      assignModelSrc(mvOriginal, u);
    } else {
      currentFile = null;
      convertBtn.disabled = true;
      fileInput.value = '';
      fileNameEl.textContent = '未选择文件';
      alert('请上传 .glb 或 .zip（内含 .gltf 与贴图/.bin）');
      setPhase('就绪');
      return;
    }
  } catch (e) {
    currentFile = null;
    convertBtn.disabled = true;
    fileInput.value = '';
    fileNameEl.textContent = '未选择文件';
    cleanupOriginal();
    cleanupOriginal = () => {};
    setPhase('就绪');
    alert(e instanceof Error ? e.message : String(e));
    return;
  }

  const onOriginalLoad = () => {
    mvOriginal.resetView?.();
  };
  mvOriginal.addEventListener('load', onOriginalLoad, { once: true });

  mvOriginal.closest('.panel')?.scrollIntoView({ behavior: 'smooth', block: 'center' });

  setPhase('已加载原始模型');
  setProgress(0, 0);
});

folderInput.addEventListener('change', async () => {
  const list = folderInput.files;
  if (!list?.length) return;

  fileInput.value = '';
  cleanupOriginal();
  cleanupOriginal = () => {};
  revoke(convertedObjectUrl);
  convertedObjectUrl = null;
  statsEl.hidden = true;
  mvConverted.removeAttribute('src');
  mvConverted.src = '';

  const first = (list[0].webkitRelativePath || list[0].name).replace(/\\/g, '/');
  const rootName = first.split('/')[0] || 'model';
  const zipSafe = rootName.replace(/[^\w.-]+/g, '_') || 'gltf-bundle';
  const zipName = `${zipSafe}.zip`;

  try {
    setPhase('读取文件夹…');
    const { viewerSrc, revokeAll } = await buildPreviewFromFolder(list);
    cleanupOriginal = revokeAll;
    assignModelSrc(mvOriginal, viewerSrc);

    setPhase('打包 ZIP（上传用）…');
    currentFile = await folderToZipFile(list, zipName);
    fileNameEl.textContent = `文件夹「${rootName}」→ ${zipName}（${formatBytes(currentFile.size)}）`;
    convertBtn.disabled = false;

    const onOriginalLoad = () => {
      mvOriginal.resetView?.();
    };
    mvOriginal.addEventListener('load', onOriginalLoad, { once: true });
    mvOriginal.closest('.panel')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setPhase('已加载原始模型');
    setProgress(0, 0);
  } catch (e) {
    currentFile = null;
    convertBtn.disabled = true;
    folderInput.value = '';
    fileNameEl.textContent = '未选择文件';
    cleanupOriginal();
    cleanupOriginal = () => {};
    setPhase('就绪');
    alert(e instanceof Error ? e.message : String(e));
  }
});

convertBtn.addEventListener('click', () => {
  if (!currentFile) return;

  const ratio = ratioInput.value;
  const texMax = texMaxInput.value;
  const quality = qualityInput.value;
  const dracoStrength = dracoStrengthInput.value;
  const fd = new FormData();
  fd.append('model', currentFile, currentFile.name);

  let url = `/api/convert?ratio=${encodeURIComponent(ratio)}&texMax=${encodeURIComponent(
    texMax
  )}&quality=${encodeURIComponent(quality)}&dracoStrength=${encodeURIComponent(dracoStrength)}`;

  const requestedTargetKB = targetKBInput?.value?.trim?.() ?? '';
  if (requestedTargetKB !== '') {
    url += `&targetKB=${encodeURIComponent(requestedTargetKB)}&preserveTextures=false&allowTextureReencode=true`;
  }

  const xhr = new XMLHttpRequest();
  xhr.open('POST', url);
  xhr.responseType = 'arraybuffer';

  xhr.upload.onloadstart = () => {
    setPhase('上传中…');
    setProgress(0, 1);
  };
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable) {
      setPhase('上传中…');
      setProgress(e.loaded, e.total);
    }
  };
  xhr.upload.onloadend = () => {
    if (xhr.readyState !== XMLHttpRequest.DONE) {
      setPhase('转换中…');
      setProgress(0, 0);
      progressFill.style.width = '50%';
      progressPct.textContent = '…';
    }
  };

  xhr.onprogress = (e) => {
    if (e.lengthComputable && e.total > 0) {
      setPhase('下载结果…');
      setProgress(e.loaded, e.total);
    }
  };

  xhr.onload = () => {
    progressFill.style.width = '100%';
    progressPct.textContent = '100%';

    if (xhr.status < 200 || xhr.status >= 300) {
      let msg = `HTTP ${xhr.status}`;
      try {
        const t = new TextDecoder().decode(xhr.response);
        const j = JSON.parse(t);
        if (j.error) msg = j.error;
        if (j.detail) msg += `: ${j.detail}`;
        if (j.hint) msg += `\n\n${j.hint}`;
      } catch {
        // ignore
      }
      setPhase('失败');
      alert(msg);
      return;
    }

    const outBytes = Number(xhr.getResponseHeader('X-Output-Bytes') || '0');
    const inBytes = Number(xhr.getResponseHeader('X-Original-Bytes') || String(currentFile.size));
    const cr = xhr.getResponseHeader('X-Compression-Ratio') || '0';
    const triB = xhr.getResponseHeader('X-Triangles-Before') || '—';
    const triA = xhr.getResponseHeader('X-Triangles-After') || '—';
    const vtxB = xhr.getResponseHeader('X-Vertices-Before') || '—';
    const vtxA = xhr.getResponseHeader('X-Vertices-After') || '—';

    const r = Number(cr);
    const savedPct =
      r > 0 && r <= 1 ? `${((1 - r) * 100).toFixed(1)}%` : r > 1 ? `（增大 ${((r - 1) * 100).toFixed(1)}%）` : '—';

    $('stOriginal').textContent = formatBytes(inBytes);
    $('stOutput').textContent = formatBytes(outBytes);
    $('stRatio').textContent = cr;
    $('stSaved').textContent = savedPct;
    $('stTri').textContent = `${triB} → ${triA}`;
    $('stVtx').textContent = `${vtxB} → ${vtxA}`;

    const savedHdr = xhr.getResponseHeader('X-Saved-Path');
    let savedAbs = '';
    if (savedHdr) {
      try {
        savedAbs = decodeURIComponent(savedHdr);
      } catch {
        savedAbs = savedHdr;
      }
    }
    if (stSavedPath) {
      stSavedPath.textContent = savedAbs || '（本次未写入磁盘，见上方说明）';
    }

    const stTarget = $('stTarget');
    let targetMetHdr = null;
    let tkHdr = null;
    if (stTarget) {
      tkHdr = xhr.getResponseHeader('X-Target-KB-Requested');
      const met = xhr.getResponseHeader('X-Target-Met');
      const att = xhr.getResponseHeader('X-Compress-Attempts');
      targetMetHdr = met;
      if (tkHdr != null && met != null && att != null) {
        stTarget.textContent =
          met === '1'
            ? `≤ ${tkHdr} KB · ${att} 次尝试后达标`
            : `目标 ≤ ${tkHdr} KB · ${att} 次尝试后仍超出（已为极限最小结果）`;
      } else if (requestedTargetKB !== '') {
        stTarget.textContent = `已填写「${requestedTargetKB}」，但响应无目标头 — 请用 http://localhost:3001/ 打开页（与后端同端口）并重启服务端，或重新 npm run build`;
      } else {
        stTarget.textContent = '—（未填写目标）';
      }
    }

    statsEl.hidden = false;

    revoke(convertedObjectUrl);
    const blob = new Blob([xhr.response], { type: 'model/gltf-binary' });
    convertedObjectUrl = URL.createObjectURL(blob);
    // 左侧「原始模型」保持用户加载的源文件预览；仅右侧展示转换结果
    assignModelSrc(mvConverted, convertedObjectUrl);
    mvConverted.addEventListener('load', () => mvConverted.resetView?.(), { once: true });

    if (targetMetHdr === '0' && tkHdr != null) {
      setPhase(`完成 · 未达目标体积（当前 ${formatBytes(outBytes)}，目标 ≤ ${tkHdr} KB）`);
    } else {
      setPhase('完成（左侧仍为原始，右侧为转换后）');
    }
    loadOutputLocation();
  };

  xhr.onerror = () => {
    setPhase('网络错误');
    alert('请求失败，请确认后端已启动（npm run start）。');
  };

  xhr.send(fd);
});
