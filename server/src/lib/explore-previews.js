// Start times are selected from the actual workout videos. Checking the URL
// prevents an old clip cue from being applied when a coach replaces a video.
export const EXPLORE_PREVIEWS = new Map([
  // The coach saves the unlisted link in the workout. Match the ID and
  // require a privacy hash without storing that hash in the source tree.
  [421, [/^https:\/\/vimeo\.com\/(?:manage\/videos\/)?1019919179\/[a-f0-9]+$/, 557]],
  [422, ['1019919243', 614]],
  [423, ['1019919195', 396]],
  [424, ['1019919224', 394]],
  [425, ['1019919263', 244]],
  [1148, ['1050901485', 458]],
  [1192, ['941419661', 578]],
  [1193, ['425084783/183494c968', 1833]],
  [1194, ['921432761', 452]],
  [1195, ['964915583/81962fd988', 578]],
  [1196, ['963818482/d3c830d8a8', 353]],
  [1197, ['958682750', 243]],
  [1198, ['953754850', 153]],
  [1199, ['1010436611', 1038]],
  [1200, ['957984260', 199]],
]);

export function exploreWorkoutPreview(workout) {
  const cue = EXPLORE_PREVIEWS.get(workout.item_id);
  if (!cue || workout.workout_type !== 'follow_along' || !workout.video_url) return null;

  const [video, startSeconds] = cue;
  const matches = video instanceof RegExp
    ? video.test(workout.video_url)
    : workout.video_url === `https://vimeo.com/${video}`;
  return matches ? { video_url: workout.video_url, start_seconds: startSeconds } : null;
}
