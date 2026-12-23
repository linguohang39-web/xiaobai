import path from 'node:path';
import sharp from 'sharp';

const ROOT = path.resolve(process.cwd());
const LOGO = path.join(ROOT, 'public/assets/xiaobai-logo.png');
const BG = '#FFFBF3';

const targets = [
  { file: 'assets/cover.png', ratio: 0.56 },
  { file: 'public/hero.webp', ratio: 0.58 },
  { file: 'public/default-avatar.webp', ratio: 0.72 },
  { file: 'public/logo.png', ratio: 0.72 },
  { file: 'public/logo.webp', ratio: 0.72 },
  { file: 'public/logo-256.png', ratio: 0.72 },
  { file: 'public/logo-256.webp', ratio: 0.72 },
  { file: 'public/logo-512.png', ratio: 0.72 },
  { file: 'public/logo-512.webp', ratio: 0.72 },
];

async function main() {
  let trimmed;
  try {
    trimmed = await sharp(LOGO).flatten({ background: '#FFFFFF' }).trim({ threshold: 12 }).png().toBuffer();
  } catch {
    trimmed = await sharp(LOGO).flatten({ background: '#FFFFFF' }).png().toBuffer();
  }

  for (const target of targets) {
    const abs = path.join(ROOT, target.file);
    const meta = await sharp(abs).metadata();
    const logoSize = Math.max(1, Math.round(Math.min(meta.width, meta.height) * target.ratio));
    const { data, info } = await sharp(trimmed)
      .resize({ width: logoSize, height: logoSize, fit: 'inside', withoutEnlargement: false })
      .png()
      .toBuffer({ resolveWithObject: true });

    const left = Math.round((meta.width - info.width) / 2);
    const top = Math.round((meta.height - info.height) / 2);
    let pipeline = sharp({
      create: { width: meta.width, height: meta.height, channels: 3, background: BG },
    }).composite([{ input: data, left, top, blend: 'multiply' }]);

    pipeline = meta.format === 'png'
      ? pipeline.png({ compressionLevel: 9 })
      : pipeline.webp({ quality: 90 });

    await pipeline.toFile(abs);
    console.log(`[brand] ${target.file} ${meta.width}x${meta.height} (${meta.format})`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
