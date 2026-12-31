import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import pool from '../db/pool.js';
import { registerFileAsset } from './files.js';

const uploads = new URL('../../data/uploads/', import.meta.url);
const MAX_IMAGE_BYTES = 45 * 1024;

const digest = value => createHash('sha256').update(value).digest('hex');

function readWebP(value) {
  if (typeof value !== 'string' || value.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4
      || !/^[a-zA-Z0-9+/]+={0,2}$/.test(value)) return null;
  const data = Buffer.from(value, 'base64');
  if (data.length < 20 || data.length > MAX_IMAGE_BYTES
      || data.toString('ascii', 0, 4) !== 'RIFF'
      || data.readUInt32LE(4) + 8 !== data.length
      || data.toString('ascii', 8, 12) !== 'WEBP') return null;
  return data;
}

function storeStill(data, coachId, written) {
  const name = `exercise-still-${digest(data)}.webp`;
  const file = fileURLToPath(new URL(name, uploads));
  registerFileAsset(name, coachId, 'content');
  if (!fs.existsSync(file)) {
    written.add(file);
    fs.writeFileSync(file, data, { flag: 'wx' });
  }
  return `/uploads/${name}`;
}

export function importExerciseDemoStills(stills, coachId) {
  if (!Array.isArray(stills) || stills.length < 1 || stills.length > 8) {
    return { error: 'Send 1 to 8 exercise stills per batch.' };
  }
  const prepared = stills.map(still => ({
    id: still?.id,
    source: still?.source,
    square: readWebP(still?.square),
    wide: readWebP(still?.wide),
  }));
  if (prepared.some(({ id, source, square, wide }) =>
    !Number.isSafeInteger(id) || id < 1 || typeof source !== 'string' || !/^[a-f0-9]{64}$/.test(source)
    || !square || !wide)) {
    return { error: 'Each exercise needs a matching demo and two valid WebP stills.' };
  }

  const written = new Set();
  const skipped = [];
  try {
    pool.transaction(() => {
      for (const { id, source, square, wide } of prepared) {
        const exercise = pool.query(
          "SELECT demo_video_url FROM exercises WHERE id = ? AND status = 'published'", [id],
        ).rows[0];
        if (!exercise?.demo_video_url || digest(exercise.demo_video_url) !== source) {
          skipped.push(id);
          continue;
        }
        pool.query(`
          INSERT INTO exercise_demo_stills (exercise_id, source_url, square_url, wide_url)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(exercise_id) DO UPDATE SET
            source_url = excluded.source_url, square_url = excluded.square_url, wide_url = excluded.wide_url
        `, [id, exercise.demo_video_url, storeStill(square, coachId, written), storeStill(wide, coachId, written)]);
      }
    });
  } catch (error) {
    for (const file of written) fs.rmSync(file, { force: true });
    throw error;
  }
  return { updated: prepared.length - skipped.length, skipped };
}
