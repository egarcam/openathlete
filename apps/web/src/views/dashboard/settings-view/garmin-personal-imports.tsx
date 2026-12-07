import { GarminPersonalAPI } from '@/api/garmin-personal/garmin-personal.api';
import { garminPersonalKeys } from '@/api/garmin-personal/garmin-personal.keys';
import { useGetMeQuery } from '@/api/user';
import { Button } from '@/components/ui/button';
import { m } from '@/paraglide/messages';
import { getLocale } from '@/paraglide/runtime';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import {
  canResumeImport,
  importReason,
  importTaskStatus,
} from './garmin-personal-imports-utils';

export function GarminPersonalImports({
  userId,
  connected,
}: {
  userId: number;
  connected: boolean;
}) {
  const cache = useQueryClient();
  const { data: user } = useGetMeQuery();
  const history = useQuery({
    queryKey: garminPersonalKeys.imports(userId),
    queryFn: GarminPersonalAPI.importHistory,
    refetchInterval: (query) =>
      query.state.data?.tasks.some((t) =>
        ['queued', 'running', 'waiting'].includes(t.status),
      )
        ? 3000
        : 15000,
  });
  const refresh = () => {
    void cache.invalidateQueries({
      queryKey: garminPersonalKeys.imports(userId),
    });
    void cache.invalidateQueries({
      queryKey: garminPersonalKeys.status(userId),
    });
  };
  const actionFailed = () =>
    toast.error(m.garmin_personal_import_request_failed());
  const resume = useMutation({
    mutationFn: GarminPersonalAPI.resumeImport,
    onSuccess: refresh,
    onError: actionFailed,
  });
  const cancel = useMutation({
    mutationFn: GarminPersonalAPI.cancelImport,
    onSuccess: refresh,
    onError: actionFailed,
  });
  const busy = resume.isPending || cancel.isPending;
  const nextAttempt = (value: string) =>
    new Intl.DateTimeFormat(getLocale(), {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: user?.timeZone ?? undefined,
    }).format(new Date(value));
  return (
    <section className="space-y-3" aria-label={m.garmin_import_history()}>
      <h3 className="font-medium">{m.garmin_import_history()}</h3>
      {history.isPending ? (
        <p>{m.garmin_personal_loading()}</p>
      ) : history.isError ? (
        <p role="alert">{m.garmin_import_history_failed()}</p>
      ) : (
        <>
          {history.data.tasks.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {m.garmin_import_empty()}
            </p>
          )}
          {history.data.tasks.map((task) => (
            <article key={task.id} className="space-y-2 rounded-md border p-3">
              <p className="font-medium">
                Garmin · {task.startDate} — {task.endDate}
              </p>
              <p role="status">
                {importTaskStatus(task.status)} ·{' '}
                {m.garmin_import_progress({
                  done: String(
                    task.windows.filter((w) => w.status === 'completed').length,
                  ),
                  total: String(task.windows.length),
                })}
              </p>
              {task.nextRetryAt && (
                <p>
                  {m.garmin_import_next_attempt({
                    date: nextAttempt(task.nextRetryAt),
                  })}
                </p>
              )}
              {task.error && <p>{importReason(task.error)}</p>}
              <p className="text-sm">
                {m.garmin_personal_result({
                  imported: String(task.result.imported),
                  existing: String(task.result.matched),
                  review: String(task.result.needsReview),
                  failed: String(task.result.failed),
                  pending: String(task.result.pending),
                })}
              </p>
              <div className="flex gap-2">
                {['queued', 'running', 'waiting'].includes(task.status) && (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => cancel.mutate(task.id)}
                  >
                    {m.garmin_import_cancel()}
                  </Button>
                )}
                {canResumeImport(task) && (
                  <Button
                    variant="outline"
                    disabled={busy || !connected}
                    onClick={() => resume.mutate(task.id)}
                  >
                    {m.garmin_import_resume()}
                  </Button>
                )}
              </div>
              <details>
                <summary className="cursor-pointer text-sm underline">
                  {m.garmin_import_windows()}
                </summary>
                <ul className="text-sm">
                  {task.windows.map((w) => (
                    <li key={w.startDate}>
                      {w.startDate} — {w.endDate}: {importTaskStatus(w.status)}
                    </li>
                  ))}
                </ul>
              </details>
              {task.incidents.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-sm underline">
                    {m.garmin_import_incidents({
                      count: String(task.incidentCount),
                    })}
                  </summary>
                  {task.incidentCount > task.incidents.length && (
                    <p>
                      {m.garmin_import_incident_limit({
                        shown: String(task.incidents.length),
                        total: String(task.incidentCount),
                      })}
                    </p>
                  )}
                  <ul className="space-y-3 text-sm">
                    {task.incidents.map((incident) => (
                      <li key={incident.id}>
                        <p className="font-medium">{incident.name}</p>
                        <p>{importReason(incident.reason)}</p>
                        {incident.resolvedAt && (
                          <p>{m.garmin_import_resolved()}</p>
                        )}
                        <p>
                          {m.garmin_import_attempts({
                            count: String(incident.attempts),
                          })}
                        </p>
                        <details>
                          <summary className="cursor-pointer">
                            {m.garmin_import_diagnostic()}
                          </summary>
                          <code className="break-all">
                            {incident.externalId} · {incident.ruleVersion} ·{' '}
                            {incident.fingerprint ?? '—'}
                          </code>
                        </details>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </article>
          ))}
          {history.data.hasMore && (
            <p className="text-sm">{m.garmin_import_recent_limit()}</p>
          )}
        </>
      )}
    </section>
  );
}
