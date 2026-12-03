import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();
const ASSETS_DIR = path.join(ROOT, 'public', 'assets');

function parseGLB(buffer) {
  const magic = buffer.readUInt32LE(0);
  if (magic !== 0x46546c67) {
    throw new Error('Not a valid GLB file');
  }
  const version = buffer.readUInt32LE(4);
  const length = buffer.readUInt32LE(8);
  let offset = 12;
  let json = null;
  let bin = null;

  while (offset < length) {
    const chunkLen = buffer.readUInt32LE(offset);
    const chunkType = buffer.readUInt32LE(offset + 4);
    const chunkData = buffer.subarray(offset + 8, offset + 8 + chunkLen);
    if (chunkType === 0x4e4f534a) {
      json = JSON.parse(chunkData.toString('utf8'));
    } else if (chunkType === 0x004e4942) {
      bin = chunkData;
    }
    offset += 8 + chunkLen;
  }

  return { version, json, bin };
}

async function loadGltfJson(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.glb') {
    const buf = await fs.readFile(filePath);
    const { json } = parseGLB(buf);
    return { json, fileSizeBytes: buf.length };
  }
  const text = await fs.readFile(filePath, 'utf8');
  const json = JSON.parse(text);
  const stat = await fs.stat(filePath);
  return { json, fileSizeBytes: stat.size };
}

function summarizeGltf(json, fileSizeBytes) {
  const accessors = json.accessors || [];
  const meshes = (json.meshes || []).map((m, idx) => {
    let vertices = 0;
    let triangles = 0;
    let minBounds = [Infinity, Infinity, Infinity];
    let maxBounds = [-Infinity, -Infinity, -Infinity];
    const primitives = (m.primitives || []).map((p) => {
      const posAcc = accessors[p.attributes?.POSITION];
      const idxAcc = p.indices !== undefined ? accessors[p.indices] : null;
      const vCount = posAcc ? posAcc.count : 0;
      const tCount = idxAcc ? Math.floor(idxAcc.count / 3) : Math.floor(vCount / 3);
      vertices += vCount;
      triangles += tCount;
      if (posAcc?.min && posAcc?.max) {
        for (let i = 0; i < 3; i++) {
          minBounds[i] = Math.min(minBounds[i], posAcc.min[i]);
          maxBounds[i] = Math.max(maxBounds[i], posAcc.max[i]);
        }
      }
      return {
        material: p.material !== undefined ? json.materials?.[p.material]?.name || `mat_${p.material}` : 'none',
        vertices: vCount,
        triangles: tCount,
      };
    });
    return {
      index: idx,
      name: m.name || `mesh_${idx}`,
      vertices,
      triangles,
      boundsMin: minBounds.every(Number.isFinite) ? minBounds : null,
      boundsMax: maxBounds.every(Number.isFinite) ? maxBounds : null,
      primitives,
    };
  });

  const nodes = json.nodes || [];
  const skins = (json.skins || []).map((s, idx) => {
    const joints = (s.joints || []).map((jIdx) => nodes[jIdx]?.name || `node_${jIdx}`);
    return {
      index: idx,
      name: s.name || `skin_${idx}`,
      jointCount: joints.length,
      joints,
    };
  });

  const animations = (json.animations || []).map((anim, idx) => {
    let maxTime = 0;
    let totalKeyframes = 0;
    const samplers = anim.samplers || [];
    for (const sampler of samplers) {
      const inputAcc = accessors[sampler.input];
      if (inputAcc) {
        totalKeyframes += inputAcc.count || 0;
        if (inputAcc.max && inputAcc.max[0] !== undefined) {
          maxTime = Math.max(maxTime, inputAcc.max[0]);
        }
      }
    }
    return {
      index: idx,
      name: anim.name || `anim_${idx}`,
      durationSec: Number(maxTime.toFixed(4)),
      channels: (anim.channels || []).length,
      samplers: samplers.length,
      totalKeyframes,
    };
  });

  const materials = (json.materials || []).map((m, idx) => ({
    index: idx,
    name: m.name || `mat_${idx}`,
    doubleSided: Boolean(m.doubleSided),
    alphaMode: m.alphaMode || 'OPAQUE',
  }));

  const totalTriangles = meshes.reduce((acc, m) => acc + m.triangles, 0);
  const totalVertices = meshes.reduce((acc, m) => acc + m.vertices, 0);

  return {
    fileSizeKB: Number((fileSizeBytes / 1024).toFixed(1)),
    meshCount: meshes.length,
    totalVertices,
    totalTriangles,
    materials,
    meshes,
    skins,
    animations,
  };
}

async function findAssetFiles(dir) {
  const results = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await findAssetFiles(full)));
    } else if (/\.(glb|gltf)$/i.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

async function main() {
  const files = await findAssetFiles(path.join(ASSETS_DIR, 'models'));
  files.sort();

  const report = {
    inspectedAt: new Date().toISOString(),
    models: {},
  };

  for (const file of files) {
    const rel = path.relative(ASSETS_DIR, file).replace(/\\/g, '/');
    const { json, fileSizeBytes } = await loadGltfJson(file);
    const summary = summarizeGltf(json, fileSizeBytes);
    report.models[rel] = summary;

    console.log(`\n=== ${rel} (${summary.fileSizeKB} KB) ===`);
    console.log(`  Meshes: ${summary.meshCount}, Verts: ${summary.totalVertices}, Tris: ${summary.totalTriangles}`);
    console.log(`  Materials: ${summary.materials.map((m) => m.name).join(', ')}`);
    if (summary.skins.length > 0) {
      for (const skin of summary.skins) {
        console.log(`  Skin "${skin.name}" (${skin.jointCount} joints): ${skin.joints.join(', ')}`);
      }
    }
    if (summary.animations.length > 0) {
      console.log(`  Animations (${summary.animations.length}):`);
      for (const anim of summary.animations) {
        console.log(`    - ${anim.name} | ${anim.durationSec}s | ${anim.channels} channels | ${anim.totalKeyframes} keys`);
      }
    }
  }

  const outPath = path.join(ASSETS_DIR, 'asset-inspection.json');
  await fs.writeFile(outPath, JSON.stringify(report, null, 2));
  console.log(`\nSaved asset inspection report to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
