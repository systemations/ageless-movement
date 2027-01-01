import assert from 'node:assert/strict';
import test from 'node:test';
import { getWorkoutBlocks, getWorkoutSections, getWorkoutSteps } from './workoutBlocks.js';

const exercise = (id, group_type, group_label, sets, rest_secs, rest_is_explicit) => ({
  id, group_type, group_label, sets, rest_secs, rest_is_explicit,
});

test('warm-up rows share a section and legacy rest stays between sets only', () => {
  const blocks = getWorkoutBlocks([
    exercise(1, 'warmup', 'Primer 7A', 1, 30),
    exercise(2, 'warmup', 'Primer 7B', 1, null),
    exercise(3, 'warmup', 'Prep 1', 3, 30),
    exercise(4, 'warmup', 'Prep 2', 1, 30, 1),
    exercise(5, 'standard', 'A', 3, 45),
  ]);
  const sections = getWorkoutSections(blocks);
  assert.deepEqual(sections.map(({ warmup, blocks }) => [warmup, blocks.length]), [[true, 4], [false, 1]]);
  assert.deepEqual(getWorkoutSteps(blocks).map(({ exercise, setNumber, restSecs }) => [exercise.id, setNumber ?? null, restSecs]), [
    [1, null, 0], [2, null, 0], [3, 1, 30], [3, 2, 30], [3, 3, 0], [4, null, 30], [5, null, 45],
  ]);
});

test('personal builder warm-up keeps explicitly entered transition rest', () => {
  const blocks = getWorkoutBlocks([
    exercise(1, 'warmup', 'A', 1, 30),
    exercise(2, 'warmup', 'A', 1, null),
    exercise(3, 'standard', 'B', 3, 45),
  ], [{ label: 'A', settings: {}, restAfter: '0:20' }]);
  assert.deepEqual(getWorkoutSteps(blocks).map(step => step.restSecs), [30, 20, 45]);
});

for (const [type, size] of [['superset', 2], ['tri_set', 3], ['circuit', 4]]) {
  test(`${type} keeps the full group together and rests after each round`, () => {
    const grouped = Array.from({ length: size }, (_, index) => (
      exercise(index + 1, type, `B${index + 1}`, 2, index === size - 1 ? 60 : 0)
    ));
    const blocks = getWorkoutBlocks([...grouped, exercise(size + 1, 'regular', 'C', 1, 0)]);
    assert.equal(blocks[0].label, 'B');
    assert.equal(blocks[0].exercises.length, size);
    const steps = getWorkoutSteps(blocks);
    for (let round = 1; round <= 2; round++) {
      const roundSteps = steps.filter(step => step.round === round);
      assert.deepEqual(roundSteps.map(step => step.exercise.id), grouped.map(ex => ex.id));
      assert.deepEqual(roundSteps.map(step => step.restSecs), [...Array(size - 1).fill(0), 60]);
    }
    assert.equal(getWorkoutSteps(getWorkoutBlocks(grouped)).at(-1).restSecs, 0);
  });
}

test('a programmed circuit uses its own rounds and moves entered transition rest to the end of each round', () => {
  const grouped = [exercise(1, 'circuit', 'A', 3, 15), exercise(2, 'circuit', 'A', 3, null)];
  const blocks = getWorkoutBlocks([...grouped, exercise(3, 'regular', 'B', 1, 0)], [
    { label: 'A', settings: { rounds: '2', restBetweenRounds: '1:00' }, restAfter: '0:30' },
  ]);
  assert.deepEqual(getWorkoutSteps(blocks).map(step => [step.round, step.restSecs]), [
    [1, 0], [1, 75], [2, 0], [2, 45], [null, 0],
  ]);
});

test('an invalid configured round count falls back to the exercise prescription', () => {
  const rows = [exercise(1, 'circuit', 'A', 2, 15), exercise(2, 'circuit', 'A', 1, 15)];
  const blocks = getWorkoutBlocks(rows, [{ label: 'A', settings: { rounds: 'Infinity', restBetweenRounds: '0:20' } }]);
  assert.deepEqual(getWorkoutSteps(blocks).map(step => [step.exercise.id, step.round, step.restSecs]), [
    [1, 1, 0], [2, 1, 35], [1, 2, 0],
  ]);
});

test('optional numbered exercises form a round and a letter-suffixed opener stays separate', () => {
  const blocks = getWorkoutBlocks([
    exercise(1, 'superset', 'A1A', 1, 30),
    exercise(2, 'superset', 'A1', 5, 60),
    exercise(3, 'superset', 'A2', 5, 60),
    exercise(4, 'superset', 'F1 (Extra)', 3, 45),
    exercise(5, 'superset', 'F2 (Extra)', 3, 45),
  ]);
  assert.deepEqual(blocks.map(block => [block.label, block.runsRounds, block.exercises.length]), [
    ['A1A', false, 1], ['A', true, 2], ['F (Extra)', true, 2],
  ]);
  assert.deepEqual(getWorkoutSteps(blocks).filter(step => step.block.label === 'F (Extra)').map(step => step.restSecs),
    [0, 45, 0, 45, 0, 0]);
});
