import { m } from '@/paraglide/messages';

import {
  GarminPersonalImportReason,
  GarminPersonalImportTask,
} from '@openathlete/shared';

export function importReason(reason: GarminPersonalImportReason): string {
  switch (reason) {
    case 'rate_limited':
      return m.garmin_personal_rate_limited();
    case 'key_required':
      return m.garmin_personal_key_required();
    case 'cancelled':
      return m.garmin_import_cancelled();
    case 'unavailable':
      return m.garmin_import_unavailable();
    case 'access_denied':
      return m.garmin_import_access_denied();
    case 'not_found':
      return m.garmin_import_not_found();
    case 'invalid_payload':
      return m.garmin_import_invalid_payload();
    case 'application_fix':
      return m.garmin_import_application_fix();
    case 'unsupported':
      return m.garmin_import_unsupported();
    case 'matching_review':
      return m.garmin_import_matching_review();
    case 'processing_pending':
      return m.garmin_import_processing_pending();
    case 'truncated':
      return m.garmin_personal_truncated();
  }
}
export function importTaskStatus(
  status: GarminPersonalImportTask['status'],
): string {
  switch (status) {
    case 'queued':
      return m.garmin_personal_queued();
    case 'running':
      return m.garmin_personal_running();
    case 'waiting':
      return m.garmin_import_waiting();
    case 'completed':
      return m.garmin_personal_completed();
    case 'partial':
      return m.garmin_personal_partial();
    case 'failed':
      return m.garmin_personal_failed();
    case 'cancelled':
      return m.garmin_import_cancelled();
  }
}
export function canResumeImport(task: GarminPersonalImportTask) {
  if (task.canResume !== undefined) return task.canResume;
  return (
    ['failed', 'partial', 'cancelled'].includes(task.status) &&
    (task.windows.some((w) => w.status !== 'completed') ||
      task.incidents.some((i) => i.retryable && !i.resolvedAt))
  );
}
