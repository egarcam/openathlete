import { m } from '@/paraglide/messages';
import { useFormContext } from 'react-hook-form';

import {
  EVENT_TYPE,
  TRAINING_TAGS,
  type TrainingTag,
} from '@openathlete/shared';

import type { EventFormValues } from '../create-event-dialog/utils/event-form-schemas';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';

const labels: Record<TrainingTag, () => string> = {
  Recovery: m.training_tag_recovery,
  Endurance: m.training_tag_endurance,
  Tempo: m.training_tag_tempo,
  'Sweet Spot': m.training_tag_sweet_spot,
  Threshold: m.training_tag_threshold,
  'VO2 Max': m.training_tag_vo2_max,
  Anaerobic: m.training_tag_anaerobic,
  Sprint: m.training_tag_sprint,
  Strength: m.training_tag_strength,
  Cadence: m.training_tag_cadence,
  Climbing: m.training_tag_climbing,
  'Warm-Up': m.training_tag_warmup,
  'Cool-Down': m.training_tag_cooldown,
  Mobility: m.training_tag_mobility,
  Technique: m.training_tag_technique,
  'Mental health': m.training_tag_mental_health,
};
const label = (tag: string) =>
  Object.hasOwn(labels, tag) ? labels[tag as TrainingTag]() : tag;

/** The plan's objectives, also visible beside its linked completed activity. */
export function TrainingTags({ tags }: { tags?: string[] }) {
  if (!tags?.length) return null;
  return (
    <div className="flex flex-wrap gap-2" aria-label={m.training_tags_title()}>
      {tags.map((tag) => (
        <Badge key={tag} variant="secondary">
          {label(tag)}
        </Badge>
      ))}
    </div>
  );
}

export function TrainingTagsField() {
  const { watch, setValue } = useFormContext<EventFormValues>();
  const type = watch('type');
  const tags = watch('tags') ?? [];
  if (type !== EVENT_TYPE.TRAINING) return null;
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{m.training_tags_title()}</legend>
      <div className="flex flex-wrap gap-2">
        {TRAINING_TAGS.map((tag) => (
          <Button
            key={tag}
            type="button"
            size="sm"
            variant={tags.includes(tag) ? 'default' : 'outline'}
            aria-pressed={tags.includes(tag)}
            disabled={!tags.includes(tag) && tags.length >= 8}
            onClick={() =>
              setValue(
                'tags',
                tags.includes(tag)
                  ? tags.filter((t) => t !== tag)
                  : [...tags, tag],
                { shouldDirty: true, shouldValidate: true },
              )
            }
          >
            {label(tag)}
          </Button>
        ))}
      </div>
    </fieldset>
  );
}
