import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i];
    if (key.startsWith('--')) {
      args[key.slice(2)] = argv[i + 1];
      i++;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv);
  const url = args.url || 'http://127.0.0.1:3101/';
  const phase = Number(args.phase || '1');
  const outDir = args.out || path.join(process.cwd(), 'qa-out');
  const shots = args.shotsB64
    ? JSON.parse(Buffer.from(args.shotsB64, 'base64').toString('utf8'))
    : args.shots
      ? JSON.parse(args.shots)
      : [{ name: 'default', waitMs: 700 }];

  await fs.mkdir(outDir, { recursive: true });

  const browser = await chromium.launch({
    executablePath: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    headless: true,
    args: [
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--no-sandbox',
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();

  const consoleErrors = [];
  const consoleWarnings = [];
  const pageErrors = [];

  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error') {
      consoleErrors.push(text);
    } else if (msg.type() === 'warning') {
      consoleWarnings.push(text);
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      consoleErrors.push(`HTTP ${res.status()} ${res.url()}`);
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(String(err));
  });

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForFunction(
    () => {
      const app = window.__FOREST_APP__;
      const ls = document.getElementById('loading-screen');
      return Boolean(app) && (!ls || ls.classList.contains('hidden'));
    },
    { timeout: 45000 },
  );

  // Give WebGL a moment to settle initial frames
  await page.waitForTimeout(1400);

  const savedScreenshots = [];

  for (const shot of shots) {
    if (shot.mode) {
      await page.evaluate((m) => window.__FOREST_APP__.setCameraMode(m), shot.mode);
    }
    if (typeof shot.jumpToShot === 'number') {
      await page.evaluate((idx) => window.__FOREST_APP__.jumpToShot(idx), shot.jumpToShot);
    }
    if (shot.pose) {
      await page.evaluate(
        ([pos, target]) => window.__FOREST_APP__.setCameraPose(pos, target),
        [shot.pose.pos, shot.pose.target],
      );
    }
    if (shot.frameDeer) {
      await page.evaluate((cfg) => {
        const snaps = window.__FOREST_APP__.getDeerSnapshots();
        const d = snaps.find((x) => x.id === cfg.id) || snaps[0];
        if (!d) return;
        const pos = [
          d.position.x + cfg.offset[0],
          d.position.y + cfg.offset[1],
          d.position.z + cfg.offset[2],
        ];
        const target = [d.position.x, d.position.y + 0.85, d.position.z];
        window.__FOREST_APP__.setCameraPose(pos, target);
      }, shot.frameDeer);
    }
    if (shot.seek !== undefined) {
      await page.evaluate((t) => window.__FOREST_APP__.seekCinematic?.(t), shot.seek);
    }
    await page.waitForTimeout(shot.waitMs ?? 700);
    const outPath = path.join(outDir, `phase${phase}_${shot.name}.png`);
    await page.screenshot({ path: outPath, timeout: 25000 });
    savedScreenshots.push(outPath);
  }

  const telemetry1 = await page.evaluate(() => {
    const app = window.__FOREST_APP__;
    return {
      stats: app.getStats(),
      speciesCounts: app.getSpeciesCounts?.() ?? null,
      colliderCount: app.getColliderCount?.() ?? null,
      deerCount: app.getDeerSnapshots?.().length ?? 0,
      deerT0: (app.getDeerSnapshots?.() ?? []).map((d) => ({
        id: d.id,
        species: d.species,
        state: d.state,
        speed: Number(d.speed.toFixed(3)),
        pos: [Number(d.position.x.toFixed(2)), Number(d.position.y.toFixed(2)), Number(d.position.z.toFixed(2))],
      })),
    };
  });

  let deerT1 = null;
  if (telemetry1.deerCount > 0) {
    await page.waitForTimeout(2000);
    deerT1 = await page.evaluate(() =>
      (window.__FOREST_APP__.getDeerSnapshots?.() ?? []).map((d) => ({
        id: d.id,
        state: d.state,
        speed: Number(d.speed.toFixed(3)),
        pos: [Number(d.position.x.toFixed(2)), Number(d.position.y.toFixed(2)), Number(d.position.z.toFixed(2))],
      })),
    );
  }

  await browser.close();

  const report = {
    phase,
    url,
    consoleErrors,
    consoleWarnings,
    pageErrors,
    telemetry: { ...telemetry1, deerT1 },
    screenshots: savedScreenshots,
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
