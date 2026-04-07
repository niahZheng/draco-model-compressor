import { unzipSync, zipSync } from './vendor/fflate-browser.js';

function dirname(zipPath) {
  const n = zipPath.replace(/\\/g, '/');
  const i = n.lastIndexOf('/');
  return i >= 0 ? n.slice(0, i) : '';
}

/**
 * @param {string} baseDir
 * @param {string} uri
 */
function resolveRel(baseDir, uri) {
  if (!uri || /^data:/i.test(uri) || /^https?:/i.test(uri) || /^blob:/i.test(uri)) {
    return null;
  }
  let decoded = uri;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    // keep raw
  }
  const base = baseDir ? `${baseDir.replace(/\\/g, '/')}/` : '';
  const raw = `${base}${decoded}`.split('/');
  const stack = [];
  for (const p of raw) {
    if (p === '' || p === '.') continue;
    if (p === '..') stack.pop();
    else stack.push(p);
  }
  return stack.join('/');
}

/**
 * @param {string} p
 */
function mimeForPath(p) {
  const l = p.toLowerCase();
  if (l.endsWith('.png')) return 'image/png';
  if (l.endsWith('.jpg') || l.endsWith('.jpeg')) return 'image/jpeg';
  if (l.endsWith('.webp')) return 'image/webp';
  return 'application/octet-stream';
}

/**
 * @param {Record<string, Uint8Array>} files
 * @param {string} resolved
 */
function getEntry(files, resolved) {
  const n = resolved.replace(/\\/g, '/').replace(/^\/+/, '');
  const direct = files[n];
  if (direct) return direct;
  const lower = n.toLowerCase();
  const hit = Object.keys(files).find(
    (k) => !k.endsWith('/') && k.replace(/\\/g, '/').toLowerCase() === lower
  );
  return hit ? files[hit] : undefined;
}

/**
 * @param {unknown} o
 * @param {Set<string>} out
 */
function collectUriStrings(o, out) {
  if (!o || typeof o !== 'object') return;
  if (Array.isArray(o)) {
    for (const x of o) collectUriStrings(x, out);
    return;
  }
  if (typeof o.uri === 'string' && !/^data:/i.test(o.uri) && !/^https?:/i.test(o.uri) && !/^blob:/i.test(o.uri)) {
    out.add(o.uri);
  }
  for (const v of Object.values(o)) collectUriStrings(v, out);
}

/**
 * @param {unknown} o
 * @param {Map<string, string>} map
 */
function rewriteUris(o, map) {
  if (!o || typeof o !== 'object') return;
  if (Array.isArray(o)) {
    for (const x of o) rewriteUris(x, map);
    return;
  }
  if (typeof o.uri === 'string' && map.has(o.uri)) {
    o.uri = map.get(o.uri);
  }
  for (const v of Object.values(o)) rewriteUris(v, map);
}

/**
 * @param {Record<string, Uint8Array>} rawFiles
 * @returns {{ viewerSrc: string; revokeAll: () => void }}
 */
export function buildPreviewFromPathMap(rawFiles) {
  /** @type {Record<string, Uint8Array>} */
  const files = {};
  for (const [k, v] of Object.entries(rawFiles)) {
    const p = k.replace(/\\/g, '/');
    if (p.endsWith('/') || p.includes('__MACOSX')) continue;
    files[p] = v;
  }

  const paths = Object.keys(files);
  const gltfPaths = paths.filter((p) => p.toLowerCase().endsWith('.gltf'));
  const glbPaths = paths.filter((p) => p.toLowerCase().endsWith('.glb'));

  /** @param {string[]} list @param {string[]} preferred */
  function pickMain(list, preferred) {
    const n = (p) => p.replace(/\\/g, '/').toLowerCase();
    for (const name of preferred) {
      const want = name.toLowerCase();
      const hit = list.find((p) => n(p).endsWith('/' + want) || n(p) === want);
      if (hit) return hit;
    }
    return list.sort((a, b) => a.length - b.length)[0];
  }

  const created = [];

  if (glbPaths.length && !gltfPaths.length) {
    const glbPath = pickMain(glbPaths, ['scene.glb', 'model.glb', 'export.glb', 'root.glb', 'main.glb']);
    const u8 = files[glbPath];
    if (!u8?.length) throw new Error('无法读取 GLB');
    const blob = new Blob([u8], { type: 'model/gltf-binary' });
    const url = URL.createObjectURL(blob);
    created.push(url);
    return {
      viewerSrc: url,
      revokeAll: () => created.forEach((u) => URL.revokeObjectURL(u)),
    };
  }

  if (!gltfPaths.length) {
    throw new Error('未找到 .gltf（请选中含 scene.gltf 及 textures、.bin 的文件夹或 ZIP）');
  }

  const gltfPath = pickMain(gltfPaths, ['scene.gltf', 'model.gltf', 'export.gltf', 'root.gltf', 'main.gltf']);
  const base = dirname(gltfPath);
  const gltfU8 = getEntry(files, gltfPath) ?? files[gltfPath];
  if (!gltfU8?.length) throw new Error('无法读取 .gltf');

  const text = new TextDecoder().decode(gltfU8);
  const root = JSON.parse(text);
  const needed = new Set();
  collectUriStrings(root, needed);

  /** @type {Map<string, string>} */
  const uriToBlob = new Map();

  for (const uri of needed) {
    const resolved = resolveRel(base, uri);
    if (!resolved) continue;
    const entry = getEntry(files, resolved);
    if (!entry?.length) {
      throw new Error(`缺少资源: ${resolved}（引用自 ${uri}）`);
    }
    const blobUrl = URL.createObjectURL(new Blob([entry], { type: mimeForPath(resolved) }));
    created.push(blobUrl);
    uriToBlob.set(uri, blobUrl);
  }

  rewriteUris(root, uriToBlob);

  const jsonBlob = new Blob([JSON.stringify(root)], { type: 'model/gltf+json' });
  const gltfUrl = URL.createObjectURL(jsonBlob);
  created.push(gltfUrl);

  return {
    viewerSrc: gltfUrl,
    revokeAll: () => created.forEach((u) => URL.revokeObjectURL(u)),
  };
}

/**
 * @param {FileList} fileList
 * @returns {Promise<Record<string, Uint8Array>>}
 */
export async function fileListToPathMap(fileList) {
  /** @type {Record<string, Uint8Array>} */
  const map = {};
  for (const f of fileList) {
    const rel = (f.webkitRelativePath || f.name).replace(/\\/g, '/');
    if (!rel || rel.endsWith('/')) continue;
    map[rel] = new Uint8Array(await f.arrayBuffer());
  }
  return map;
}

/**
 * @param {FileList} fileList
 */
export async function buildPreviewFromFolder(fileList) {
  const map = await fileListToPathMap(fileList);
  if (Object.keys(map).length === 0) throw new Error('文件夹中没有可读文件');
  return buildPreviewFromPathMap(map);
}

/**
 * 将文件夹打成 ZIP，供服务端 /api/convert 解析（与手动 ZIP 等价）
 * @param {FileList} fileList
 * @param {string} [zipName]
 */
export async function folderToZipFile(fileList, zipName = 'gltf-bundle.zip') {
  const map = await fileListToPathMap(fileList);
  if (Object.keys(map).length === 0) throw new Error('文件夹为空');
  // level:0 为仅存储不压缩，部分服务端 ZIP 库对 DEFLATE 流兼容性更好
  const zipped = zipSync(map, { level: 0 });
  return new File([zipped], zipName, { type: 'application/zip' });
}

/**
 * @param {File} file
 * @returns {Promise<{ viewerSrc: string; revokeAll: () => void }>}
 */
export async function buildPreviewFromZip(file) {
  let raw;
  try {
    raw = unzipSync(new Uint8Array(await file.arrayBuffer()));
  } catch (e) {
    throw new Error(`无法解压 ZIP：${e instanceof Error ? e.message : String(e)}`);
  }
  return buildPreviewFromPathMap(raw);
}
