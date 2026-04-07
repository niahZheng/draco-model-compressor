import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import AdmZip from 'adm-zip';
import { unzipSync } from 'fflate';
import draco3d from 'draco3dgltf';
import { NodeIO } from '@gltf-transform/core';
import {
  EXTMeshoptCompression,
  KHRDracoMeshCompression,
  KHRMaterialsPBRSpecularGlossiness,
  KHRMeshQuantization,
} from '@gltf-transform/extensions';
import {
  cloneDocument,
  dedup,
  draco,
  prune,
  simplify,
  textureCompress,
  weld,
} from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = Number(process.env.PORT) || 3001;

const ENV_DEBUG = process.env.GLTF_CONVERT_DEBUG === '1' || process.env.GLTF_CONVERT_DEBUG === 'true';

/** 与后端启动时进程工作目录同级的持久化文件，可由前端页面修改 */
function getOutputConfigPath() {
  return path.join(process.cwd(), '.gltf-convert-output.json');
}

/**
 * @returns {{ enabled: boolean; path: string | null }}
 */
function readStoredOutputConfig() {
  const p = getOutputConfigPath();
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const j = JSON.parse(raw);
    const enabled = j.enabled !== false;
    let rel = j.path;
    if (rel != null) {
      rel = String(rel).trim();
      if (rel === '') rel = null;
    } else {
      rel = null;
    }
    return { enabled, path: rel };
  } catch {
    return { enabled: true, path: null };
  }
}

/**
 * @param {{ enabled: boolean; path: string | null }} c
 */
function writeStoredOutputConfig(c) {
  fs.writeFileSync(getOutputConfigPath(), `${JSON.stringify(c, null, 2)}\n`, 'utf8');
}

/**
 * 环境变量优先于页面配置；未设置 env 时则由本地 JSON 决定。
 * @returns {{ mode: 'off' } | { mode: 'path'; abs: string } | null}
 */
function envOutputOverride() {
  const raw = process.env.GLTF_CONVERT_OUTPUT_DIR;
  if (raw == null) return null;
  const t = String(raw).trim().toLowerCase();
  if (t === '' || t === 'off' || t === 'false' || t === '0' || t === 'no') return { mode: 'off' };
  return { mode: 'path', abs: path.resolve(String(raw).trim()) };
}

/** @returns {string | null} 绝对路径；null 表示不写盘 */
function getEffectiveOutputDir() {
  const env = envOutputOverride();
  if (env) {
    if (env.mode === 'off') return null;
    return env.abs;
  }
  const cfg = readStoredOutputConfig();
  if (!cfg.enabled) return null;
  if (cfg.path == null) return path.resolve(process.cwd(), 'converted-output');
  return path.resolve(process.cwd(), cfg.path);
}

/**
 * @param {string} [originalName]
 */
function makeOutputFilename(originalName) {
  const ext = path.extname(originalName || '');
  const stem = path.basename(originalName || 'model.glb', ext) || 'model';
  const safe = stem
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 100);
  const base = safe || 'model';
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(
    d.getMinutes()
  )}${pad(d.getSeconds())}`;
  return `${base}-lowpoly-${stamp}.glb`;
}

/**
 * @param {Buffer} buf
 * @param {number} [max]
 */
function hexHead(buf, max = 48) {
  if (!buf?.length) return '(empty)';
  return buf.subarray(0, Math.min(max, buf.length)).toString('hex');
}

/**
 * @param {string} label
 * @param {Record<string, unknown>} data
 */
function diag(label, data) {
  console.log(`[convert:${label}]`, JSON.stringify(data));
}

app.use(
  cors({
    origin: true,
    exposedHeaders: [
      'X-Original-Bytes',
      'X-Output-Bytes',
      'X-Compression-Ratio',
      'X-Triangles-Before',
      'X-Triangles-After',
      'X-Vertices-Before',
      'X-Vertices-After',
      'X-Saved-Path',
      'X-Textures-Before',
      'X-Textures-After',
      'X-Materials-With-Textures-Before',
      'X-Materials-With-Textures-After',
      'X-Target-KB-Requested',
      'X-Target-Met',
      'X-Compress-Attempts',
    ],
  })
);

app.use(express.json({ limit: '16kb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 512 * 1024 * 1024 },
});

/** @type {Promise<import('@gltf-transform/core').NodeIO> | undefined} */
let ioInit;

async function getIO() {
  ioInit ??= (async () => {
    await MeshoptDecoder.ready;
    const dracoDecoder = await draco3d.createDecoderModule();
    const dracoEncoder = await draco3d.createEncoderModule();
    return new NodeIO()
      .registerExtensions([
        KHRDracoMeshCompression,
        EXTMeshoptCompression,
        KHRMeshQuantization,
        KHRMaterialsPBRSpecularGlossiness,
      ])
      .registerDependencies({
        'draco3d.decoder': dracoDecoder,
        'draco3d.encoder': dracoEncoder,
        'meshopt.decoder': MeshoptDecoder,
        'meshopt.encoder': MeshoptEncoder,
      });
  })();
  return ioInit;
}

function dracoBitsFromStrength(strength) {
  // strength: 0..100
  // 越低越狠：量化位越低 → 几何更小，但失真风险更高。
  const t = Math.min(1, Math.max(0, Number(strength) / 100));
  const lerp = (a, b, x) => a + (b - a) * x;

  const quantizePosition = Math.round(lerp(7, 14, t));
  const quantizeNormal = Math.round(lerp(4, 10, t));
  const quantizeTexcoord = Math.round(lerp(6, 12, t));
  const quantizeGeneric = Math.round(lerp(6, 12, t));
  const quantizeColor = 8; // 保持较稳，颜色/材质视觉一般更敏感

  return {
    quantizePosition,
    quantizeNormal,
    quantizeColor,
    quantizeTexcoord,
    quantizeGeneric,
    quantizationVolume: 'mesh',
  };
}

function meshStats(doc) {
  const root = doc.getRoot();
  let triangles = 0;
  let vertices = 0;
  for (const mesh of root.listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      const vcount = pos ? pos.getCount() : 0;
      vertices += vcount;
      const idx = prim.getIndices();
      if (idx) {
        triangles += idx.getCount() / 3;
      } else if (vcount > 0) {
        triangles += vcount / 3;
      }
    }
  }
  return {
    triangles: Math.round(triangles),
    vertices,
  };
}

function textureStats(doc) {
  const root = doc.getRoot();
  const textures = root.listTextures().length;
  let materialsUsingTextures = 0;
  for (const mat of root.listMaterials()) {
    const hasTex =
      Boolean(mat.getBaseColorTexture()) ||
      Boolean(mat.getMetallicRoughnessTexture()) ||
      Boolean(mat.getNormalTexture()) ||
      Boolean(mat.getOcclusionTexture()) ||
      Boolean(mat.getEmissiveTexture());
    if (hasTex) materialsUsingTextures++;
  }
  return { textures, materialsUsingTextures };
}

/**
 * @param {import('@gltf-transform/core').Document} doc
 * @param {number} ratio
 * @param {number} texMax
 * @param {number} quality
 */
/**
 * @param {import('@gltf-transform/core').Document} doc
 * @param {number} ratio
 * @param {number} texMax
 * @param {number} quality
 * @param {number} dracoStrength
 * @param {boolean} preserveTextures
 * @param {boolean} allowTextureReencode
 */
async function runTransforms(
  doc,
  ratio,
  texMax,
  quality,
  dracoStrength,
  preserveTextures,
  allowTextureReencode,
  simplifyError = 0.001
) {
  await MeshoptSimplifier.ready;
  await doc.transform(
    weld({}),
    simplify({
      simplifier: MeshoptSimplifier,
      ratio,
      // 过小则简化器会「提前收工」，实际面数远高于 ratio；目标体积模式会通过拉大 error 继续压面。
      error: simplifyError,
    }),
    dedup(),
    prune()
  );

  // 几何真正“压缩编码”：否则文件体积往往跟三角面下降比例不一致。
  const bits = dracoBitsFromStrength(dracoStrength);
  await doc.transform(
    draco({
      method: 'edgebreaker',
      encodeSpeed: 5,
      decodeSpeed: 5,
      ...bits,
    })
  );

  // 默认保材质贴图：不重编码纹理，避免出现白模/贴图丢失。
  if (!preserveTextures && allowTextureReencode) {
    try {
      await doc.transform(
        textureCompress({
          encoder: sharp,
          targetFormat: 'webp',
          quality,
          resize: [texMax, texMax],
        })
      );
    } catch (texErr) {
      console.warn('textureCompress skipped:', texErr);
    }
  }
}

const TARGET_BYTES_CAP = 10 * 1024 * 1024 * 1024;

/**
 * 解析「目标体积」查询串为字节上限。
 * - 纯数字 / 50 / 50.5 → 按 **KB**（与 UI 一致）
 * - 50k / 50K / 50kb → KB
 * - 51200b / 51200B → **字节**（b 且非 kb 结尾）
 */
function firstQueryParam(val) {
  if (val == null) return '';
  return String(Array.isArray(val) ? val[0] : val).trim();
}

function parseTargetToBytes(raw) {
  if (raw == null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  const compact = s.replace(/\s+/g, '');
  const lower = compact.toLowerCase();

  if (lower.endsWith('b') && !lower.endsWith('kb')) {
    const n = Number.parseFloat(compact.slice(0, -1));
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.min(TARGET_BYTES_CAP, Math.floor(n));
  }

  let kbStr = compact;
  if (lower.endsWith('kb')) {
    kbStr = compact.slice(0, -2);
  } else if (lower.endsWith('k') && /^-?\d/.test(compact.slice(0, -1))) {
    kbStr = compact.slice(0, -1);
  }
  const kb = Number.parseFloat(kbStr);
  if (!Number.isFinite(kb) || kb <= 0) return null;
  return Math.min(TARGET_BYTES_CAP, Math.floor(kb * 1024));
}

function parseOptions(req) {
  const ratio = Math.min(
    1,
    Math.max(0.005, Number.parseFloat(req.query.ratio ?? '0.18') || 0.18)
  );
  const texMax = Math.min(
    4096,
    Math.max(32, Number.parseInt(String(req.query.texMax ?? '512'), 10) || 512)
  );
  const quality = Math.min(
    75,
    Math.max(1, Number.parseInt(String(req.query.quality ?? '75'), 10) || 75)
  );
  const dracoStrength = Math.min(
    100,
    Math.max(0, Number.parseInt(String(req.query.dracoStrength ?? '50'), 10) || 50)
  );
  const preserveTexturesRaw = firstQueryParam(req.query.preserveTextures).toLowerCase() || 'true';
  const preserveTextures = !['0', 'false', 'no', 'off'].includes(preserveTexturesRaw);
  const allowTextureReencodeRaw = firstQueryParam(req.query.allowTextureReencode).toLowerCase() || 'false';
  const allowTextureReencode = ['1', 'true', 'yes', 'on'].includes(allowTextureReencodeRaw);
  let targetBytes = null;
  const tkRaw = firstQueryParam(req.query.targetKB);
  if (tkRaw !== '') {
    targetBytes = parseTargetToBytes(tkRaw);
  }
  return {
    ratio,
    texMax,
    quality,
    dracoStrength,
    preserveTextures,
    allowTextureReencode,
    targetBytes,
  };
}

/**
 * @param {{ ratio: number; texMax: number; quality: number; dracoStrength: number }} o
 */
function tightenOpts(o) {
  const next = { ...o };
  next.ratio = Math.max(0.001, Math.round(next.ratio * 0.82 * 200) / 200);
  next.texMax = Math.max(32, Math.floor((next.texMax * 0.72) / 32) * 32);
  next.quality = Math.max(1, next.quality - 8);
  next.dracoStrength = Math.max(0, next.dracoStrength - 12);
  const se = next.simplifyError ?? 0.001;
  next.simplifyError = Math.min(1, Math.round(se * 2 * 10000) / 10000);
  return next;
}

/**
 * @param {{ ratio: number; texMax: number; quality: number; dracoStrength: number; simplifyError?: number }} o
 */
function optsAtFloor(o) {
  const se = o.simplifyError ?? 0.001;
  return (
    o.ratio <= 0.001 &&
    o.texMax <= 32 &&
    o.quality <= 1 &&
    o.dracoStrength <= 0 &&
    se >= 0.999
  );
}

/**
 * @param {import('@gltf-transform/core').Document} doc
 * @param {Awaited<ReturnType<typeof getIO>>} io
 * @param {{ ratio: number; texMax: number; quality: number; dracoStrength: number; preserveTextures: boolean; allowTextureReencode: boolean; simplifyError?: number }} o
 */
async function convertDocumentOnce(doc, io, o) {
  const before = meshStats(doc);
  const beforeTex = textureStats(doc);
  try {
    await runTransforms(
      doc,
      o.ratio,
      o.texMax,
      o.quality,
      o.dracoStrength,
      o.preserveTextures,
      o.allowTextureReencode,
      o.simplifyError ?? 0.001
    );
  } catch (e) {
    return { ok: false, error: e };
  }
  const after = meshStats(doc);
  const afterTex = textureStats(doc);
  if (o.preserveTextures && beforeTex.textures > 0 && afterTex.textures === 0) {
    return {
      ok: false,
      error: new Error('检测到贴图在转换后丢失，已中止输出以避免白模。'),
      beforeTextures: beforeTex.textures,
      afterTextures: afterTex.textures,
    };
  }
  let out;
  try {
    out = await io.writeBinary(doc);
  } catch (e) {
    return { ok: false, error: e };
  }
  return { ok: true, before, after, beforeTex, afterTex, out };
}

/**
 * @param {string} dir
 */
function listFilesRecursive(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, name.name);
    if (name.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

/**
 * @param {string} p
 */
function normPath(p) {
  return p.replace(/\\/g, '/').toLowerCase();
}

/**
 * @param {string[]} paths
 * @param {string} ext
 * @param {string[]} preferredNames e.g. ['scene.gltf']
 */
function pickPreferred(paths, ext, preferredNames) {
  const suff = ext.toLowerCase();
  const list = paths.filter((p) => p.toLowerCase().endsWith(suff));
  if (!list.length) return null;
  const n = (p) => normPath(p);
  for (const name of preferredNames) {
    const want = name.toLowerCase();
    const hit = list.find((p) => n(p).endsWith('/' + want) || n(p) === want);
    if (hit) return hit;
  }
  return list.sort((a, b) => a.length - b.length)[0];
}

/**
 * @param {string} tmp
 * @returns {{ type: 'gltf' | 'glb'; path: string } | null}
 */
function findPrimaryAssetInDir(tmp) {
  const all = listFilesRecursive(tmp).filter((f) => !f.replace(/\\/g, '/').includes('__MACOSX'));
  const gltfPath = pickPreferred(all, '.gltf', [
    'scene.gltf',
    'model.gltf',
    'export.gltf',
    'root.gltf',
    'main.gltf',
  ]);
  if (gltfPath) return { type: 'gltf', path: gltfPath };
  const glbPath = pickPreferred(all, '.glb', ['scene.glb', 'model.glb', 'export.glb', 'root.glb', 'main.glb']);
  if (glbPath) return { type: 'glb', path: glbPath };
  return null;
}

/** ZIP 本地头 / 中央目录等均以 PK 开头；此前仅用 03 04 等会漏掉 PK\\x01\\x02 等变体，导致整包被误当成 GLB。 */
function looksLikeZip(buf) {
  return buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b;
}

/**
 * @param {Buffer} buf
 */
function looksLikeJsonGltf(buf) {
  const n = Math.min(buf.length, 4096);
  let i = 0;
  while (i < n && [0x20, 0x09, 0x0a, 0x0d].includes(buf[i])) i++;
  if (i + 2 < n && buf[i] === 0xef && buf[i + 1] === 0xbb && buf[i + 2] === 0xbf) i += 3;
  while (i < n && [0x20, 0x09, 0x0a, 0x0d].includes(buf[i])) i++;
  return i < n && buf[i] === 0x7b;
}

/**
 * 与前端 fflate 一致解压 ZIP，避免 AdmZip 与浏览器 ZIP 流不兼容导致文件损坏。
 * 失败时回退 AdmZip。
 * @param {Buffer} buf
 * @param {string} tmp
 * @returns {'fflate' | 'adm-zip'}
 */
function extractZipToDir(buf, tmp) {
  try {
    const entries = unzipSync(new Uint8Array(buf));
    let n = 0;
    for (const [rel, u8] of Object.entries(entries)) {
      const norm = rel.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!norm || norm.endsWith('/')) continue;
      if (norm.includes('..')) continue;
      const parts = norm.split('/').filter(Boolean);
      if (!parts.length) continue;
      const dest = path.join(tmp, ...parts);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, Buffer.from(u8));
      n++;
    }
    diag('zip-extract', { engine: 'fflate', writtenFiles: n, keys: Object.keys(entries).length });
    return 'fflate';
  } catch (e) {
    diag('zip-extract', {
      engine: 'adm-zip-fallback',
      fflateError: e instanceof Error ? e.message : String(e),
    });
    const zip = new AdmZip(buf);
    zip.extractAllTo(tmp, true);
    return 'adm-zip';
  }
}

/**
 * @param {import('@gltf-transform/core').NodeIO} io
 * @param {Buffer} buf
 * @param {number} originalBytes
 */
async function loadFromZipBuffer(io, buf, originalBytes) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gltfzip-'));
  try {
    const engine = extractZipToDir(buf, tmp);
    const all = listFilesRecursive(tmp).filter((f) => !f.replace(/\\/g, '/').includes('__MACOSX'));
    const fileList = all.map((f) => ({
      rel: path.relative(tmp, f),
      size: fs.statSync(f).size,
    }));
    if (fileList.length <= 80 || ENV_DEBUG) {
      diag('zip-list', { engine, files: fileList });
    } else {
      diag('zip-list', { engine, fileCount: fileList.length, first: fileList.slice(0, 15) });
    }

    const asset = findPrimaryAssetInDir(tmp);
    if (!asset) {
      throw new Error('ZIP 内未找到 .gltf 或 .glb');
    }
    const mainStat = fs.statSync(asset.path);
    const mainHead = fs.readFileSync(asset.path).subarray(0, Math.min(32, mainStat.size));
    const isGlbMagic = mainStat.size >= 12 && mainHead[0] === 0x67 && mainHead[1] === 0x6c;

    diag('zip-main', {
      engine,
      type: asset.type,
      absPath: asset.path,
      size: mainStat.size,
      headHex: mainHead.toString('hex'),
      looksLikeGlbMagic: isGlbMagic,
      headAscii: mainHead.subarray(0, 4).toString('utf8').replace(/[^\x20-\x7e]/g, '.'),
    });

    try {
      return { doc: await io.read(asset.path), originalBytes };
    } catch (readErr) {
      const msg = readErr instanceof Error ? readErr.message : String(readErr);
      diag('zip-read-failed', { main: path.basename(asset.path), message: msg, stack: readErr instanceof Error ? readErr.stack : undefined });
      throw new Error(`无法读取主文件（${path.basename(asset.path)}，${mainStat.size} 字节）: ${msg}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * @param {Buffer} buf
 * @param {string} [originalName]
 * @returns {Promise<{ doc: import('@gltf-transform/core').Document; originalBytes: number }>}
 */
async function loadDocumentFromUpload(buf, originalName = '') {
  const io = await getIO();
  const originalBytes = buf.length;
  const ext = path.extname(originalName || '').toLowerCase();

  diag('upload', {
    originalName: originalName || '(none)',
    ext: ext || '(none)',
    bytes: originalBytes,
    headHex: hexHead(buf, 32),
    looksZip: looksLikeZip(buf),
    looksJson: looksLikeJsonGltf(buf),
  });

  if (ext === '.zip' || looksLikeZip(buf)) {
    try {
      return await loadFromZipBuffer(io, buf, originalBytes);
    } catch (e) {
      if (ext === '.zip') {
        throw e;
      }
      // 扩展名不是 .zip 仅因魔数尝试解压：失败则继续按 GLB 读（避免误判）
    }
  }

  try {
    diag('path', { step: 'readBinary-raw-upload' });
    return { doc: await io.readBinary(buf), originalBytes };
  } catch (e) {
    const msg = String(e.message ?? e);
    diag('readBinary-failed', { message: msg, willRetryZip: looksLikeZip(buf) });
    if (msg.includes('Invalid glTF 2.0 binary') && looksLikeZip(buf)) {
      return loadFromZipBuffer(io, buf, originalBytes);
    }
    if (msg.includes('Invalid glTF 2.0 binary') && looksLikeJsonGltf(buf)) {
      throw new Error(
        '上传内容像 JSON 版 .gltf，不是 GLB。请使用「选择 glTF 文件夹」或打包 ZIP（含 .gltf + 贴图 + .bin），勿只上传单个 .gltf。'
      );
    }
    throw e;
  }
}

/**
 * @param {import('express').Response} res
 * @param {Uint8Array} out
 * @param {{
 *   before: ReturnType<meshStats>;
 *   after: ReturnType<meshStats>;
 *   beforeTex: ReturnType<textureStats>;
 *   afterTex: ReturnType<textureStats>;
 * }} stats
 * @param {number} originalBytes
 * @param {string} [originalName]
 * @param {{
 *   targetKBRequested: string | null;
 *   targetMet: string | null;
 *   compressAttempts: number;
 * }} targetMeta
 */
function emitGlbResponse(res, out, stats, originalBytes, originalName, targetMeta) {
  const { before, after, beforeTex, afterTex } = stats;
  const outputBytes = out.byteLength;
  const compressionRatio =
    originalBytes > 0 ? (outputBytes / originalBytes).toFixed(4) : '0';

  const outFileName = makeOutputFilename(originalName);
  let savedAbsPath = '';
  const outDir = getEffectiveOutputDir();
  if (outDir) {
    try {
      fs.mkdirSync(outDir, { recursive: true });
      savedAbsPath = path.join(outDir, outFileName);
      fs.writeFileSync(savedAbsPath, Buffer.from(out));
      diag('saved', { path: savedAbsPath });
    } catch (e) {
      console.error('[convert] 写入输出目录失败:', e);
    }
  }

  const outBuf = Buffer.from(out);
  const asciiFallback = outFileName.replace(/[^\x20-\x7e]/g, '_') || 'model-lowpoly.glb';

  res.setHeader('Content-Type', 'model/gltf-binary');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(outFileName)}`
  );
  res.setHeader('X-Original-Bytes', String(originalBytes));
  res.setHeader('X-Output-Bytes', String(outputBytes));
  res.setHeader('X-Compression-Ratio', compressionRatio);
  res.setHeader('X-Triangles-Before', String(before.triangles));
  res.setHeader('X-Triangles-After', String(after.triangles));
  res.setHeader('X-Vertices-Before', String(before.vertices));
  res.setHeader('X-Vertices-After', String(after.vertices));
  res.setHeader('X-Textures-Before', String(beforeTex.textures));
  res.setHeader('X-Textures-After', String(afterTex.textures));
  res.setHeader('X-Materials-With-Textures-Before', String(beforeTex.materialsUsingTextures));
  res.setHeader('X-Materials-With-Textures-After', String(afterTex.materialsUsingTextures));
  if (targetMeta.targetKBRequested != null) {
    res.setHeader('X-Target-KB-Requested', targetMeta.targetKBRequested);
    res.setHeader('X-Target-Met', targetMeta.targetMet ?? '0');
    res.setHeader('X-Compress-Attempts', String(targetMeta.compressAttempts));
  }
  if (savedAbsPath) {
    res.setHeader('X-Saved-Path', encodeURIComponent(savedAbsPath));
  }
  res.send(outBuf);
}

/**
 * @param {import('express').Response} res
 * @param {import('@gltf-transform/core').Document} doc
 * @param {number} originalBytes
 * @param {Awaited<ReturnType<typeof parseOptions>>} opts
 * @param {string} [originalName]
 */
async function sendConverted(res, doc, originalBytes, opts, originalName = '') {
  const io = await getIO();
  const targetBytes = opts.targetBytes;
  const baseOpts = {
    ratio: opts.ratio,
    texMax: opts.texMax,
    quality: opts.quality,
    dracoStrength: opts.dracoStrength,
    preserveTextures: opts.preserveTextures,
    allowTextureReencode: opts.allowTextureReencode,
  };

  const targetKBStr =
    targetBytes != null ? (targetBytes / 1024).toFixed(3).replace(/\.?0+$/, '') : null;

  if (targetBytes == null) {
    const r = await convertDocumentOnce(doc, io, baseOpts);
    if (!r.ok) {
      const detail = String(r.error?.message ?? r.error ?? '');
      const payload = { error: '转换失败', detail };
      if (r.beforeTextures != null) payload.beforeTextures = r.beforeTextures;
      if (r.afterTextures != null) payload.afterTextures = r.afterTextures;
      res.status(500).json(payload);
      return;
    }
    emitGlbResponse(res, r.out, { before: r.before, after: r.after, beforeTex: r.beforeTex, afterTex: r.afterTex }, originalBytes, originalName, {
      targetKBRequested: null,
      targetMet: null,
      compressAttempts: 1,
    });
    return;
  }

  /** @type {{ out: Uint8Array; before: ReturnType<meshStats>; after: ReturnType<meshStats>; beforeTex: ReturnType<textureStats>; afterTex: ReturnType<textureStats>; bytes: number; usedOpts: typeof baseOpts } | null} */
  let best = null;
  let attemptOpts = { ...baseOpts, simplifyError: 0.001 };
  let attemptCount = 0;
  const MAX_ATTEMPTS = 32;

  for (let iter = 0; iter < MAX_ATTEMPTS; iter++) {
    attemptCount++;
    const work = cloneDocument(doc);
    const r = await convertDocumentOnce(work, io, attemptOpts);
    if (!r.ok) {
      res.status(500).json({
        error: '转换失败',
        detail: String(r.error?.message ?? r.error),
        beforeTextures: r.beforeTextures,
        afterTextures: r.afterTextures,
      });
      return;
    }
    const bytes = r.out.byteLength;
    if (bytes <= targetBytes) {
      diag('target-kb', {
        met: true,
        attempts: attemptCount,
        bytes,
        targetBytes,
        simplifyError: attemptOpts.simplifyError,
        ratio: attemptOpts.ratio,
      });
      emitGlbResponse(
        res,
        r.out,
        { before: r.before, after: r.after, beforeTex: r.beforeTex, afterTex: r.afterTex },
        originalBytes,
        originalName,
        { targetKBRequested: targetKBStr, targetMet: '1', compressAttempts: attemptCount }
      );
      return;
    }
    if (!best || bytes < best.bytes) {
      best = {
        out: r.out,
        before: r.before,
        after: r.after,
        beforeTex: r.beforeTex,
        afterTex: r.afterTex,
        bytes,
        usedOpts: { ...attemptOpts },
      };
    }
    if (optsAtFloor(attemptOpts)) {
      break;
    }
    attemptOpts = tightenOpts(attemptOpts);
  }

  if (!best) {
    res.status(500).json({ error: '转换失败', detail: '未能产生输出' });
    return;
  }

  diag('target-kb', {
    met: false,
    attempts: attemptCount,
    bytes: best.bytes,
    targetBytes,
    simplifyError: best.usedOpts.simplifyError,
    ratio: best.usedOpts.ratio,
    note: '已达参数/简化误差上限，返回尝试中最小结果',
  });
  emitGlbResponse(
    res,
    best.out,
    {
      before: best.before,
      after: best.after,
      beforeTex: best.beforeTex,
      afterTex: best.afterTex,
    },
    originalBytes,
    originalName,
    { targetKBRequested: targetKBStr, targetMet: '0', compressAttempts: attemptCount }
  );
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/output-location', (_req, res) => {
  const env = envOutputOverride();
  const cfg = readStoredOutputConfig();
  const resolved = getEffectiveOutputDir();
  const envLocked = env != null;
  res.json({
    diskSave: Boolean(resolved),
    outputDir: resolved,
    configPath: getOutputConfigPath(),
    serverCwd: process.cwd(),
    envLocked,
    envVar: 'GLTF_CONVERT_OUTPUT_DIR',
    formEnabled: cfg.enabled,
    formPath: cfg.path ?? '',
    defaultFolderName: 'converted-output',
    hint: envLocked
      ? '已设置环境变量，输出目录由环境变量决定，页面仅展示、不能修改。'
      : '保存后写入服务端工作目录下的 .gltf-convert-output.json，重启仍生效。',
  });
});

app.post('/api/output-location', (req, res) => {
  if (envOutputOverride() != null) {
    res.status(403).json({
      error: '输出目录已由环境变量 GLTF_CONVERT_OUTPUT_DIR 锁定，无法在页面修改。',
    });
    return;
  }
  const body = req.body ?? {};
  const enabled = body.enabled !== false;
  let rel = body.path;
  if (rel != null) {
    rel = String(rel).trim();
    if (rel === '') rel = null;
  } else {
    rel = null;
  }
  if (rel && rel.includes('\0')) {
    res.status(400).json({ error: '路径无效' });
    return;
  }
  writeStoredOutputConfig({ enabled, path: rel });
  const resolved = getEffectiveOutputDir();
  console.log('[convert] 输出目录配置已更新:', resolved ?? '(不写盘)');
  res.json({
    ok: true,
    diskSave: Boolean(resolved),
    outputDir: resolved,
  });
});

async function convertHandler(req, res) {
  if (!req.file?.buffer?.length) {
    res.status(400).json({ error: '缺少文件字段 model' });
    return;
  }

  const wantDebug = ENV_DEBUG || req.query.debug === '1';

  const tkRaw = firstQueryParam(req.query.targetKB);
  if (tkRaw !== '') {
    const tb = parseTargetToBytes(tkRaw);
    if (tb == null) {
      res.status(400).json({
        error: 'targetKB 无效',
        detail: '支持示例：50（KB）、50k、51200b（字节）。',
      });
      return;
    }
  }

  const opts = parseOptions(req);
  if (opts.targetBytes != null) {
    diag('target-kb-request', {
      raw: String(tkRaw ?? '').trim(),
      capBytes: opts.targetBytes,
    });
  }
  let doc;
  let originalBytes;
  try {
    ({ doc, originalBytes } = await loadDocumentFromUpload(
      req.file.buffer,
      req.file.originalname || ''
    ));
  } catch (e) {
    console.error('[convert] read failed:', e);
    if (e instanceof Error && e.stack) {
      console.error(e.stack);
    }
    const payload = {
      error: '无法读取模型',
      detail: String(e.message ?? e),
      hint: '终端已打印 [convert:…] 诊断日志。也可设环境变量 GLTF_CONVERT_DEBUG=1 或请求 ?debug=1 查看 stack。',
    };
    if (wantDebug && e instanceof Error && e.stack) {
      payload.stack = e.stack;
    }
    res.status(400).json(payload);
    return;
  }

  await sendConverted(res, doc, originalBytes, opts, req.file.originalname || '');
}

/** 单一入口：根据内容自动识别 GLB 或 ZIP（内含 glTF 资源） */
app.post('/api/convert', upload.single('model'), convertHandler);

/** 兼容旧前端；行为与 /api/convert 相同 */
app.post('/api/convert-zip', upload.single('model'), convertHandler);

const clientDist = path.resolve(__dirname, '../../client/dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist, { index: 'index.html' }));
  console.log(`[convert] 前端静态目录: ${clientDist}`);
} else {
  console.warn(
    `[convert] 未找到 ${clientDist} — 请在 client 目录执行 npm run build，或使用 Vite（端口 5174）单独打开页面`
  );
}

app.listen(PORT, () => {
  console.log(`gltf convert server http://localhost:${PORT}`);
  const eff = getEffectiveOutputDir();
  if (eff) {
    try {
      fs.mkdirSync(eff, { recursive: true });
    } catch (e) {
      console.error('[convert] 无法创建输出目录:', eff, e);
    }
    console.log(`[convert] 转换结果将写入: ${eff}`);
  } else {
    console.log('[convert] 当前未写盘；可在前端页面开启保存，或设置 GLTF_CONVERT_OUTPUT_DIR');
  }
  if (ENV_DEBUG) {
    console.log('[convert] GLTF_CONVERT_DEBUG=1 — 将打印完整 ZIP 文件列表与堆栈');
  }
});
