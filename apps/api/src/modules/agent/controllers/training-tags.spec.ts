import {
  type CreateEventDto,
  EVENT_TYPE,
  SPORT_TYPE,
} from '@openathlete/shared';

import type { AuthUser } from 'src/modules/auth/decorators/user.decorator';

import { AIFeaturesController } from './ai-features.controller';

jest.mock('@garmin/fitsdk', () => ({}));
jest.mock('../services/event-generation.service', () => ({
  EventGenerationService: class {},
}));
jest.mock('../services/event-modification.service', () => ({
  EventModificationService: class {},
}));
const user = { userId: 1, athlete: { athleteId: 1 } } as AuthUser;
const session = {
  type: EVENT_TYPE.TRAINING,
  name: 'Easy ride',
  sport: SPORT_TYPE.VIRTUAL_RIDE,
  description: '',
  goalDuration: 600,
  workout: { steps: [] },
};

describe('AI session objectives', () => {
  it('passes generated tags through to the reviewable proposal', async () => {
    const controller = new AIFeaturesController(
      {
        generateTrainingEvent: jest
          .fn()
          .mockResolvedValue({ ...session, tags: ['Recovery', 'Cadence'] }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const proposal = await controller.generateEvent(user, {
      prompt: 'Easy spin',
      date: '2026-12-06',
      timeZone: 'America/Bogota',
    });
    expect(proposal).toHaveProperty('tags', ['Recovery', 'Cadence']);
    expect(proposal.startDate).toEqual(new Date('2026-12-06T17:00:00Z'));
  });
  it('preserves omitted objectives during AI edits but allows an explicit empty selection', async () => {
    const eventData = {
      ...session,
      startDate: new Date('2026-12-06T17:00:00Z'),
      endDate: new Date('2026-12-06T17:10:00Z'),
      tags: ['Recovery'],
    } as Extract<CreateEventDto, { type: EVENT_TYPE.TRAINING }>;
    for (const [output, expected] of [
      [undefined, ['Recovery']],
      [[], []],
    ] as const) {
      const controller = new AIFeaturesController(
        {} as never,
        {
          modifyTrainingEvent: jest
            .fn()
            .mockResolvedValue({ ...eventData, tags: output }),
        } as never,
        {} as never,
        {} as never,
      );
      expect(
        await controller.modifyEvent(user, { prompt: 'Rename', eventData }),
      ).toHaveProperty('tags', expected);
    }
  });
});
