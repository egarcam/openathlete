-- Preserve the legacy tags and populate the official catalogue.
UPDATE event_training
SET objectives = ARRAY(
  SELECT upper(replace(tag, ' ', '_'))::training_objective
  FROM unnest(tags) WITH ORDINALITY AS legacy(tag, position)
  WHERE upper(replace(tag, ' ', '_')) IN (
    'RECOVERY', 'ENDURANCE', 'TEMPO', 'SWEET_SPOT', 'THRESHOLD',
    'VO2_MAX', 'ANAEROBIC', 'SPRINT', 'STRENGTH', 'MOBILITY',
    'TECHNIQUE', 'CADENCE', 'CLIMBING'
  )
  GROUP BY tag
  ORDER BY min(position)
)
WHERE cardinality(objectives) = 0 AND cardinality(tags) > 0;
