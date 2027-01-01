import bcrypt from 'bcrypt';
import { randomBytes } from 'node:crypto';
import pool, { backupDatabase } from './pool.js';
import { DEFAULT_CLIENT_TASKS } from '../lib/default-tasks.js';
import { CARLA, NEW_EXERCISES, SESSIONS as CARLA_SESSIONS } from './seed-carla-phase-1.js';
import { DAN_PHASE_2, SESSIONS as DAN_PHASE_2_SESSIONS } from './seed-dan-phase-2.js';

// Run-once content/schema migrations, applied on every boot. This is how
// content reaches an ALREADY-POPULATED production DB without the destructive
// seed reseed (which wipes user data). Once real users exist we never bump
// SEED_VERSION; instead we add a migration here.
//
// Rules for each migration:
//   - `name` is a stable unique id (dated). Never rename or reuse a name.
//   - `up()` must be safe and additive: create/insert/update content, never
//     delete user-generated rows. Use INSERT OR IGNORE / IF NOT EXISTS so a
//     half-applied run is recoverable.
//   - Each runs exactly once (tracked in schema_migrations).
//
// Example:
//   { name: '2026-06-10-add-mobility-program', up: () => { pool.query('INSERT ...'); } },
const MIGRATIONS = [
  {
    name: '2026-12-31-restore-thoracic-rotations-demo',
    up: () => pool.query(`
      UPDATE exercises
      SET demo_video_url = ?
      WHERE id = 1293 AND name = 'Thoracic Rotations' AND demo_video_url = ?
    `, ['https://www.youtube.com/watch?v=_zENMmeAn28', 'https://vimeo.com/413788821']),
  },
  {
    name: '2026-12-31-exercise-demo-stills',
    up: () => pool.query(`
      CREATE TABLE IF NOT EXISTS exercise_demo_stills (
        exercise_id INTEGER PRIMARY KEY REFERENCES exercises(id) ON DELETE CASCADE,
        source_url TEXT NOT NULL,
        square_url TEXT NOT NULL,
        wide_url TEXT NOT NULL
      )
    `),
  },
  {
    name: '2026-12-31-recover-handsdan-admin-coach',
    up: () => {
      // Time-limited account recovery requested by the app owner. The link
      // stays outside source control. Only its reset-token digest is used here.
      const email = 'admin@handsdan.com';
      const expiresAt = '2026-12-31T12:45:28.869Z';
      if (Date.now() >= Date.parse(expiresAt)) return;

      pool.query('BEGIN IMMEDIATE');
      try {
        let account = pool.query(
          'SELECT id, role FROM users WHERE LOWER(email) = ?', [email],
        ).rows[0];

        if (!account || account.role !== 'coach') {
          // New or promoted accounts must set their own password through
          // recovery. Invalidate existing credentials before granting access.
          const unusablePassword = bcrypt.hashSync(randomBytes(32).toString('hex'), 10);
          if (!account) {
            account = pool.query(
              "INSERT INTO users (email, name, role, password_hash) VALUES (?, ?, 'coach', ?) RETURNING id",
              [email, 'Handsdan Admin', unusablePassword],
            ).rows[0];
          } else {
            pool.query("UPDATE users SET role = 'coach', password_hash = ? WHERE id = ?", [unusablePassword, account.id]);
            pool.query("UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL", [account.id]);
            pool.query("UPDATE password_reset_tokens SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL", [account.id]);
          }
        }

        pool.query(
          'INSERT OR IGNORE INTO password_reset_tokens (user_id, token, expires_at) VALUES (?, ?, ?)',
          [account.id, 'ebb31aa752277a7505c65b1a47a818d08df474be403ec5e00983b771f5ee99be', expiresAt],
        );
        pool.query('COMMIT');
      } catch (error) {
        pool.query('ROLLBACK');
        throw error;
      }
    },
  },
  {
    name: '2026-12-31-retire-tumbling-fundamentals',
    up: () => {
      const program = pool.query(
        "SELECT id FROM programs WHERE id = 16 AND title = 'AMS | Tumbling Fundamentals'"
      ).rows[0];
      if (!program) return;

      pool.query("UPDATE programs SET status = 'draft', visible = 0, featured = 0 WHERE id = ?", [program.id]);
      pool.query(`
        UPDATE workouts SET status = 'draft', visible = 0
        WHERE program_id = ? AND owner_user_id IS NULL
      `, [program.id]);
      pool.query(`
        DELETE FROM explore_section_items
        WHERE (item_type = 'program' AND item_id = ?)
           OR (item_type = 'workout' AND item_id IN (
             SELECT id FROM workouts WHERE program_id = ? AND owner_user_id IS NULL
           ))
      `, [program.id, program.id]);
    },
  },
  {
    name: '2026-12-31-feature-beginner-bodyweight-main-workouts',
    up: () => {
      // Retarget the curated cards while preserving the original workouts and logs.
      pool.query(`
        WITH main_sessions(warmup_id, workout_id, position) AS (
          VALUES (56, 57, 0), (58, 59, 1), (60, 61, 2),
                 (62, 63, 3), (64, 65, 4), (66, 67, 5)
        )
        UPDATE explore_section_items AS item
        SET (item_id, sort_order) = (
          SELECT workout_id, position FROM main_sessions WHERE warmup_id = item.item_id
        )
        WHERE item.item_type = 'workout'
          AND item.section_id IN (
            SELECT id FROM explore_sections
            WHERE title = 'Bodyweight' AND parent_tab = 'fitness'
          )
          AND EXISTS (
            SELECT 1 FROM main_sessions
            JOIN workouts AS main ON main.id = main_sessions.workout_id
            JOIN workouts AS warmup ON warmup.id = main_sessions.warmup_id
            WHERE warmup.id = item.item_id
              AND main.program_id = 31 AND warmup.program_id = main.program_id
              AND main.week_number = warmup.week_number AND main.status = 'published'
              AND NOT EXISTS (
                SELECT 1 FROM explore_section_items AS other
                WHERE other.section_id = item.section_id AND other.item_type = 'workout'
                  AND other.item_id = main.id
              )
          )
      `);
    },
  },
  {
    name: '2026-12-31-beginner-bodyweight-main-workout-covers',
    up: () => {
      // The old week-one card was a free preview. Preserve that entry point
      // when Explore opens the week's main training block.
      pool.query(`
        UPDATE workouts SET is_free_preview = 1
        WHERE id = 57 AND program_id = 31 AND status = 'published'
          AND week_number = 1 AND day_number = 2
      `);

      const covers = [
        [57, 1103, 'bodyweight-main-02'],
        [59, 410, 'bodyweight-main-04'],
        [61, 364, 'bodyweight-main-06'],
        [63, 405, 'bodyweight-main-08'],
        [65, 51, 'bodyweight-main-10'],
        [67, 411, 'bodyweight-main-12'],
      ];

      for (const [workoutId, exerciseId, cover] of covers) {
        pool.query(`
          UPDATE workouts SET image_url = ?
          WHERE id = ? AND program_id = 31 AND status = 'published'
            AND COALESCE(TRIM(image_url), '') = ''
            AND EXISTS (
              SELECT 1 FROM workout_exercises
              WHERE workout_id = workouts.id AND exercise_id = ?
            )
        `, [`/uploads/workout-covers/${cover}.webp`, workoutId, exerciseId]);
      }
    },
  },
  {
    name: '2026-12-31-use-movement-covers-in-explore',
    up: () => {
      const coverUrl = name => `/uploads/workout-covers/${name}.webp`;
      const programs = [
        [1, 'ground-zero.jpg', 'program-ground-zero-mobility'],
        [4, 'eagle-hang.jpg', 'program-fundamentals-cossack'],
        [5, 'flag.jpg', 'program-lower-split-squat'],
        [6, 'back-lever.jpg', 'program-upper-parallette-push-up'],
        [7, 'deadlift.jpg', 'program-conditioning-box-jump'],
        [8, 'mobility-neck.jpg', 'program-prehab-shoulder-swimmers'],
        [9, 'mobility-hip.jpg', 'program-prehab-hip-90-90'],
        [15, 'eagle-hang.jpg', 'program-rings-support'],
        [17, 'back-lever.jpg', 'program-rings-dip'],
        [18, 'mobility-seated.jpg', 'program-stretch-lower-pancake'],
        [19, 'mobility-arms-up.jpg', 'program-stretch-upper-thoracic'],
        [38, 'rebuild.jpg', 'program-rebuild-step-up'],
        [39, 'prime.jpg', 'program-prime-goblet-squat'],
        [41, 'pickleball-home-3x.svg', 'pickleball-home-3x-bear-rotation'],
        [42, 'pickleball-home-2x.svg', 'pickleball-home-2x-reverse-lunge'],
        [45, 'pickleball-gym-3x.svg', 'pickleball-gym-3x-deadlift'],
        [46, 'pickleball-gym-2x.svg', 'pickleball-gym-2x-copenhagen'],
        [48, 'pickleball-level-1.svg', 'pickleball-mobility-fire-hydrant'],
      ];

      for (const [id, previousCover, cover] of programs) {
        pool.query(`
          UPDATE programs SET image_url = ?
          WHERE id = ? AND status = 'published' AND image_url = ?
        `, [coverUrl(cover), id, `/programs/${previousCover}`]);
      }

      const workouts = [
        [520, '/uploads/1776240769193-xa2tq.png', 268, 'sweat-01-single-arm-snatch'],
        [1169, '/prehab/shoulder.jpg', 250, 'prehab-shoulder-home'],
        [1170, '/prehab/shoulder.jpg', 48, 'prehab-shoulder-gym'],
        [1171, '/prehab/back.jpg', 279, 'prehab-spine-home'],
        [1172, '/prehab/back.jpg', 38, 'prehab-spine-gym'],
        [1173, '/prehab/hip.jpg', 174, 'prehab-hip-home'],
        [1174, '/prehab/hip.jpg', 145, 'prehab-hip-gym'],
        [1175, '/prehab/ankle.jpg', 269, 'prehab-calf-raise'],
        [1176, '/prehab/shoulder.jpg', 225, 'prehab-frozen-shoulder'],
        [1201, '', 19, 'trx-beginner-chest-press'],
        [1209, '', 218, 'hamstrings-glutes-deadlift'],
        [1212, '', 176, 'sweat-02-ball-slam'],
        [1213, '', 93, 'full-body-frog-stretch'],
      ];

      for (const [id, previousCover, exerciseId, cover] of workouts) {
        pool.query(`
          UPDATE workouts SET image_url = ?
          WHERE id = ? AND status = 'published' AND COALESCE(TRIM(image_url), '') = ?
            AND EXISTS (
              SELECT 1 FROM workout_exercises
              WHERE workout_id = workouts.id AND exercise_id = ?
            )
        `, [coverUrl(cover), id, previousCover, exerciseId]);
      }

      // Pin each poster to the class and the previous Vimeo snapshot.
      const followAlongs = [
        [422, '1019919243', '1938400369', 'follow-spine-mobility'],
        [423, '1019919195', '1938402067', 'follow-knee-mobility'],
        [424, '1019919224', '1943634270', 'follow-level-2'],
        [425, '1019919263', '1938397279', 'follow-standing-hip'],
        [1148, '1050901485', '1975602238', 'follow-full-body-mobility-floor'],
        [1192, '941419661', '1844405307', 'follow-trx'],
        [1193, '425084783/183494c968', '1570158408', 'follow-handstand'],
        [1194, '921432761', '1814128833', 'follow-l-sit'],
        [1195, '964915583/81962fd988', '1877544089', 'follow-ankle-mobility'],
        [1196, '963818482/d3c830d8a8', '1876532250', 'follow-shoulder-mobility'],
        [1197, '958682750', '1875674029', 'follow-cars'],
        [1198, '953754850', '1875674178', 'follow-hips-shoulders-spine'],
        [1199, '1010436611', '1927800894', 'follow-spine-mobility-long'],
        [1200, '957984260', '1875673896', 'follow-full-body-mobility'],
      ];

      for (const [id, video, previousCover, cover] of followAlongs) {
        pool.query(`
          UPDATE workouts SET image_url = ?
          WHERE id = ? AND status = 'published' AND workout_type = 'follow_along'
            AND video_url = ? AND image_url LIKE ?
        `, [coverUrl(cover), id, `https://vimeo.com/${video}`, `https://i.vimeocdn.com/video/${previousCover}-%`]);
      }

      pool.query(`
        UPDATE challenges SET image_url = ?
        WHERE id = 1 AND title = 'Ground Zero Get Up' AND COALESCE(TRIM(image_url), '') = ''
      `, [coverUrl('challenge-ground-zero-get-up')]);
    },
  },
  {
    name: '2026-12-31-restore-original-ams-program-covers',
    up: () => {
      const covers = [
        [1, 'ground-zero.jpg', 'program-ground-zero-mobility.webp'],
        [38, 'rebuild.jpg', 'program-rebuild-step-up.webp'],
        [39, 'prime.jpg', 'program-prime-goblet-squat.webp'],
      ];

      for (const [id, original, refreshed] of covers) {
        pool.query(`
          UPDATE programs SET image_url = ?
          WHERE id = ? AND image_url = ?
            AND EXISTS (
              SELECT 1 FROM explore_section_items item
              JOIN explore_sections section ON section.id = item.section_id
              WHERE item.item_type = 'program' AND item.item_id = programs.id
                AND section.parent_tab = 'fitness' AND section.title = 'AMS | Ageless Movement System'
            )
        `, [`/programs/${original}`, id, `/uploads/workout-covers/${refreshed}`]);
      }
    },
  },
  {
    name: '2026-12-31-use-rings-skill-cover-for-rings-1',
    up: () => {
      pool.query(`
        UPDATE programs SET image_url = '/uploads/workout-covers/program-rings-1-false-grip.webp'
        WHERE id = 17 AND title = 'AMS | Rings 1'
          AND image_url = '/uploads/workout-covers/program-rings-dip.webp'
      `);
    },
  },
  {
    name: '2026-12-31-use-kettlebell-swing-cover-for-conditioning',
    up: () => {
      pool.query(`
        UPDATE programs SET image_url = '/uploads/workout-covers/program-conditioning-kettlebell-swing.webp'
        WHERE id = 7 AND title = 'AMS | Conditioning'
          AND image_url = '/uploads/workout-covers/program-conditioning-box-jump.webp'
      `);
    },
  },
  // Bundled workout covers depend only on the base catalog, which is
  // installed before migrations run. Apply them ahead of client imports.
  {
    name: '2026-12-31-add-bodyweight-and-gymnastics-workout-covers',
    up: () => {
      // Each still comes from the linked exercise demo. The six Beginner
      // Bodyweight sessions share Wrist Series, so each shows a different pose.
      const covers = [
        [56, 'Bodyweight - Beginner - Session 1', 361, 'beginner-bodyweight-01'],
        [58, 'Bodyweight - Beginner - Session 3', 361, 'beginner-bodyweight-03'],
        [60, 'Bodyweight - Beginner - Session 5', 361, 'beginner-bodyweight-05'],
        [62, 'Bodyweight - Beginner - Session 7', 361, 'beginner-bodyweight-07'],
        [64, 'Bodyweight - Beginner - Session 9', 361, 'beginner-bodyweight-09'],
        [66, 'Bodyweight - Beginner - Session 11', 361, 'beginner-bodyweight-11'],
        [51, 'Bodyweight - GST  Calisthenics - Session 1', 409, 'hollow-body-rocks'],
        [1202, 'Rings | Beginner', 40, 'ring-row'],
        [1203, 'Rings | Intermediate', 83, 'false-grip-chin-hold'],
        [1210, 'Gymnastics Strength Fundamentals | Beginner', 254, 'shrimp-squat'],
        [1211, 'Gymnastics Strength Fundamentals | Intermediate', 349, 'tuck-planche'],
      ];

      for (const [workoutId, title, exerciseId, filename] of covers) {
        pool.query(`
          UPDATE workouts SET image_url = ?
          WHERE id = ? AND title = ? AND status = 'published'
            AND COALESCE(TRIM(image_url), '') = ''
            AND EXISTS (
              SELECT 1 FROM workout_exercises
              WHERE workout_id = workouts.id AND exercise_id = ?
            )
        `, [`/uploads/workout-covers/${filename}.webp`, workoutId, title, exerciseId]);
      }
    },
  },
  {
    name: '2026-12-31-focus-handstand-program-covers',
    up: () => {
      const covers = [
        [12, 'AMS | Handstand | Conditioning', 'handstand-straddle.jpg', 'handstand-parallettes.webp'],
        [13, 'AMS | Handstand | Fundamentals', 'handstand-sunset.jpg', 'handstand-straight-line.webp'],
        [14, 'AMS | Handstand | Technique', 'handstand-straddle.jpg', 'handstand-straddle-balance.webp'],
        [25, 'Bodyweight | Handstands', 'handstand-sunset.jpg', 'handstand-straight-line.webp'],
        [35, 'AMS Advanced | H2', 'handstand-sunset.jpg', 'handstand-parallettes.webp'],
      ];

      for (const [programId, title, previousCover, cover] of covers) {
        pool.query(`
          UPDATE programs SET image_url = ?
          WHERE id = ? AND title = ? AND status = 'published' AND image_url = ?
        `, [`/uploads/workout-covers/${cover}`, programId, title, `/programs/${previousCover}`]);
      }
    },
  },
  // Seed the initial Terms / Privacy consent versions (SECURITY.md L8). The
  // copy still needs legal review — version dates let us prompt re-consent when
  // it changes. Idempotent via the UNIQUE(kind, version) constraint.
  {
    name: '2026-06-13-seed-consent-versions',
    up: () => {
      pool.query("INSERT OR IGNORE INTO consent_versions (kind, version, summary, effective_date, is_current) VALUES ('terms', '2026-06-13', 'Initial Terms of Service', '2026-06-13', 1)");
      pool.query("INSERT OR IGNORE INTO consent_versions (kind, version, summary, effective_date, is_current) VALUES ('privacy', '2026-06-13', 'Initial Privacy Policy', '2026-06-13', 1)");
    },
  },
  // Backfill the upload access registry (SECURITY.md L1) so EXISTING personal
  // uploads are locked to their owner (+ the owner's coach / conversation
  // members), not any logged-in user. Records only private/message files;
  // coach-uploaded shared content is left unregistered (the gate allows unknown
  // files). Idempotent via the filename PK (INSERT OR IGNORE).
  {
    name: '2026-06-16-backfill-file-assets',
    up: () => {
      const fnameOf = (u) => (typeof u === 'string' && u.startsWith('/uploads/')) ? u.slice('/uploads/'.length) : null;
      const reg = (url, owner, visibility, convId = null) => {
        const fn = fnameOf(url);
        if (!fn) return;
        pool.query(
          'INSERT OR IGNORE INTO file_assets (filename, owner_user_id, visibility, conversation_id) VALUES (?, ?, ?, ?)',
          [fn, owner ?? null, visibility, convId],
        );
      };
      for (const r of pool.query('SELECT user_id, photo_front_url, photo_side_url, photo_back_url FROM checkins').rows) {
        reg(r.photo_front_url, r.user_id, 'private');
        reg(r.photo_side_url, r.user_id, 'private');
        reg(r.photo_back_url, r.user_id, 'private');
      }
      for (const r of pool.query('SELECT user_id, video_url FROM benchmark_attempts').rows) reg(r.video_url, r.user_id, 'private');
      for (const r of pool.query('SELECT user_id, profile_image_url FROM client_profiles').rows) reg(r.profile_image_url, r.user_id, 'private');
      for (const r of pool.query('SELECT user_id, photo_url FROM nutrition_logs').rows) reg(r.photo_url, r.user_id, 'private');
      // Avatars: client avatars are personal; coach avatars are shown publicly.
      for (const r of pool.query('SELECT id, role, avatar_url FROM users').rows) reg(r.avatar_url, r.id, r.role === 'client' ? 'private' : 'content');
      // Chat attachments: scope to their conversation.
      for (const r of pool.query('SELECT sender_id, conversation_id, attachment_url FROM messages WHERE attachment_url IS NOT NULL').rows) reg(r.attachment_url, r.sender_id, 'message', r.conversation_id);
    },
  },
  // Multi-coach isolation (SECURITY.md Tier 2): existing coaches kept full
  // cross-coach capability under the head-coach model, so backfill them to
  // is_admin=1 (no behaviour change). Coaches created later default to 0 and are
  // scoped to themselves. Review/demote specific coaches as the team grows.
  {
    name: '2026-06-16-backfill-coach-is-admin',
    up: () => {
      pool.query("UPDATE users SET is_admin = 1 WHERE role = 'coach' AND COALESCE(is_admin, 0) = 0");
    },
  },
  // Fix L1 keying: the backfill above keyed benchmark videos by their sub-path
  // ('benchmarks/<uuid>.mp4'), but the /uploads gate looks files up by BASENAME,
  // so those rows never matched and the videos stayed readable by any user.
  // Filenames are globally-unique UUIDs → basename keying is collision-free.
  // Drop the mis-keyed rows (any filename containing '/') and re-register
  // benchmark videos by basename, private to the submitter.
  {
    name: '2026-06-16-fix-file-assets-benchmark-keying',
    up: () => {
      pool.query("DELETE FROM file_assets WHERE filename LIKE '%/%'");
      for (const r of pool.query('SELECT user_id, video_url FROM benchmark_attempts WHERE video_url IS NOT NULL').rows) {
        const fn = (typeof r.video_url === 'string' && r.video_url.includes('/uploads/'))
          ? r.video_url.split('/').filter(Boolean).pop()
          : null;
        if (fn) pool.query('INSERT OR IGNORE INTO file_assets (filename, owner_user_id, visibility) VALUES (?, ?, ?)', [fn, r.user_id, 'private']);
      }
    },
  },
  // Draft/Published rollout: workouts.status existed before this feature but
  // was never used for client gating (clients gate on `visible`), so ~92% of
  // coach workouts sit at the column default 'draft' while being fully live.
  // Backfill every existing coach-template workout (owner_user_id IS NULL) to
  // 'published' so adding the new client-side status guard doesn't hide live
  // content. Runs once; workouts created after this default to 'draft' via the
  // route and are the only drafts going forward. Client-built workouts
  // (owner_user_id set) are left untouched - their status is irrelevant.
  {
    name: '2026-06-12-backfill-coach-workout-status-published',
    up: () => {
      pool.query(
        "UPDATE workouts SET status = 'published' WHERE owner_user_id IS NULL AND COALESCE(status, '') <> 'published'",
      );
    },
  },
  // Move the Kettlebell Foundations program to the front of the "Programs"
  // Explore section (it was added last, so it sat off-screen at the end of
  // the carousel). Pure sort_order change - no user data touched.
  {
    name: '2026-05-27-kettlebell-front-of-programs',
    up: () => {
      const sec = pool.query("SELECT id FROM explore_sections WHERE title = 'Programs' AND content_type = 'program' LIMIT 1").rows[0];
      const kb = pool.query("SELECT id FROM programs WHERE title LIKE 'Kettlebell Foundations%' LIMIT 1").rows[0];
      if (!sec || !kb) return;
      const min = pool.query('SELECT MIN(sort_order) AS m FROM explore_section_items WHERE section_id = ?', [sec.id]).rows[0]?.m ?? 0;
      pool.query(
        "UPDATE explore_section_items SET sort_order = ? WHERE section_id = ? AND item_type = 'program' AND item_id = ?",
        [min - 1, sec.id, kb.id],
      );
    },
  },
  // Rename the kettlebell program to the AMS family naming, give it the
  // Kinstretch image, and hide the Kinstretch program from Explore.
  {
    name: '2026-05-27-rename-kettlebell-reuse-kinstretch-image',
    up: () => {
      const ks = pool.query("SELECT id, image_url FROM programs WHERE title LIKE 'AMS | Kinstretch%' LIMIT 1").rows[0];
      const kb = pool.query("SELECT id FROM programs WHERE title LIKE 'Kettlebell Foundations%' LIMIT 1").rows[0];
      if (kb) {
        pool.query(
          "UPDATE programs SET title = 'AMS | Kettlebell Foundations', image_url = ? WHERE id = ?",
          [ks?.image_url || null, kb.id],
        );
      }
      if (ks) {
        pool.query("DELETE FROM explore_section_items WHERE item_type = 'program' AND item_id = ?", [ks.id]);
        pool.query('UPDATE programs SET visible = 0 WHERE id = ?', [ks.id]);
      }
    },
  },
  // Strip the trailing ".0" from whole-number reps (a float artifact from the
  // spreadsheet imports: "10.0" should read "10"). Only touches values that
  // are a plain integer followed by ".0" - free-text reps like "8-10", "60s",
  // "1:00", "x2" are left alone. There are no genuine fractional reps.
  {
    name: '2026-05-27-strip-float-reps',
    up: () => {
      for (const table of ['workout_exercises', 'workout_exercise_alternates']) {
        pool.query(
          `UPDATE ${table}
             SET reps = substr(reps, 1, length(reps) - 2)
           WHERE reps LIKE '%.0'
             AND length(reps) > 2
             AND substr(reps, 1, length(reps) - 2) NOT GLOB '*[^0-9]*'`,
        );
      }
    },
  },
  // Retire the "Beta Testers" community group. The server no longer recreates
  // it; this removes the existing row + its memberships/reads/stars, but only
  // if no messages were ever posted (so any real discussion is preserved).
  {
    name: '2026-05-27-remove-beta-testers-group',
    up: () => {
      const g = pool.query(
        "SELECT id FROM conversations WHERE type = 'group' AND title = 'Beta Testers' AND client_id IS NULL",
      ).rows[0];
      if (!g) return;
      const msgs = pool.query('SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ?', [g.id]).rows[0].c;
      if (msgs > 0) return;
      pool.query('DELETE FROM conversation_members WHERE conversation_id = ?', [g.id]);
      pool.query('DELETE FROM conversation_reads WHERE conversation_id = ?', [g.id]);
      pool.query('DELETE FROM conversation_stars WHERE conversation_id = ?', [g.id]);
      pool.query('DELETE FROM conversations WHERE id = ?', [g.id]);
    },
  },
  // Add a free "Testimonial Recording" session type for Coach Dan (user 2) so
  // clients can book a short recorded video chat from the testimonial flow.
  // event_format='testimonial' keeps it out of the normal 1:1 list; it's
  // reached by deep-link from the testimonial screen. Idempotent.
  {
    name: '2026-05-27-testimonial-recording-session',
    up: () => {
      const exists = pool.query(
        "SELECT id FROM coach_session_types WHERE coach_user_id = 2 AND event_format = 'testimonial'",
      ).rows[0];
      if (exists) return;
      pool.query(
        `INSERT INTO coach_session_types
           (coach_user_id, title, description, duration_minutes, price_cents, currency, event_format, is_active, sort_order)
         VALUES (2, 'Testimonial Recording',
           'A short, relaxed video call where you share your experience with Ageless Movement. With your permission we may feature clips on social media to help others discover the app.',
           15, 0, 'USD', 'testimonial', 1, 99)`,
      );
    },
  },
  // One-time password reset for the coach account so Dan can get back in
  // after losing the previous password. Runs once via schema_migrations and
  // never again - Dan changes the password from My Profile immediately
  // after first login. Safe to leave in the codebase since it's idempotent
  // (migration runs once) and a coach can always reset later via the same
  // path.
  {
    name: '2026-05-28-reset-coach-danny-password',
    up: () => {
      const hash = bcrypt.hashSync('AdminTemp2026!', 10);
      pool.query(
        "UPDATE users SET password_hash = ? WHERE email = 'danny@handsdan.com'",
        [hash],
      );
    },
  },
  // Same one-time reset for Coach Joonas (joonastics@gmail.com) so he can
  // log in on desktop. Idempotent via schema_migrations; Joonas changes the
  // password from My Profile immediately after first login. Silent no-op
  // on any DB where the email doesn't exist (e.g. dev seed).
  {
    name: '2026-05-28-reset-coach-joonas-password',
    up: () => {
      const hash = bcrypt.hashSync('JoonasTemp2026!', 10);
      pool.query(
        "UPDATE users SET password_hash = ? WHERE email = 'joonastics@gmail.com'",
        [hash],
      );
    },
  },
  // Joonas's live account (joonastics@gmail.com) was created as a CLIENT and
  // his role was never flipped to coach. The desktop router sends role=coach
  // to /admin and everyone else to /home, so he kept landing on the client
  // app with the onboarding checklist instead of the coach admin surface.
  // This sets role='coach' for that one account. Single-row, by email,
  // non-destructive (no delete - preserves the account + its coach profile).
  // Idempotent via schema_migrations; case-insensitive match; silent no-op
  // on any DB where the email doesn't exist (e.g. the dev seed, which uses
  // joonas@coach.com instead).
  {
    name: '2026-06-04-set-joonas-role-coach',
    up: () => {
      pool.query(
        "UPDATE users SET role = 'coach' WHERE LOWER(email) = LOWER(?)",
        ['joonastics@gmail.com'],
      );
    },
  },
  // Same one-time reset pattern for the dan@systemations.ai account so Dan
  // can log in via that email. Case-insensitive match in case the email is
  // stored with different casing. Silent no-op where the email doesn't exist.
  {
    name: '2026-05-28-reset-dan-systemations-password',
    up: () => {
      const hash = bcrypt.hashSync('Australia2026', 10);
      pool.query(
        "UPDATE users SET password_hash = ? WHERE LOWER(email) = LOWER(?)",
        [hash, 'Dan@systemations.ai'],
      );
    },
  },
  // Batch: four new exercises (Joonas demos) + merge two supine/inverted
  // duplicate rows Dan flagged. "Supine barbell <X>" and "Inverted barbell
  // <X>" describe the same movement; Supine is canonical because those
  // rows already have the demo videos.
  {
    name: '2026-05-29-exercises-batch-2',
    up: () => {
      const addIfMissing = (name, body_part, exercise_type, video) => {
        const existing = pool.query('SELECT id FROM exercises WHERE LOWER(name) = LOWER(?)', [name]).rows[0];
        if (existing) {
          // Backfill the video if the existing row lacks one.
          const cur = pool.query('SELECT demo_video_url FROM exercises WHERE id = ?', [existing.id]).rows[0];
          if (!cur?.demo_video_url) {
            pool.query('UPDATE exercises SET demo_video_url = ? WHERE id = ?', [video, existing.id]);
          }
          return existing.id;
        }
        return pool.query(
          'INSERT INTO exercises (name, body_part, exercise_type, demo_video_url) VALUES (?, ?, ?, ?) RETURNING id',
          [name, body_part, exercise_type, video],
        ).rows[0].id;
      };

      addIfMissing('Foam Roller Hack Squat',          'Quadriceps, Gluteus Maximus',     'Strength',  'https://vimeo.com/1190868003');
      addIfMissing('Ankle Plantarflexion Isometrics', 'Gastrocnemius, Soleus',           'Mobility',  'https://vimeo.com/1190865051');
      addIfMissing('Bench Hip Flexor Stretch',        'Hip Flexors, Quadriceps',         'Stretching','https://vimeo.com/1088672096');
      addIfMissing('Elbow Supination Banded',         'Forearm, Biceps',                 'Mobility',  'https://vimeo.com/1058403797');

      // Merge duplicates: redirect any workout_exercises rows, then delete
      // the dupe row. Scoped lookups by exact name so we only touch the
      // ones Dan flagged.
      const merges = [
        { fromName: 'Inverted Barbell Chin Up', toName: 'Supine Barbell Chin Up' },
        { fromName: 'Inverted Barbell Pull Up', toName: 'Supine Barbell Pull Up' },
      ];
      for (const { fromName, toName } of merges) {
        const from = pool.query('SELECT id FROM exercises WHERE name = ?', [fromName]).rows[0];
        const to   = pool.query('SELECT id FROM exercises WHERE name = ?', [toName]).rows[0];
        if (!from || !to) continue;
        pool.query('UPDATE workout_exercises SET exercise_id = ? WHERE exercise_id = ?', [to.id, from.id]);
        // Also catch any per-instance alternates / global alternatives pointing at the dupe.
        try { pool.query('UPDATE workout_exercise_alternates SET alternative_id = ? WHERE alternative_id = ?', [to.id, from.id]); } catch {}
        try { pool.query('UPDATE exercise_alternatives SET exercise_id = ? WHERE exercise_id = ?', [to.id, from.id]); } catch {}
        try { pool.query('UPDATE exercise_alternatives SET alternative_id = ? WHERE alternative_id = ?', [to.id, from.id]); } catch {}
        pool.query('DELETE FROM exercises WHERE id = ?', [from.id]);
      }
    },
  },
  // Final cleanup of the leaderboard seed on Dan's account: drop the mock
  // 28-day streak so the real workout-log-driven count takes over. (Steps,
  // welcome DM, and carnivore re-allocation handled by the migration below;
  // running this AFTER it so a single boot picks up everything.)
  {
    name: '2026-05-29-clear-dan-mock-streak',
    up: () => {
      const dan = pool.query(
        "SELECT id FROM users WHERE LOWER(email) = 'dan@systemations.ai'",
      ).rows[0];
      if (!dan) return;
      // Reset to zero; subsequent workout logs will bump current_streak and
      // best_streak normally via the explore.js workout-log handler.
      pool.query(
        'UPDATE streaks SET current_streak = 0, best_streak = 0, last_activity_date = NULL WHERE user_id = ?',
        [dan.id],
      );
    },
  },

  // Undo the side-effects of the leaderboard seed on Dan's REAL account:
  // mock step_logs were polluting his daily steps counter (and not
  // resetting), the welcome DM re-fired because a stale post_signup_tasks
  // row was still pending, and the carnivore meal schedule allocation
  // hadn't taken on the live DB. Idempotent on every step.
  {
    name: '2026-05-29-fix-dan-mock-data',
    up: () => {
      const dan = pool.query(
        "SELECT id FROM users WHERE LOWER(email) = 'dan@systemations.ai'",
      ).rows[0];
      if (!dan) return;

      // 1. Mock steps: clear last 14 days so Dan starts the day at zero
      //    and his real logging takes over.
      pool.query(
        "DELETE FROM step_logs WHERE user_id = ? AND date >= date('now', '-14 days')",
        [dan.id],
      );

      // 2. Carnivore allocation - re-apply (safe if already present).
      pool.query(
        "UPDATE client_profiles SET eating_style = 'carnivore' WHERE user_id = ?",
        [dan.id],
      );
      const carnivore = pool.query(
        "SELECT id FROM meal_schedules WHERE LOWER(title) LIKE '%carnivore%' LIMIT 1",
      ).rows[0];
      if (carnivore) {
        const already = pool.query(
          'SELECT id FROM client_meal_schedules WHERE user_id = ? AND meal_schedule_id = ?',
          [dan.id, carnivore.id],
        ).rows[0];
        if (!already) {
          pool.query(
            "INSERT INTO client_meal_schedules (user_id, meal_schedule_id, started_at) VALUES (?, ?, datetime('now'))",
            [dan.id, carnivore.id],
          );
        }
      }

      // 3. Welcome DM re-fire: mark any pending welcome_dm tasks for Dan
      //    as sent so the job runner skips them. (Also catches plans_nudge
      //    if a stale row is hanging around.)
      pool.query(
        "UPDATE post_signup_tasks SET sent_at = datetime('now') WHERE user_id = ? AND sent_at IS NULL",
        [dan.id],
      );

      // 4. Also clear any in_app_notifications targeted at Dan that are
      //    likely the re-fired welcome ("Welcome", "welcome" in title).
      pool.query(
        "DELETE FROM in_app_notifications WHERE audience = 'user' AND audience_user_id = ? AND LOWER(title) LIKE '%welcome%'",
        [dan.id],
      );
    },
  },
  // Populate streaks + steps for the @example.com seed clients (plus Dan)
  // so the client-side leaderboards aren't empty. Assigns Dan's carnivore
  // diet (meal_schedule id 24) + sets his eating_style so Home Targets
  // recompute to carnivore macros. Idempotent: re-runs leave existing rows
  // untouched but fill in anything missing.
  {
    name: '2026-05-29-seed-leaderboards-and-dan-carnivore',
    up: () => {
      const today = new Date();
      const dateNDaysAgo = (n) => {
        const d = new Date(today);
        d.setDate(d.getDate() - n);
        return d.toISOString().slice(0, 10);
      };

      // Deterministic-but-varied numbers driven off user id so the same
      // user always lands at the same rank between deploys.
      const targets = [];
      const ex = pool.query("SELECT id, name FROM users WHERE email LIKE '%@example.com' AND role = 'client'").rows;
      for (const u of ex) {
        const streak  = 2 + (u.id * 7) % 25;     // 2..26
        const best    = streak + ((u.id * 11) % 30);
        const baseSteps = 4500 + ((u.id * 137) % 6000); // 4500..10500
        targets.push({ user: u, streak, best, baseSteps });
      }

      // Dan - find by email so this works on the live DB; place him in the
      // upper half of the board so the mockup looks credible.
      const dan = pool.query(
        "SELECT id, name FROM users WHERE LOWER(email) = 'dan@systemations.ai'",
      ).rows[0];
      if (dan) {
        targets.push({ user: dan, streak: 28, best: 42, baseSteps: 11200, isDan: true });
      }

      for (const t of targets) {
        // Streaks - upsert. Existing rows update last_activity_date so the
        // leaderboard reads them as "current".
        const existing = pool.query('SELECT user_id FROM streaks WHERE user_id = ?', [t.user.id]).rows[0];
        if (existing) {
          pool.query(
            'UPDATE streaks SET current_streak = ?, best_streak = ?, last_activity_date = ? WHERE user_id = ?',
            [t.streak, t.best, dateNDaysAgo(0), t.user.id],
          );
        } else {
          pool.query(
            'INSERT INTO streaks (user_id, current_streak, best_streak, last_activity_date) VALUES (?, ?, ?, ?)',
            [t.user.id, t.streak, t.best, dateNDaysAgo(0)],
          );
        }

        // Step logs - 7 days, varying by day. Skip days the user already
        // has a row for (so a real-user import never gets overwritten).
        for (let d = 0; d < 7; d++) {
          const date = dateNDaysAgo(d);
          const hasRow = pool.query(
            'SELECT id FROM step_logs WHERE user_id = ? AND date = ?',
            [t.user.id, date],
          ).rows[0];
          if (hasRow) continue;
          const wiggle = 1 + ((t.user.id + d) * 0.13);
          const steps = Math.round(t.baseSteps * (0.75 + (wiggle - Math.floor(wiggle)) * 0.5));
          pool.query(
            'INSERT INTO step_logs (user_id, date, steps) VALUES (?, ?, ?)',
            [t.user.id, date, steps],
          );
        }
      }

      // Dan's carnivore allocation
      if (dan) {
        const carnivore = pool.query(
          "SELECT id FROM meal_schedules WHERE LOWER(title) LIKE '%carnivore%' LIMIT 1",
        ).rows[0];
        if (carnivore) {
          const already = pool.query(
            'SELECT id FROM client_meal_schedules WHERE user_id = ? AND meal_schedule_id = ?',
            [dan.id, carnivore.id],
          ).rows[0];
          if (!already) {
            pool.query(
              "INSERT INTO client_meal_schedules (user_id, meal_schedule_id, started_at) VALUES (?, ?, datetime('now'))",
              [dan.id, carnivore.id],
            );
          }
        }
        // Eating style on the profile so Home Targets recomputes macros to
        // the carnivore distribution (35/60/5) automatically.
        pool.query(
          "UPDATE client_profiles SET eating_style = 'carnivore' WHERE user_id = ?",
          [dan.id],
        );
      }
    },
  },
  // Add Wall Wrist Extension Isometric (Vimeo demo by Coach Joonas) to the
  // library. Idempotent on name.
  {
    name: '2026-05-29-add-wall-wrist-extension-isometric',
    up: () => {
      const exists = pool.query("SELECT id FROM exercises WHERE LOWER(name) = LOWER('Wall Wrist Extension Isometric')").rows[0];
      if (exists) return;
      pool.query(
        `INSERT INTO exercises (name, body_part, exercise_type, demo_video_url)
         VALUES (?, ?, ?, ?)`,
        [
          'Wall Wrist Extension Isometric',
          'Wrist Extensors, Forearm',
          'Mobility',
          'https://vimeo.com/1190865926',
        ],
      );
    },
  },
  // Add Wall Glute Stretch as its own exercise (distinct from "Glute Stretch"
  // (394) - the wall provides leverage the floor version doesn't) and remap
  // Carla's Phase 1 Session 1 to use it. Idempotent on name.
  {
    name: '2026-05-29-add-wall-glute-stretch',
    up: () => {
      let row = pool.query("SELECT id FROM exercises WHERE LOWER(name) = LOWER('Wall Glute Stretch')").rows[0];
      if (!row) {
        row = pool.query(
          `INSERT INTO exercises (name, body_part, exercise_type, demo_video_url)
           VALUES (?, ?, ?, ?) RETURNING id`,
          [
            'Wall Glute Stretch',
            'Gluteus Maximus, Hip Flexors',
            'Stretching',
            'https://vimeo.com/1047371883/37e200ea48',
          ],
        ).rows[0];
      }
      // Move Carla's Phase 1 Session 1 (program by title) Glute-Stretch slot
      // to the new Wall Glute Stretch row. Match by workout title so we only
      // touch the one slot that was originally Wall Glute Stretch (Session
      // 1's order 5 - between Toega and Back Squat in the imported order).
      const w = pool.query(
        "SELECT id FROM workouts WHERE title = 'Carla Phase 1 - Session 1'",
      ).rows[0];
      if (w) {
        pool.query(
          // 394 is Glute Stretch; only Carla's slot landed there as a
          // placeholder remap. Other programs use 394 legitimately so we
          // scope the UPDATE to this workout.
          "UPDATE workout_exercises SET exercise_id = ? WHERE workout_id = ? AND exercise_id = 394",
          [row.id, w.id],
        );
      }
    },
  },
  // Carla follow-up: correct her email + replace the two placeholder
  // exercises with the existing AM library equivalents Dan flagged.
  //   Wall Glute Stretch  -> Glute Stretch (id 394)
  //   Inverted Row - Chin Up -> Inverted Barbell Chin Up (id 1263)
  // Remaps any workout_exercises rows referencing the placeholders, then
  // deletes the placeholders. Idempotent: only acts when placeholders exist.
  {
    name: '2026-05-29-carla-corrections',
    up: () => {
      // 1. Email fix
      const u = pool.query(
        "SELECT id FROM users WHERE LOWER(email) = 'otteheinz.9@gmail.com'",
      ).rows[0];
      if (u) {
        pool.query(
          "UPDATE users SET email = 'carlarachelwhyte@hotmail.com' WHERE id = ?",
          [u.id],
        );
      }

      // 2. Remap placeholder exercises -> existing library entries
      const swaps = [
        { fromName: 'Wall Glute Stretch',     toId: 394 },
        { fromName: 'Inverted Row - Chin Up', toId: 1263 },
      ];
      for (const { fromName, toId } of swaps) {
        const ph = pool.query('SELECT id FROM exercises WHERE name = ?', [fromName]).rows[0];
        const target = pool.query('SELECT id FROM exercises WHERE id = ?', [toId]).rows[0];
        if (!ph || !target) continue;
        pool.query(
          'UPDATE workout_exercises SET exercise_id = ? WHERE exercise_id = ?',
          [toId, ph.id],
        );
        pool.query('DELETE FROM exercises WHERE id = ?', [ph.id]);
      }
    },
  },
  // Import Carla Whyte's "Phase 1" custom program from her FitBudd history.
  // Creates her client account (temp password "Welcome2026!" - she changes
  // on first login), ensures the two exercises missing from the AM library
  // exist, builds the program with 3 sessions, and enrols her. Idempotent
  // via existence checks at every step so re-runs are safe.
  {
    name: '2026-05-29-import-carla-whyte-phase-1',
    up: () => {
      // 1. User + client_profile
      const emailLow = CARLA.email.toLowerCase();
      let user = pool.query('SELECT id FROM users WHERE LOWER(email) = ?', [emailLow]).rows[0];
      if (!user) {
        const hash = bcrypt.hashSync('Welcome2026!', 10);
        const inserted = pool.query(
          "INSERT INTO users (email, password_hash, name, role) VALUES (?, ?, ?, 'client') RETURNING id",
          [CARLA.email, hash, CARLA.name],
        ).rows[0];
        user = { id: inserted.id };
        pool.query(
          'INSERT INTO client_profiles (user_id, timezone) VALUES (?, ?)',
          [user.id, CARLA.timezone],
        );
      }

      // 2. Backfill default daily tasks (mirrors what the register endpoint does)
      const hasTasks = pool.query('SELECT 1 FROM tasks WHERE client_id = ? LIMIT 1', [user.id]).rows[0];
      if (!hasTasks) {
        for (const label of DEFAULT_CLIENT_TASKS) {
          pool.query(
            'INSERT INTO tasks (coach_id, client_id, label, recurring) VALUES (NULL, ?, ?, 1)',
            [user.id, label],
          );
        }
      }

      // 3. Ensure the two AM-library gaps exist (NULL demo_video_url until Dan
      //    attaches a Vimeo clip in admin).
      const exIdByName = {};
      for (const ex of NEW_EXERCISES) {
        const found = pool.query('SELECT id FROM exercises WHERE LOWER(name) = LOWER(?)', [ex.name]).rows[0];
        if (found) {
          exIdByName[ex.name] = found.id;
        } else {
          const ins = pool.query(
            "INSERT INTO exercises (name, body_part, exercise_type) VALUES (?, ?, ?) RETURNING id",
            [ex.name, ex.body_part, ex.exercise_type],
          ).rows[0];
          exIdByName[ex.name] = ins.id;
        }
      }

      // 4. Program shell - private custom program for Carla. visible=0 keeps
      //    it out of Explore; only her enrolment surfaces it on Home.
      let program = pool.query(
        "SELECT id FROM programs WHERE title = 'Carla Phase 1' LIMIT 1",
      ).rows[0];
      if (!program) {
        const p = pool.query(
          `INSERT INTO programs (title, description, duration_weeks, workouts_per_week, visible)
           VALUES (?, ?, ?, ?, 0) RETURNING id`,
          ['Carla Phase 1', 'Phase 1 carried over from FitBudd. 3 sessions per week.', 12, 3],
        ).rows[0];
        program = { id: p.id };
      }

      // 5. Workouts + their exercises. Skip session if already imported
      //    (idempotency) - matches by program_id + day_number.
      for (const sess of CARLA_SESSIONS) {
        const existing = pool.query(
          'SELECT id FROM workouts WHERE program_id = ? AND day_number = ? LIMIT 1',
          [program.id, sess.day_number],
        ).rows[0];
        if (existing) continue;
        const w = pool.query(
          `INSERT INTO workouts (program_id, week_number, day_number, title, status, visible)
           VALUES (?, 1, ?, ?, 'published', 1) RETURNING id`,
          [program.id, sess.day_number, sess.title],
        ).rows[0];

        let order = 0;
        for (const ex of sess.exercises) {
          const exerciseId = ex.exercise_id || exIdByName[ex.name];
          if (!exerciseId) continue;
          const we = pool.query(
            `INSERT INTO workout_exercises
               (workout_id, exercise_id, order_index, sets, reps, duration_secs, rest_secs)
             VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
            [
              w.id, exerciseId, order++,
              ex.sets || 1,
              ex.time_based ? null : (ex.reps || '10'),
              ex.time_based ? ex.duration_secs : null,
              30,
            ],
          ).rows[0];
          pool.query(
            `INSERT INTO workout_exercise_meta
               (workout_exercise_id, time_based, duration_secs, tracking_type)
             VALUES (?, ?, ?, ?)`,
            [we.id, ex.time_based ? 1 : 0, ex.time_based ? ex.duration_secs : null, ex.time_based ? 'duration' : 'reps'],
          );
        }
      }

      // 6. Enrol her in the program
      const enrolled = pool.query(
        'SELECT id FROM client_programs WHERE user_id = ? AND program_id = ?',
        [user.id, program.id],
      ).rows[0];
      if (!enrolled) {
        const totalW = pool.query('SELECT COUNT(*) AS c FROM workouts WHERE program_id = ?', [program.id]).rows[0].c;
        pool.query(
          `INSERT INTO client_programs (user_id, program_id, current_week, current_day, total_workouts)
           VALUES (?, ?, 1, 1, ?)`,
          [user.id, program.id, totalW],
        );
      }
    },
  },
  // Seed the first "warm up" tags on the two existing warmup exercises
  // (Warm Up + Dynamic Warm Up). Coach will tag more as he records them;
  // the picker's Warmup-block recommendations read this tag first.
  // Idempotent: only writes when tags is currently NULL/empty.
  {
    name: '2026-05-28-tag-warmup-exercises',
    up: () => {
      const ids = pool.query(
        "SELECT id FROM exercises WHERE name IN ('Warm Up', 'Dynamic Warm Up')",
      ).rows.map(r => r.id);
      for (const id of ids) {
        pool.query(
          "UPDATE exercises SET tags = 'warm up' WHERE id = ? AND (tags IS NULL OR tags = '')",
          [id],
        );
      }
    },
  },
  // Populate Joonas's coach profile (Strength / Mobility / Joint Health) on
  // the live deployment. Idempotent: only fills empty/null fields so a
  // future manual edit by Dan or Joonas isn't clobbered.
  {
    name: '2026-05-28-populate-joonas-coach-profile',
    up: () => {
      const user = pool.query(
        "SELECT id FROM users WHERE LOWER(email) = LOWER(?)",
        ['joonastics@gmail.com'],
      ).rows[0];
      if (!user) return; // not on this DB (e.g. dev seed)
      const exists = pool.query('SELECT id FROM coach_profiles WHERE user_id = ?', [user.id]).rows[0];
      if (!exists) {
        pool.query('INSERT INTO coach_profiles (user_id) VALUES (?)', [user.id]);
      }
      // COALESCE so any field already set by a coach edit stays. NULL/empty
      // fields get the values below.
      pool.query(
        `UPDATE coach_profiles SET
           headline = COALESCE(NULLIF(headline,''), ?),
           tagline = COALESCE(NULLIF(tagline,''), ?),
           specialties = COALESCE(NULLIF(specialties,''), ?),
           years_experience = COALESCE(years_experience, ?),
           origin_story = COALESCE(NULLIF(origin_story,''), ?),
           pull_quote = COALESCE(NULLIF(pull_quote,''), ?),
           help_bullets = COALESCE(NULLIF(help_bullets,''), ?),
           accent_color = COALESCE(NULLIF(accent_color,''), ?),
           is_public = COALESCE(is_public, 1)
         WHERE user_id = ?`,
        [
          'Strength, Mobility & Joint Health Coach',
          'Joonas loves helping people achieve more mobility and build resilient joints so they can stay active and do the things they love with less pain and more freedom.',
          'Mobility, Strength, Joint Health, Adult Gymnastics',
          4,
          'Joonas began coaching mobility and adult gymnastics strength training in Sydney, Australia 4 years ago. His fitness journey began with a passion for getting stronger and building more muscle, but after countless injuries stopping him from continuing to lift and pursue martial arts, he began delving into methods of training that would leave him feeling good rather than just looking good. Once he started to see results with more functional movement and mobility training, Joonas felt driven to help others overcome the same struggles of beating stiffness and joint pain.',
          "I knew there was something missing from my workouts but for a long time I wasn't sure what. I was getting stronger and building more muscle with calisthenics and weights, but my body still felt stiff and unagile. I also didn't have a way to manage constant joint pain and niggles which would stop me from not only working out, but pursuing new passions like martial arts, running and swimming. Luckily I found the world of mobility training which allows us to expand ranges of motion (so we can move more) while strengthening our joints specifically at the same time, making us less susceptible to injuries.",
          JSON.stringify([
            'Increase your ranges of motion, helping you to move in more ways',
            'Reduce tightness and stiffness',
            'Rehabilitate injuries and come back stronger',
            'Reduce the risk and severity of future injuries',
            'Prepare your joints for an active lifestyle',
          ]),
          '#85FFBA',
          user.id,
        ],
      );
    },
  },
  // The 24h post-signup "Ready to unlock more?" nudge fired for testers
  // before we gated it on beta_mode. Remove the stale notifications so
  // they don't keep popping up for beta users.
  {
    name: '2026-05-28-clear-stale-plans-nudges-beta',
    up: () => {
      pool.query(
        "DELETE FROM in_app_notifications WHERE title = 'Ready to unlock more?' AND cta_url = '/plans'",
      );
    },
  },
  // Backfill the default Home "Today's Tasks" for clients who registered
  // via /api/auth/register before the default-tasks seed shipped. Only
  // touches clients with zero existing tasks - anyone the coach already
  // assigned tasks to (or who added their own) is left alone.
  {
    name: '2026-05-28-backfill-default-client-tasks',
    up: () => {
      const clients = pool.query(
        "SELECT id FROM users WHERE role = 'client'",
      ).rows;
      for (const { id } of clients) {
        const c = pool.query('SELECT COUNT(*) AS c FROM tasks WHERE client_id = ?', [id]).rows[0].c;
        if (c > 0) continue;
        for (const label of DEFAULT_CLIENT_TASKS) {
          pool.query(
            'INSERT INTO tasks (coach_id, client_id, label, recurring) VALUES (NULL, ?, ?, 1)',
            [id, label],
          );
        }
      }
    },
  },
  // Re-date the existing demo events into the future and make them free so beta
  // testers can actually register (the free web beta charges nothing). Keyed by
  // title so it updates whatever the seed/live DB holds; preserves any existing
  // registrations. Re-run a fresh dated migration if these dates pass mid-beta.
  {
    name: '2026-05-27-refresh-demo-events-for-beta',
    up: () => {
      const reschedule = [
        ['Pickleball Mobility Masterclass', '2026-06-04T18:00'],
        ['5-Minute Morning Mobility Routine', '2026-06-11T07:00'],
        ['Ageless Movement Workshop', '2026-06-19T10:00'],
      ];
      for (const [title, when] of reschedule) {
        pool.query(
          "UPDATE coach_events SET scheduled_at = ?, status = 'published', price_cents = 0 WHERE title = ?",
          [when, title],
        );
      }
    },
  },
  // Enrol Dan's own client account (dan@systemations.ai) in his personal
  // "Dan - Phase 2" program so it appears on his Home/Schedule like any
  // coach-assigned program. Mirrors POST /api/coach/schedules exactly
  // (week 1 / day 1, total_workouts snapshot). Matches the program by
  // title so it works regardless of id drift between dev and live, and
  // accepts both spellings of the email in case the live account was
  // registered without the first "e". Silent no-op if either row is
  // missing so the migration chain never blocks.
  {
    name: '2026-07-12-enrol-dan-systemations-in-dan-phase-2',
    up: () => {
      const user = pool.query(
        "SELECT id FROM users WHERE LOWER(email) IN ('dan@systemations.ai', 'dan@systmations.ai') AND role = 'client' LIMIT 1",
      ).rows[0];
      const program = pool.query(
        "SELECT id FROM programs WHERE LOWER(title) = 'dan - phase 2' LIMIT 1",
      ).rows[0];
      if (!user || !program) {
        console.log('[migrations] enrol-dan-phase-2: user or program not found, skipped');
        return;
      }
      const existing = pool.query(
        'SELECT id FROM client_programs WHERE user_id = ? AND program_id = ?',
        [user.id, program.id],
      ).rows[0];
      if (existing) return;
      const total = pool.query(
        'SELECT COUNT(*) AS c FROM workouts WHERE program_id = ?',
        [program.id],
      ).rows[0].c;
      pool.query(
        `INSERT INTO client_programs (user_id, program_id, current_week, current_day, total_workouts)
         VALUES (?, ?, 1, 1, ?)`,
        [user.id, program.id, total],
      );
    },
  },
  // Rebuild "Dan - Phase 2" with Dan's real 5 FitBudd sessions (data in
  // seed-dan-phase-2.js, session contents + name mappings signed off by Dan
  // 2026-07-12). Keyed by program title, never a seed bump. Replaces the old
  // single-workout placeholder "#2 Chest/Biceps/Hips" only when that workout
  // has no logged history; sessions insert idempotently by title.
  {
    name: '2026-07-12-rebuild-dan-phase-2-five-sessions',
    up: () => {
      const program = pool.query(
        'SELECT id FROM programs WHERE LOWER(title) = LOWER(?) LIMIT 1',
        [DAN_PHASE_2.programTitle],
      ).rows[0];
      if (!program) {
        console.log('[migrations] rebuild-dan-phase-2: program not found, skipped');
        return;
      }

      // 0. Personal custom program - visible=0 keeps it out of coach-facing
      //    program pickers and Explore, same convention as Carla Phase 1.
      //    Dan's enrolment still surfaces it on his Home.
      pool.query('UPDATE programs SET visible = 0 WHERE id = ?', [program.id]);

      // 1. Drop the placeholder workout - targeted by exact title within this
      //    program, and only if no client ever logged against it.
      const placeholder = pool.query(
        "SELECT id FROM workouts WHERE program_id = ? AND title = '#2 Chest/Biceps/Hips' LIMIT 1",
        [program.id],
      ).rows[0];
      if (placeholder) {
        const logged = pool.query(
          'SELECT 1 FROM workout_logs WHERE workout_id = ? LIMIT 1',
          [placeholder.id],
        ).rows[0];
        if (!logged) {
          pool.query('DELETE FROM workouts WHERE id = ?', [placeholder.id]); // cascades to workout_exercises + meta
        }
      }

      // 2. Insert the 5 sessions. Idempotent by program_id + title (the old
      //    placeholder occupied day_number 5, so day-based checks would clash).
      for (const sess of DAN_PHASE_2_SESSIONS) {
        const existing = pool.query(
          'SELECT id FROM workouts WHERE program_id = ? AND title = ? LIMIT 1',
          [program.id, sess.title],
        ).rows[0];
        if (existing) continue;
        const w = pool.query(
          `INSERT INTO workouts (program_id, week_number, day_number, title, status, visible)
           VALUES (?, 1, ?, ?, 'published', 1) RETURNING id`,
          [program.id, sess.day_number, sess.title],
        ).rows[0];

        let order = 0;
        for (const ex of sess.exercises) {
          const found = pool.query('SELECT id FROM exercises WHERE id = ?', [ex.exercise_id]).rows[0];
          if (!found) {
            console.log(`[migrations] rebuild-dan-phase-2: exercise ${ex.exercise_id} missing, slot skipped`);
            continue;
          }
          const we = pool.query(
            `INSERT INTO workout_exercises
               (workout_id, exercise_id, order_index, sets, reps, duration_secs, rest_secs, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
            [
              w.id, ex.exercise_id, order++,
              ex.sets || 1,
              ex.time_based ? null : (ex.reps || '10'),
              ex.time_based ? ex.duration_secs : null,
              30,
              ex.notes || null,
            ],
          ).rows[0];
          pool.query(
            `INSERT INTO workout_exercise_meta
               (workout_exercise_id, time_based, duration_secs, tracking_type)
             VALUES (?, ?, ?, ?)`,
            [we.id, ex.time_based ? 1 : 0, ex.time_based ? ex.duration_secs : null, ex.time_based ? 'duration' : 'reps'],
          );
        }
      }

      // 3. Refresh total_workouts on any enrolment in this program (Dan's
      //    live client account is already enrolled).
      const total = pool.query(
        'SELECT COUNT(*) AS c FROM workouts WHERE program_id = ?',
        [program.id],
      ).rows[0].c;
      pool.query(
        'UPDATE client_programs SET total_workouts = ? WHERE program_id = ?',
        [total, program.id],
      );
    },
  },
  // Training blocks loaded by the old one-off loader scripts (before the block
  // importer) stored two things in a way the workout builder cannot round
  // trip:
  //   - a timed exercise had duration_secs but no text in `reps`. The builder
  //     shows and saves the time from `reps`, so a save turned a 30 second
  //     hold into "10" reps.
  //   - per side was stored as 1/0 with "/side" tacked onto `reps`, which
  //     showed as "10/side reps / 1".
  // This rewrites those rows the way the block importer writes them. Scope:
  // only workouts of programs that back a training block. No rows are added
  // or removed, and no other column is touched. A no-op on any database
  // without such rows.
  {
    name: '2026-12-31-fix-legacy-block-exercise-rows',
    up: () => {
      const hasBlocks = pool.query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'training_blocks'",
      ).rows.length > 0;
      if (!hasBlocks) return;
      const scope = `workout_id IN (SELECT w.id FROM workouts w
                       WHERE w.program_id IN (SELECT program_id FROM training_blocks WHERE program_id IS NOT NULL))`;
      const legacySide = `id IN (SELECT workout_exercise_id FROM workout_exercise_meta WHERE per_side = '1')`;
      const count = (where) => pool.query(`SELECT COUNT(*) AS n FROM workout_exercises WHERE ${scope} AND ${where}`).rows[0].n;
      const timed = count("duration_secs > 0 AND (reps IS NULL OR TRIM(reps) = '')");
      const slashed = count(`reps LIKE '%/side' AND ${legacySide}`);
      const flags = pool.query(
        `SELECT COUNT(*) AS n FROM workout_exercise_meta
          WHERE per_side IN ('0', '1') AND workout_exercise_id IN (SELECT id FROM workout_exercises WHERE ${scope})`,
      ).rows[0].n;
      if (!timed && !slashed && !flags) return;
      const backup = backupDatabase();
      pool.transaction(() => {
        pool.query(
          `UPDATE workout_exercises
              SET reps = printf('%d:%02d', duration_secs / 60, duration_secs % 60)
            WHERE ${scope} AND duration_secs > 0 AND (reps IS NULL OR TRIM(reps) = '')`,
        );
        pool.query(
          `UPDATE workout_exercises
              SET reps = TRIM(SUBSTR(reps, 1, LENGTH(reps) - 5))
            WHERE ${scope} AND reps LIKE '%/side' AND ${legacySide}`,
        );
        pool.query(
          `UPDATE workout_exercise_meta
              SET per_side = CASE per_side WHEN '1' THEN 'side' ELSE 'none' END
            WHERE per_side IN ('0', '1') AND workout_exercise_id IN (SELECT id FROM workout_exercises WHERE ${scope})`,
        );
      });
      console.log(`[migrations] legacy block rows fixed: ${timed} timed rows given time text, ${slashed} "/side" removed from reps, ${flags} per side flags rewritten, backup ${backup}`);
    },
  },
  {
    name: '2026-12-31-cossack-and-bulgarian-variations',
    up: () => pool.transaction(() => {
      const displayName = pool.query("SELECT 1 FROM pragma_table_info('exercises') WHERE name = 'display_name'").rows[0];
      if (!displayName) pool.query('ALTER TABLE exercises ADD COLUMN display_name TEXT');

      const variants = [
        [65, 'Cossack Squat (Bodyweight)', 'Bodyweight', null],
        [51, 'Bulgarian Split Squat (Bodyweight)', 'Bench', 'https://vimeo.com/771314689#t=7s&end=32s'],
        [51, 'Bulgarian Split Squat (Weighted)', 'Bench, Dumbbells', 'https://vimeo.com/771314689#t=33s&end=57s'],
      ];
      for (const [baseId, name, equipment, demo] of variants) {
        pool.query(`
          INSERT INTO exercises (
            name, display_name, description, body_part, equipment, exercise_type, target_area,
            tracking_fields, per_side, tags, status, demo_video_url
          )
          SELECT ?, ?, description, body_part, ?, exercise_type, target_area, tracking_fields,
                 per_side, tags, status, ?
          FROM exercises
          WHERE id = ? AND NOT EXISTS (SELECT 1 FROM exercises WHERE name = ?)
        `, [name, name, equipment, demo, baseId, name]);
      }

      pool.query(`
        UPDATE exercises
        SET demo_video_url = 'https://vimeo.com/768740397#t=38s&end=61s',
            equipment = COALESCE(NULLIF(equipment, ''), 'Step, Dumbbells')
        WHERE id = 2087 AND name = 'Dual DB/KB Front Foot Elevated Split Squats'
          AND COALESCE(demo_video_url, '') = ''
      `);

      // The imported double-elevated progression shared a rear-foot-only demo.
      pool.query(`
        UPDATE exercises SET demo_video_url = NULL, thumbnail_url = NULL
        WHERE id = 1628 AND name = 'Bulgarian Split Squat (elevate front foot also)'
          AND demo_video_url = 'https://vimeo.com/771314689'
      `);
    }),
  },
  {
    name: '2027-01-01-restore-gst-rounds-from-buddy-sheet',
    up: () => {
      // Buddy Programs.xlsx, “Bodyweight - GST  Calisthenics”, columns C:G.
      // The sets cells span each full round. C21:C22 makes dips and push-ups
      // one D1 pairing inside the larger D round. Only Week 1 B specifies rest.
      const workouts = [
        {
          id: 52,
          title: 'Bodyweight - GST  Calisthenics - Session 2',
          placeholders: [[285, 70, 0], [286, 364, 1], [287, 281, 2], [288, 146, 3]],
          blocks: [
            { label: 'A', sets: 3, rest: 30, rows: [
              { slot: 2123, original: 77, exercise: 2246, reps: '10' }, // Row 10
              { slot: 2124, original: 251, reps: '60s', seconds: 60, note: 'Elevate your feet to make it harder.' },
              { slot: 2125, original: 409, reps: '60s', seconds: 60 },
            ] },
            { label: 'B', sets: 4, rest: 60, rows: [
              { slot: 2126, original: 540, reps: '10', note: 'Handstand push-ups from the knees or with your feet on a box.' },
            ] },
            { label: 'C', sets: 4, rest: 30, rows: [
              { exercise: 160, reps: '20s', seconds: 20, note: 'Use an L-sit or straddle L-sit. Hands can be elevated or on the floor.' },
            ] },
            { label: 'D', sets: 3, rest: 30, rows: [
              { slot: 2127, original: 70, reps: '10', note: 'Aim for 10 reps. Dips can be weighted. Follow with feet-elevated push-ups.' }, // D1
              { slot: 2128, original: 364, reps: 'To failure', note: 'Elevate your feet on a step.' }, // D1 continued
              { slot: 2129, original: 1095, reps: '10', note: 'Focus on spinal segmentation.' }, // D2
              { slot: 2130, original: 146, exercise: 147, reps: '20', note: 'Do 20 rotations using small plates or another light weight.' }, // D3
            ] },
          ],
        },
        {
          id: 276,
          title: 'Bodyweight - GST  Calisthenics W2 - Session 2',
          placeholders: [],
          blocks: [
            { label: 'A', sets: 2, rest: 30, rows: [
              { slot: 2131, original: 1096, reps: '20', perSide: true }, // Row 40
              { slot: 2132, original: 148, reps: '10', note: '10 reps plus a 10-count hold. Lie on your stomach with your arms overhead.' },
              { slot: 2133, original: 53, exercise: 2256, reps: '10', note: 'Raise a plate out in front with straight arms.' },
            ] },
            { label: 'B', sets: 4, rest: 30, rows: [
              { slot: 2134, original: 1097, reps: '60s', seconds: 60, note: 'Use parallettes and sliders. Hold a plank and crunch the knees in.' },
            ] },
            { label: 'C', sets: 4, rest: 30, rows: [
              { slot: 2135, original: 1098, reps: '20s', seconds: 20 },
              { slot: 2136, original: 1099, reps: '60s', seconds: 60, note: 'Pause on each rep. Use parallettes and sliders.' },
            ] },
            { label: 'D', sets: 3, rest: 30, rows: [
              { slot: 2137, original: 76, reps: '10', note: 'Zottman curls or banded elbow hinges.' },
              { slot: 2138, original: 1100, reps: '10' },
              { slot: 2139, original: 384, reps: '10', perSide: true },
            ] },
          ],
        },
      ];

      const verified = [];
      for (const workout of workouts) {
        const template = pool.query(
          "SELECT id FROM workouts WHERE id = ? AND title = ? AND program_id = 29 AND owner_user_id IS NULL",
          [workout.id, workout.title],
        ).rows[0];
        const current = pool.query('SELECT id, exercise_id, group_label FROM workout_exercises WHERE workout_id = ?', [workout.id]).rows;
        const imported = workout.blocks.flatMap(block => block.rows).filter(row => row.slot != null);
        const matchesImport = current.length === imported.length + workout.placeholders.length
          && imported.every(row => current.some(existing => existing.id === row.slot
            && existing.exercise_id === row.original && existing.group_label == null));
        const placeholders = workout.placeholders.every(([slot, exercise, position]) => pool.query(`
          SELECT 1 FROM workout_exercises
          WHERE id = ? AND workout_id = ? AND exercise_id = ? AND order_index = ?
            AND sets = 3 AND reps = '10' AND rest_secs = 30 AND group_type IS NULL AND group_label IS NULL
            AND notes IS NULL AND duration_secs IS NULL AND prescribed_weight IS NULL AND interval_structure IS NULL
            AND NOT EXISTS (SELECT 1 FROM workout_exercise_meta WHERE workout_exercise_id = workout_exercises.id)
            AND NOT EXISTS (SELECT 1 FROM workout_exercise_alternates WHERE workout_exercise_id = workout_exercises.id)
        `, [slot, workout.id, exercise, position]).rows.length === 1);

        if (template && matchesImport && placeholders) verified.push(workout);
        else console.log(`[migrations] GST workout ${workout.id}: source rows did not match, skipped`);
      }
      if (!verified.length) return;
      backupDatabase();

      pool.transaction(() => {
        for (const workout of verified) {
          // These exact seed rows predate the worksheet import. They have no
          // slot metadata or alternatives, and workout logs use exercise IDs.
          for (const [slot] of workout.placeholders) {
            pool.query('DELETE FROM workout_exercises WHERE workout_id = ? AND id = ?', [workout.id, slot]);
          }

          let order = 0;
          for (const block of workout.blocks) {
            const type = block.rows.length > 1 ? 'superset' : 'regular';
            for (const row of block.rows) {
              const values = [
                row.exercise ?? row.original, order++, block.sets, row.reps, row.seconds ?? null,
                block.rest, type, block.label, row.note ?? null,
              ];
              let slot = row.slot;
              if (slot != null) {
                pool.query(`
                  UPDATE workout_exercises
                  SET exercise_id = ?, order_index = ?, sets = ?, reps = ?, duration_secs = ?,
                      rest_secs = ?, group_type = ?, group_label = ?, notes = COALESCE(notes, ?)
                  WHERE workout_id = ? AND id = ?
                `, [...values, workout.id, slot]);
              } else {
                slot = pool.query(`
                  INSERT INTO workout_exercises
                    (exercise_id, order_index, sets, reps, duration_secs, rest_secs, group_type, group_label, notes, workout_id)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id
                `, [...values, workout.id]).rows[0].id;
              }
              if (row.perSide) {
                pool.query(`
                  INSERT INTO workout_exercise_meta (workout_exercise_id, per_side)
                  VALUES (?, 'side') ON CONFLICT(workout_exercise_id) DO UPDATE SET per_side = excluded.per_side
                `, [slot]);
              }
            }
          }
        }
      });
    },
  },
  {
    name: '2027-01-01-add-handstand-and-kettlebell-workout-photos',
    up: () => {
      pool.query(`
        UPDATE workouts SET image_url = '/uploads/workout-covers/upper-a-freestanding-handstand.webp'
        WHERE program_id = 50 AND title = 'Mon: Upper A, overhead and handstand'
          AND day_number = 1 AND TRIM(COALESCE(image_url, '')) = ''
      `);
      pool.query(`
        UPDATE workouts SET image_url = '/uploads/workout-covers/lower-hinge-kettlebell.webp'
        WHERE title = 'Lower & Hinge | Kettlebell' AND TRIM(COALESCE(image_url, '')) = ''
          AND EXISTS (SELECT 1 FROM workout_exercises we WHERE we.workout_id = workouts.id AND we.exercise_id = 301)
      `);
    },
  },
  {
    name: '2027-01-01-web-push-reminders',
    up: () => pool.transaction(() => {
      pool.query(`
        CREATE TABLE IF NOT EXISTS web_push_identity (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          public_key TEXT NOT NULL,
          private_key TEXT NOT NULL
        )
      `);
      pool.query(`
        CREATE TABLE IF NOT EXISTS web_push_subscriptions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          endpoint TEXT NOT NULL UNIQUE,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL
        )
      `);
      pool.query('CREATE INDEX IF NOT EXISTS web_push_subscriptions_user ON web_push_subscriptions (user_id, session_id)');
      pool.query(`
        CREATE TABLE IF NOT EXISTS web_push_deliveries (
          id INTEGER PRIMARY KEY,
          subscription_id INTEGER NOT NULL REFERENCES web_push_subscriptions(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          occurrence TEXT NOT NULL,
          is_test INTEGER NOT NULL DEFAULT 0,
          available_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          UNIQUE (subscription_id, kind, occurrence, is_test)
        )
      `);
    }),
  },
  {
    name: '2027-01-01-center-strength-and-skill-covers',
    up: () => pool.transaction(() => {
      const cover = name => `/uploads/workout-covers/${name}.webp`;
      const programs = [
        [6, 'AMS | Foundations | Upper', cover('program-upper-parallette-push-up'), 'upper-foundations-parallette-push-up'],
        [46, 'Pickleball Performance | Gym (2x/Week)', cover('pickleball-gym-2x-copenhagen'), 'gym-pallof-press'],
        [47, 'AMS | Kettlebell Foundations', '/programs/windmill-kb.jpg', 'program-kettlebell-goblet-squat'],
      ];
      for (const [id, title, previous, filename] of programs) {
        pool.query(`
          UPDATE programs SET image_url = ?
          WHERE id = ? AND TRIM(title) = ? AND status = 'published' AND image_url = ?
        `, [cover(filename), id, title, previous]);
      }

      const reframedWorkouts = [
        [61, 'Bodyweight - Beginner - Session 6', 70, 'bodyweight-main-06', 'bodyweight-session-6-dip'],
        [63, 'Bodyweight - Beginner - Session 8', 410, 'bodyweight-main-08', 'bodyweight-session-8-v-snap'],
      ];
      for (const [id, title, exercise, previous, filename] of reframedWorkouts) {
        pool.query(`
          UPDATE workouts SET image_url = ?
          WHERE id = ? AND title = ? AND status = 'published' AND image_url = ?
            AND EXISTS (SELECT 1 FROM workout_exercises we WHERE we.workout_id = workouts.id AND we.exercise_id = ?)
        `, [cover(filename), id, title, cover(previous), exercise]);
      }
      pool.query(`
        UPDATE workouts SET image_url = ?
        WHERE program_id = 50 AND title = 'Mon: Upper A, overhead and handstand' AND image_url = ?
      `, [cover('upper-a-handstand-coast'), cover('upper-a-freestanding-handstand')]);

      // Repeated sessions share their prescribed main lift. Keep coach-uploaded covers.
      const strengthSessions = [
        [47, 'Press & Core | Kettlebell', 48, 'kettlebell-bottoms-up-press'],
        [47, 'Power & Full-Body | Kettlebell', 2093, 'kettlebell-two-hand-swing'],
        [45, 'Hips & Shoulders | Extension & Flexion', 295, 'gym-standing-dumbbell-press'],
        [45, 'Hips & Shoulders | Adduction & Abduction', 63, 'pickleball-gym-2x-copenhagen'],
        [46, 'Full Body A | Extension, Flexion & Overhead', 295, 'gym-standing-dumbbell-press'],
        [46, 'Full Body B | Lateral, Rotation & Stability', 1309, 'gym-pallof-press'],
      ];
      for (const [program, title, exercise, filename] of strengthSessions) {
        pool.query(`
          UPDATE workouts SET image_url = ?
          WHERE program_id = ? AND title = ? AND status = 'published'
            AND TRIM(COALESCE(image_url, '')) = ''
            AND EXISTS (SELECT 1 FROM workout_exercises we WHERE we.workout_id = workouts.id AND we.exercise_id = ?)
        `, [cover(filename), program, title, exercise]);
      }
    }),
  },
  {
    name: '2027-01-01-add-web-push-app-origin',
    up: () => {
      const columns = pool.query("SELECT name FROM pragma_table_info('web_push_subscriptions')").rows;
      if (!columns.some(column => column.name === 'app_origin')) {
        pool.query('ALTER TABLE web_push_subscriptions ADD COLUMN app_origin TEXT');
      }
    },
  },
  {
    name: '2027-01-01-optional-workout-times',
    up: () => pool.transaction(() => {
      pool.query(`
        CREATE TABLE IF NOT EXISTS user_workout_times (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          scheduled_date TEXT NOT NULL,
          workout_id INTEGER NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
          scheduled_time TEXT NOT NULL,
          PRIMARY KEY (user_id, scheduled_date, workout_id)
        )
      `);
      const columns = pool.query("SELECT name FROM pragma_table_info('web_push_deliveries')").rows;
      if (!columns.some(column => column.name === 'workout_context')) {
        pool.query('ALTER TABLE web_push_deliveries ADD COLUMN workout_context TEXT');
      }
    }),
  },
  {
    name: '2027-01-01-push-reminder-links',
    up: () => pool.transaction(() => {
      pool.query(`
        CREATE TABLE IF NOT EXISTS web_push_reminder_links (
          id TEXT PRIMARY KEY,
          subscription_id INTEGER NOT NULL REFERENCES web_push_subscriptions(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          occurrence TEXT NOT NULL,
          is_test INTEGER NOT NULL DEFAULT 0,
          body TEXT NOT NULL,
          destination TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          delivered_at INTEGER,
          opened_via TEXT,
          UNIQUE (subscription_id, kind, occurrence, is_test)
        )
      `);
      pool.query('CREATE INDEX IF NOT EXISTS idx_push_reminder_expiry ON web_push_reminder_links(expires_at)');
    }),
  },
  {
    name: '2027-01-01-workout-rest-prescription',
    up: () => {
      const column = pool.query("SELECT 1 FROM pragma_table_info('workout_exercises') WHERE name = 'rest_is_explicit'").rows[0];
      if (!column) pool.query('ALTER TABLE workout_exercises ADD COLUMN rest_is_explicit INTEGER');
    },
  },
  {
    name: '2027-01-01-restore-gst-warm-ups-from-buddy-sheet',
    up: () => pool.query(`
      INSERT INTO workout_exercises
        (workout_id, exercise_id, order_index, sets, reps, duration_secs, rest_secs, group_type, group_label, notes)
      SELECT w.id, warmup.id, MIN(slot.order_index) - 1, 1, '10:00', 600, 0, 'warmup', 'Warm Up', ?
      FROM workouts w
      JOIN exercises warmup ON warmup.id = 8 AND warmup.name = 'Warm Up'
      JOIN workout_exercises slot ON slot.workout_id = w.id
      WHERE w.program_id = 29 AND w.owner_user_id IS NULL
        AND ((w.id = 52 AND w.title = 'Bodyweight - GST  Calisthenics - Session 2')
          OR (w.id = 276 AND w.title = 'Bodyweight - GST  Calisthenics W2 - Session 2'))
        AND NOT EXISTS (
          SELECT 1 FROM workout_exercises existing WHERE existing.workout_id = w.id
            AND (existing.group_type = 'warmup' OR existing.exercise_id = warmup.id)
        )
      GROUP BY w.id, warmup.id
    `, ['Choose 10 minutes of dynamic prep for the workout ahead. Ideas include arm circles, German arm swings, trunk circles, hanging scapular shrugs, plank scapular shrugs and circles, and wrist prep.']),
  },
];

export function runMigrations() {
  pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT DEFAULT (datetime('now'))
    )
  `);
  const applied = new Set(pool.query('SELECT name FROM schema_migrations').rows.map(r => r.name));
  let count = 0;
  for (const m of MIGRATIONS) {
    if (applied.has(m.name)) continue;
    try {
      m.up();
      pool.query('INSERT INTO schema_migrations (name) VALUES (?)', [m.name]);
      count++;
      console.log(`[migrations] applied ${m.name}`);
    } catch (e) {
      // Stop on first failure so migrations stay ordered and recoverable.
      console.error(`[migrations] FAILED ${m.name}:`, e.message);
      break;
    }
  }
  if (count) console.log(`[migrations] ${count} migration(s) applied`);
}
