import { describe, expect, it } from 'vitest';

import { createEventDtoSchema } from './dtos/core/create-event.dto';
import { updateEventDtoSchema } from './dtos/core/update-event.dto';
import { trainingTagsSchema } from './training-tags';

describe('training objectives', () => {
  it('deduplicates stable labels and accepts an explicitly empty selection', () => {
    expect(
      trainingTagsSchema.parse(['Recovery', 'Endurance', 'Recovery']),
    ).toEqual(['Recovery', 'Endurance']);
    expect(trainingTagsSchema.parse([])).toEqual([]);
  });
  it('rejects unknown labels and limits the number of objectives', () => {
    expect(trainingTagsSchema.safeParse(['recuperación']).success).toBe(false);
    expect(
      trainingTagsSchema.safeParse(Array(9).fill('Recovery')).success,
    ).toBe(false);
  });
  it('preserves tags in a creation and keeps omitted PATCH tags distinct from clearing', () => {
    const data = createEventDtoSchema.parse({
      type: 'TRAINING',
      name: 'Easy ride',
      sport: 'VIRTUAL_RIDE',
      description: '',
      startDate: new Date(),
      endDate: new Date(),
      tags: ['Recovery'],
    });
    expect(data).toHaveProperty('tags', ['Recovery']);
    expect(
      updateEventDtoSchema.parse({ type: 'TRAINING', name: 'Renamed' }),
    ).not.toHaveProperty('tags');
    expect(
      updateEventDtoSchema.parse({ type: 'TRAINING', tags: [] }),
    ).toHaveProperty('tags', []);
  });
});
