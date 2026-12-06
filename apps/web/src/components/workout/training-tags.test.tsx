// @vitest-environment jsdom
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { FormProvider, useForm } from 'react-hook-form';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EVENT_TYPE, SPORT_TYPE } from '@openathlete/shared';

import type { EventFormValues } from '../create-event-dialog/utils/event-form-schemas';
import { TrainingTags, TrainingTagsField } from './training-tags';

vi.mock('@/paraglide/messages', () => ({
  m: new Proxy({}, { get: (_, key) => () => String(key) }),
}));

describe('session objective editor', () => {
  let container: HTMLDivElement, root: Root;
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });
  it('lets a coach select and remove several objectives without changing their stable values', async () => {
    const saved = vi.fn();
    function Editor() {
      const methods = useForm<EventFormValues>({
        defaultValues: {
          type: EVENT_TYPE.TRAINING,
          name: 'Easy',
          sport: SPORT_TYPE.VIRTUAL_RIDE,
          description: '',
          tags: ['Recovery'],
        },
      });
      return (
        <FormProvider {...methods}>
          <form onSubmit={methods.handleSubmit(saved)}>
            <TrainingTagsField />
            <button type="submit">Save</button>
          </form>
        </FormProvider>
      );
    }
    act(() => root.render(<Editor />));
    const button = (key: string) =>
      [...container.querySelectorAll('button')].find(
        (b) => b.textContent === key,
      )!;
    expect(button('training_tag_recovery').getAttribute('aria-pressed')).toBe(
      'true',
    );
    act(() => button('training_tag_endurance').click());
    await act(async () => button('Save').click());
    expect(saved.mock.calls[0][0].tags).toEqual(['Recovery', 'Endurance']);
    act(() => button('training_tag_recovery').click());
    act(() => button('training_tag_endurance').click());
    await act(async () => button('Save').click());
    expect(saved.mock.calls[1][0].tags).toEqual([]);
  });
  it('displays translated objectives on a saved plan', () => {
    act(() => root.render(<TrainingTags tags={['Recovery', 'Cadence']} />));
    expect(container.textContent).toContain('training_tag_recovery');
    expect(container.textContent).toContain('training_tag_cadence');
  });
});
