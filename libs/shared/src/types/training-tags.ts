import { z } from 'zod';

/** Stable, language-independent session objectives; ZWO uses these names verbatim. */
export const TRAINING_TAGS = [
  'Recovery',
  'Endurance',
  'Tempo',
  'Sweet Spot',
  'Threshold',
  'VO2 Max',
  'Anaerobic',
  'Sprint',
  'Strength',
  'Cadence',
  'Climbing',
  'Warm-Up',
  'Cool-Down',
  'Mobility',
  'Technique',
  'Mental health',
] as const;
export type TrainingTag = (typeof TRAINING_TAGS)[number];
export const trainingTagsSchema = z
  .array(z.enum(TRAINING_TAGS))
  .max(8)
  .transform((tags) => [...new Set(tags)])
  .describe(
    'One to four main objectives of the whole session, selected from this vocabulary. Do not tag incidental warm-up/cool-down blocks. Use [] when unknown.',
  );
