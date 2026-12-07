import { eventKeys } from '@/api/event/event.keys';
import {
  useGarminPersonalMetricsStatus,
  useGarminPersonalStatus,
} from '@/api/garmin-personal/garmin-personal.hooks';
import { garminPersonalKeys } from '@/api/garmin-personal/garmin-personal.keys';
import { useInstanceInfoQuery } from '@/api/instance';
import { invalidateMetricDependentQueries } from '@/api/metric/metric.keys';
import { useGetMeQuery } from '@/api/user';
import { m } from '@/paraglide/messages';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { toast } from 'sonner';

/** Background imports outlive the settings screen on both desktop and mobile. */
export function GarminPersonalSyncObserver() {
  const { data: user } = useGetMeQuery();
  const { data: instance } = useInstanceInfoQuery();
  return user?.roles?.includes('ATHLETE') && instance?.garminPersonalApi ? (
    <ObserveMetrics key={user.userId} userId={user.userId} />
  ) : null;
}

function ObserveMetrics({ userId }: { userId: number }) {
  const cache = useQueryClient();
  const { data: connection } = useGarminPersonalStatus(userId, true, true);
  const previous = useRef<string | null>(null);
  useEffect(() => {
    if (!connection) return;
    const signature = JSON.stringify([
      connection.status,
      connection.lastSyncedAt,
      connection.error,
      connection.result,
    ]);
    const changed = previous.current !== null && previous.current !== signature;
    previous.current = signature;
    const terminal = [
      'completed',
      'partial',
      'failed',
      'key_required',
    ].includes(connection.status);
    if (changed && terminal) {
      void cache.invalidateQueries({
        queryKey: garminPersonalKeys.imports(userId),
      });
      if (connection.lastSyncedAt)
        void cache.invalidateQueries({ queryKey: [eventKeys.getMyEvents] });
      if (
        ['partial', 'failed', 'key_required'].includes(connection.status) ||
        (connection.result?.skipped ?? 0) > 0
      )
        toast.warning(m.garmin_import_attention());
    }
  }, [cache, connection, userId]);
  const { data } = useGarminPersonalMetricsStatus(
    userId,
    connection?.connected === true && connection.preferences.metrics === true,
  );
  useEffect(() => {
    if (data && ['completed', 'partial'].includes(data.status))
      void invalidateMetricDependentQueries(cache, !data.recalculating);
  }, [cache, data]);
  return null;
}
