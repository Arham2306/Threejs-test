import fs from 'node:fs/promises';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { weld, simplify } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';

const ASSETS_ENV = path.join(process.cwd(), 'public', 'assets', 'models', 'env');

function countTriangles(doc) {
  let tris = 0;
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const idx = prim.getIndices();
      const pos = prim.getAttribute('POSITION');
      if (idx) {
        tris += Math.floor(idx.getCount() / 3);
      } else if (pos) {
        tris += Math.floor(pos.getCount() / 3);
      }
    }
  }
  return tris;
}

const TARGETS = [
  {
    id: 'rock_moss_set_01',
    input: 'rock_moss_set_01/rock_moss_set_01_1k.gltf',
    output: 'rock_moss_set_01/rock_moss_set_01_opt.glb',
    ratio: 0.065,
    error: 0.025,
  },
  {
    id: 'rock_07',
    input: 'rock_07/rock_07_1k.gltf',
    output: 'rock_07/rock_07_opt.glb',
    ratio: 0.05,
    error: 0.025,
  },
  {
    id: 'rock_09',
    input: 'rock_09/rock_09_1k.gltf',
    output: 'rock_09/rock_09_opt.glb',
    ratio: 0.035,
    error: 0.03,
  },
  {
    id: 'dead_tree_trunk',
    input: 'dead_tree_trunk/dead_tree_trunk_1k.gltf',
    output: 'dead_tree_trunk/dead_tree_trunk_opt2.glb',
    ratio: 0.018,
    error: 0.03,
  },
  {
    id: 'tree_stump_01',
    input: 'tree_stump_01/tree_stump_01_1k.gltf',
    output: 'tree_stump_01/tree_stump_01_opt2.glb',
    ratio: 0.03,
    error: 0.03,
  },
  {
    id: 'dry_branches_medium_01',
    input: 'dry_branches_medium_01/dry_branches_medium_01_1k.gltf',
    output: 'dry_branches_medium_01/dry_branches_medium_01_opt.glb',
    ratio: 0.06,
    error: 0.04,
  },
  {
    id: 'fern_02',
    input: 'fern_02/fern_02_1k.gltf',
    output: 'fern_02/fern_02_opt.glb',
    ratio: 0.08,
    error: 0.04,
  },
  {
    id: 'shrub_03',
    input: 'shrub_03/shrub_03_1k.gltf',
    output: 'shrub_03/shrub_03_opt.glb',
    ratio: 0.08,
    error: 0.05,
  },
  {
    id: 'weed_plant_02',
    input: 'weed_plant_02/weed_plant_02_1k.gltf',
    output: 'weed_plant_02/weed_plant_02_opt.glb',
    ratio: 0.06,
    error: 0.05,
  },
];

async function main() {
  await MeshoptSimplifier.ready;
  const io = new NodeIO();

  let totalBefore = 0;
  let totalAfter = 0;

  for (const t of TARGETS) {
    const inPath = path.join(ASSETS_ENV, t.input);
    const outPath = path.join(ASSETS_ENV, t.output);
    const doc = await io.read(inPath);
    const before = countTriangles(doc);
    await doc.transform(
      weld(),
      simplify({ simplifier: MeshoptSimplifier, ratio: t.ratio, error: t.error }),
    );
    const after = countTriangles(doc);
    await io.write(outPath, doc);
    const stat = await fs.stat(outPath);

    totalBefore += before;
    totalAfter += after;
    const pct = ((after / Math.max(before, 1)) * 100).toFixed(1);
    console.log(
      `[Optimized] ${t.id.padEnd(24)} | ${String(before).padStart(7)} -> ${String(after).padStart(5)} tris (${pct}%) | ${(stat.size / 1024).toFixed(0)} KB`,
    );
  }

  console.log(
    `\nTotal base asset triangles: ${totalBefore.toLocaleString()} -> ${totalAfter.toLocaleString()} (${((totalAfter / totalBefore) * 100).toFixed(1)}%)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
