# Block import

Loads a whole training block for one client from one file. It replaces the
one-off loader scripts.

Where: coach area, Clients, open a client, Workout tab, "Import a training block".

## How it behaves

- Choosing a file only checks it. Nothing is written until you press
  "Import block" and confirm.
- The check does the full import and then undoes it, so the numbers it shows
  are exactly what a real import writes.
- A real import takes a database backup first (`server/data/backups/`, newest
  7 kept), then writes everything in one transaction. If anything fails,
  nothing is written.
- Every problem in the file is listed in plain words. File shape problems are
  listed first. Exercise library problems are listed once the shape is right.
- Imported workouts are normal workouts. Edit them afterwards in the workout
  builder (Fitness, Workouts).
- Loading the same block again needs the "Replace the earlier load" tick. A
  block cannot be replaced once the client has logged a session in it, because
  the log would lose its workout. Edit it in the workout builder instead.

## What it writes

A private program (hidden from Explore) with its phases and workouts, the
client's enrolment, the training block with its phases, calorie targets,
weekly schedule, scans, blood tests, nutrition framework, supplements and
tests. It adds new library exercises when the file lists them, and changes the
client's calorie and macro targets when the file has `profile_targets`.

## The file

JSON, up to 4.5 MB. Only `format`, `block`, `phases` and `workouts` are needed.

```json
{
  "format": "ageless-block/1",
  "block": {
    "title": "Spring strength block",
    "name": "Spring strength",
    "description": "Optional. Shown with the program.",
    "start_date": "2027-03-01",
    "end_date": "2027-03-28",
    "duration_weeks": 4
  },
  "phases": [
    { "name": "Build", "weeks": [1, 2, 3], "theme": "Add load each week", "training_day_kcal": 2400, "rest_day_kcal": 2200 },
    { "name": "Deload", "weeks": [4], "volume_rating": "deload" }
  ],
  "new_exercises": [
    { "name": "Banded Terminal Knee Extension", "body_part": "Quadriceps", "equipment": "Band" }
  ],
  "workouts": [
    {
      "week": 1, "day": 1, "title": "Mon: Lower", "duration_mins": 60, "workout_type": "strength",
      "description": "Optional note shown on the workout.",
      "exercises": [
        { "exercise": "Banded Terminal Knee Extension", "sets": 2, "reps": "15", "group_type": "warmup", "group_label": "Prep 1", "rest_secs": 30 },
        { "exercise_id": 51, "exercise": "Bulgarian Split Squats", "sets": 3, "reps": "8", "per_side": "side",
          "prescribed_weight": "20", "tempo": "3-1-1", "rest_secs": 90, "group_type": "superset", "group_label": "A1", "notes": "Slow lower" },
        { "exercise": "Side Plank", "sets": 3, "duration_secs": 30, "per_side": "side", "group_type": "superset", "group_label": "A2" }
      ]
    }
  ],
  "weekly_schedule": [ { "day_of_week": "saturday", "time_slot": "09:00", "session_type": "sport", "session_ref": "Pickleball", "duration_min": 90 } ],
  "scans": [ { "week_number": 1, "scan_type": "InBody", "rule": "Same machine, same time of day" } ],
  "bloods": [ { "week_number": 1, "panel": "Lipids, vitamin D", "cadence": "once" } ],
  "nutrition": {
    "style": "High protein",
    "constraints": ["Gluten free"],
    "daily_macros": { "kcal": 2400, "protein_g": 180, "carbs_g": 220, "fat_g": 80 },
    "protein_per_kg": "about 2.0 g per kg",
    "alcohol_policy": "None in weeks 1 to 2"
  },
  "supplements": [ { "name": "Creatine", "dose": "5 g daily", "timing": "Breakfast", "rationale": "Strength", "section": "After Breakfast", "section_order": 20 } ],
  "tests": [ { "name": "Broad jump", "cadence": "weeks 1, 4", "test_type": "performance", "protocol": "Best of 3" } ],
  "profile_targets": { "kcal": 2400, "protein_g": 180, "carbs_g": 220, "fat_g": 80 }
}
```

### Rules

- **Weeks and phases.** Every week from 1 to `duration_weeks` must be in
  exactly one phase.
- **Days.** `day` is 1 to 7, counted from `start_date`. Start on a Monday so
  day 1 is Monday.
- **Exercises.** Give `exercise` (the exact library name) or `exercise_id`.
  Give both and the importer checks they agree, which guards against a library
  whose ids differ. A name that matches two library exercises must use
  `exercise_id`. A name that is not in the library must be listed under
  `new_exercises`.
- **Reps or time.** Give `reps` (text, so "8", "6 to 8" or "10 each way" all
  work) or `duration_secs`.
- **Per side.** `per_side` is a short word shown after the reps, for example
  "side", "leg" or "arm". Leave it out for none. Do not also write "/side"
  in `reps`.
- **Target weight.** `prescribed_weight` is text: "60", "57.5kg" or
  "bodyweight".
- **Groups.** `group_type` is one of standard, warmup, superset, triset,
  circuit, contrast, amrap, tabata, emom. `group_label` is the letter or name
  shown on the block ("A1", "Primer 2").
- **Defaults.** `sets` 1, `rest_secs` 60, `group_type` standard,
  `workout_type` strength.

## For developers

- Route: `POST /api/coach/clients/:id/blocks/import` with
  `{ block, dry_run, replace }`. Coach only, and only for a client that coach
  owns. It is check-only unless `dry_run` is exactly `false`.
- Answer: `{ ok, dry_run, written, errors, warnings, needs_replace, backup, summary }`.
  HTTP 200 when ok, 422 when the file has problems.
- Code: `server/src/lib/block-import.js`, screen
  `client/src/pages/admin/BlockImportPanel.jsx`.
- The file is plain data on purpose. Anything can produce it: a person, a
  script, or an AI assistant.
