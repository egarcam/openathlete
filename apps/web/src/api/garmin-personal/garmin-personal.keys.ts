export const garminPersonalKeys = {
  imports: (userId: number) => ['garmin-personal-imports', userId] as const,
  incidents: (userId: number) => ['garmin-personal-incidents', userId] as const,
