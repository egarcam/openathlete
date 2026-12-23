import { eventKeys } from '@/api/event/event.keys';
import { GarminPersonalAPI } from '@/api/garmin-personal/garmin-personal.api';
import {
  useGarminPersonalMetricsStatus,
  useGarminPersonalStatus,
} from '@/api/garmin-personal/garmin-personal.hooks';
import { garminPersonalKeys } from '@/api/garmin-personal/garmin-personal.keys';
import { useGetMeQuery } from '@/api/user';
import { MultiSportSelector } from '@/components/training-zone-editor/multi-sport-selector';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { m } from '@/paraglide/messages';
import { getLocale } from '@/paraglide/runtime';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import {
  GarminPersonalStatus,
  garminPersonalMetricsSyncSchema,
  garminPersonalSyncSchema,
} from '@openathlete/shared';

import { GarminPersonalImports } from './garmin-personal-imports';
import { GarminPersonalIncidents } from './garmin-personal-incidents';
