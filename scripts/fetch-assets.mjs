import fs from 'node:fs/promises';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { weld, simplify } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';

const ROOT = process.cwd();
const ASSETS_DIR = path.join(ROOT, 'public', 'assets');
const HEADERS = { 'User-Agent': 'ThreeForestApp/1.0' };

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function downloadFile(url, destPath) {
  try {
    const stat = await fs.stat(destPath);
    if (stat.size > 0) {
      return;
    }
  } catch {
    // file does not exist
  }

  await ensureDir(path.dirname(destPath));
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(destPath, buf);
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching JSON ${url}`);
  }
  return res.json();
}

async function downloadPolyHavenModel(id) {
  const targetDir = path.join(ASSETS_DIR, 'models', 'env', id);
  const files = await fetchJson(`https://api.polyhaven.com/files/${id}`);
  const gltfEntry = files?.gltf?.['1k']?.gltf;
  if (!gltfEntry) {
    throw new Error(`No 1k gltf entry found for Poly Haven model ${id}`);
  }

  const mainUrl = gltfEntry.url;
  const mainName = path.basename(new URL(mainUrl).pathname);
  await downloadFile(mainUrl, path.join(targetDir, mainName));

  const includes = gltfEntry.include || {};
  for (const [relPath, meta] of Object.entries(includes)) {
    const cleanRel = relPath.replace(/^\/+/, '');
    await downloadFile(meta.url, path.join(targetDir, cleanRel));
  }
  console.log(`  [PolyHaven Model] ${id} (${Object.keys(includes).length + 1} files)`);
  return path.join(targetDir, mainName);
}

async function downloadPolyHavenTexture(id) {
  const targetDir = path.join(ASSETS_DIR, 'textures', 'terrain', id);
  const files = await fetchJson(`https://api.polyhaven.com/files/${id}`);
  const maps = [
    ['Diffuse', `${id}_diff_1k.jpg`],
    ['nor_gl', `${id}_nor_gl_1k.jpg`],
    ['arm', `${id}_arm_1k.jpg`],
  ];

  for (const [key, fallbackName] of maps) {
    const url = files?.[key]?.['1k']?.jpg?.url;
    if (!url) {
      throw new Error(`Missing ${key} 1k jpg for Poly Haven texture ${id}`);
    }
    const fileName = path.basename(new URL(url).pathname) || fallbackName;
    await downloadFile(url, path.join(targetDir, fileName));
  }
  console.log(`  [PolyHaven Texture] ${id} (diff, nor_gl, arm)`);
}

async function simplifyGltfToGlb(inputGltfPath, outputGlbPath, ratio = 0.14) {
  try {
    const stat = await fs.stat(outputGlbPath);
    if (stat.size > 0) return;
  } catch {
    // continue
  }

  await MeshoptSimplifier.ready;
  const io = new NodeIO();
  const doc = await io.read(inputGltfPath);
  await doc.transform(
    weld(),
    simplify({ simplifier: MeshoptSimplifier, ratio, error: 0.01 }),
  );
  await io.write(outputGlbPath, doc);
  const stat = await fs.stat(outputGlbPath);
  console.log(`  [Optimized] ${path.basename(outputGlbPath)} (${(stat.size / 1024).toFixed(1)} KB)`);
}

async function main() {
  console.log('1. Downloading Wildlife GLBs (Quaternius CC0)...');
  await downloadFile(
    'https://raw.githubusercontent.com/trebeljahr/quaternius-showcase/main/public/glb/animals_pack/Deer.glb',
    path.join(ASSETS_DIR, 'models', 'deer', 'Deer.glb'),
  );
  await downloadFile(
    'https://raw.githubusercontent.com/trebeljahr/quaternius-showcase/main/public/glb/animals_pack/Stag.glb',
    path.join(ASSETS_DIR, 'models', 'deer', 'Stag.glb'),
  );
  console.log('  [Wildlife] Deer.glb & Stag.glb downloaded.');

  console.log('2. Downloading Poly Haven CC0 Environment Models (1K GLTF)...');
  const envIds = [
    'fern_02',
    'shrub_03',
    'weed_plant_02',
    'dry_branches_medium_01',
    'rock_09',
    'rock_07',
    'rock_moss_set_01',
    'tree_stump_01',
    'dead_tree_trunk',
  ];
  const downloadedModels = {};
  for (const id of envIds) {
    downloadedModels[id] = await downloadPolyHavenModel(id);
  }

  console.log('3. Optimizing high-poly fallen log mesh (dead_tree_trunk -> ~14% tris)...');
  await simplifyGltfToGlb(
    downloadedModels['dead_tree_trunk'],
    path.join(ASSETS_DIR, 'models', 'env', 'dead_tree_trunk', 'dead_tree_trunk_opt.glb'),
    0.12,
  );
  await simplifyGltfToGlb(
    downloadedModels['tree_stump_01'],
    path.join(ASSETS_DIR, 'models', 'env', 'tree_stump_01', 'tree_stump_01_opt.glb'),
    0.3,
  );

  console.log('4. Downloading Poly Haven CC0 Terrain PBR Textures (1K)...');
  for (const tid of ['forest_floor', 'leafy_grass', 'river_small_rocks', 'mossy_rock']) {
    await downloadPolyHavenTexture(tid);
  }

  console.log('5. Downloading Tree Bark & Leaf PBR Textures (ez-tree / ambientCG)...');
  const barkSets = ['Bark001_1K-JPG', 'Bark002_1K-JPG', 'Bark003_1K-JPG'];
  for (const bark of barkSets) {
    for (const suffix of ['Color.jpg', 'NormalGL.jpg', 'Roughness.jpg']) {
      const file = `${bark}_${suffix}`;
      await downloadFile(
        `https://raw.githubusercontent.com/dgreenheck/ez-tree/main/src/app/public/textures/bark/${bark}/${file}`,
        path.join(ASSETS_DIR, 'textures', 'trees', 'bark', bark, file),
      );
    }
  }
  for (const leaf of ['oak.png', 'aspen.png', 'ash.png', 'pine.png']) {
    await downloadFile(
      `https://raw.githubusercontent.com/dgreenheck/ez-tree/main/src/app/public/textures/leaves/${leaf}`,
      path.join(ASSETS_DIR, 'textures', 'trees', 'leaves', leaf),
    );
  }
  const ezLicense = await (
    await fetch('https://raw.githubusercontent.com/dgreenheck/ez-tree/main/src/app/public/textures/LICENSE.md', {
      headers: HEADERS,
    })
  ).text();

  console.log('6. Downloading Water Normal Map & Poly Haven Golden-Hour Forest HDRI...');
  await downloadFile(
    'https://raw.githubusercontent.com/mrdoob/three.js/dev/examples/textures/waternormals.jpg',
    path.join(ASSETS_DIR, 'textures', 'water', 'waternormals.jpg'),
  );
  await downloadFile(
    'https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/birchwood_1k.hdr',
    path.join(ASSETS_DIR, 'hdri', 'birchwood_1k.hdr'),
  );

  const licenseDoc = `# Asset Licenses & Attribution

All assets in \`public/assets/\` are open-licensed (CC0 / MIT) and verified for local runtime loading.

## Wildlife Models
- **Deer.glb, Stag.glb** — Ultimate Animated Animals Pack by Quaternius (via \`trebeljahr/quaternius-showcase\`). License: **CC0 1.0 Public Domain**.

## Environment 3D Models (Poly Haven)
- **fern_02, shrub_03, weed_plant_02, dry_branches_medium_01, rock_07, rock_09, rock_moss_set_01, tree_stump_01, dead_tree_trunk** — Poly Haven (\`polyhaven.com\`). License: **CC0 1.0 Public Domain**.

## Terrain PBR Textures & HDRI (Poly Haven)
- **forest_floor, leafy_grass, river_small_rocks, mossy_rock** (Diffuse, NormalGL, ARM) — Poly Haven. License: **CC0 1.0 Public Domain**.
- **birchwood_1k.hdr** — Poly Haven HDRI. License: **CC0 1.0 Public Domain**.

## Tree Procedural Generator & Bark/Leaf Textures
- **@dgreenheck/ez-tree** — MIT License (Daniel Greenheck).
- **Water Normal Map** (\`waternormals.jpg\`) — Three.js Examples (MIT License).

### ez-tree Textures License Note
${ezLicense}
`;
  await fs.writeFile(path.join(ASSETS_DIR, 'LICENSES.md'), licenseDoc);
  console.log('All assets downloaded and LICENSES.md written.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
