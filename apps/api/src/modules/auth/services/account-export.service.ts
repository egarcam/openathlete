import { Injectable, Logger } from '@nestjs/common';

import { EVENT_INCLUDES } from 'src/modules/core/services/event-includes';
import { PrismaService } from 'src/modules/prisma/services/prisma.service';

/** Where the export is written: an HTTP response, or a buffer in tests. */
export interface ExportSink {
  write(chunk: string): unknown;
  end(): unknown;
}

export const ACCOUNT_EXPORT_FORMAT = 'openathlete-export-v1';

/** Events are read and written in batches so large accounts stream. */
const EVENT_BATCH = 100;

/**
 * Everything a user can take with them (GDPR right to data portability), as
 * one JSON document. Secrets are never part of it: password hash, provider
 * and push tokens, AI keys. Columns of sensitive tables are listed one by
 * one so that a new secret column cannot leak by default.
 *
 * Activity streams (GPS, heart rate...) are large: they are only included
 * when asked for.
 */
@Injectable()
export class AccountExportService {
  private readonly logger = new Logger(AccountExportService.name);

  constructor(private readonly prisma: PrismaService) {}

  async export(
    userId: number,
    sink: ExportSink,
    options: { includeStreams: boolean },
  ): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { userId },
      select: {
        email: true,
        firstName: true,
        lastName: true,
        gender: true,
        language: true,
        timeZone: true,
        trainingReminders: true,
        emailTips: true,
        emailRecap: true,
        emailQuestionnaires: true,
        emailWeekly: true,
        emailCoachWeekly: true,
        emailNewsConsentAt: true,
        unitSystem: true,
        roles: true,
        onboardingCompleted: true,
        acquisitionSource: true,
        signupAttribution: true,
        referralCode: true,
        // Who invited the user, by first name like their coaches: never
        // another person's email or id
        referredBy: { select: { firstName: true } },
        createdAt: true,
        subscription: {
          select: {
            plan: true,
            status: true,
            cancelAtPeriodEnd: true,
            createdAt: true,
          },
        },
        // One-time Supporter payments; their invoices are in the app
        supporterPayments: {
          select: {
            amountCents: true,
            currency: true,
            months: true,
            termsOfSaleVersion: true,
            termsAcceptedAt: true,
            refundedAt: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        },
        // The onboarding, recap and news emails sent, and when
        lifecycleEmails: { select: { kind: true, ref: true, sentAt: true } },
        // "I'm looking for a coach", as last sent
        coachSearchRequest: {
          select: {
            sport: true,
            goal: true,
            language: true,
            format: true,
            city: true,
            budget: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        athlete: { select: { athleteId: true } },
      },
    });
    const athleteId = user.athlete?.athleteId;

    const write = (key: string, value: unknown, last = false) =>
      sink.write(
        `${JSON.stringify(key)}:${JSON.stringify(value)}${last ? '' : ','}`,
      );

    sink.write('{');
    write('format', ACCOUNT_EXPORT_FORMAT);
    write('exportedAt', new Date().toISOString());
    write('user', { ...user, athlete: undefined });
    write('athlete', athleteId ? await this.athleteData(athleteId) : null);
    write('coaching', await this.coaching(userId));
    write('clubs', await this.clubs(userId, athleteId));
    write('templates', await this.templates(userId));
    write('messages', await this.messages(userId));
    // World: the Sparks, the items owned, the routes ridden in full, the
    // segment times, the days ridden and the week's goals reached
    write('world', {
      wallet: await this.prisma.worldWallet.findUnique({
        where: { userId },
        select: {
          sparks: true,
          lifetime: true,
          nickname: true,
          createdAt: true,
        },
      }),
      items: await this.prisma.worldPurchase.findMany({
        where: { userId },
        select: { itemId: true, price: true, createdAt: true },
        orderBy: { worldPurchaseId: 'asc' },
      }),
      badges: await this.prisma.worldBadge.findMany({
        where: { userId },
        select: { routeId: true, earnedAt: true },
        orderBy: { worldBadgeId: 'asc' },
      }),
      efforts: await this.prisma.worldEffort.findMany({
        where: { userId },
        select: {
          segmentId: true,
          timeMs: true,
          avgPowerW: true,
          createdAt: true,
        },
        orderBy: { worldEffortId: 'asc' },
      }),
      days: await this.prisma.worldRideDay.findMany({
        where: { userId },
        select: { day: true, ridingS: true, distanceM: true, ascentM: true },
        orderBy: { day: 'asc' },
      }),
      goals: await this.prisma.worldGoal.findMany({
        where: { userId },
        select: { goalId: true, sparks: true, reachedAt: true },
        orderBy: { worldGoalId: 'asc' },
      }),
    });
    // Messages the user wrote to send later
    write(
      'scheduledMessages',
      await this.prisma.scheduledMessage.findMany({
        where: { senderId: userId },
        select: {
          content: true,
          mode: true,
          title: true,
          sendAt: true,
          status: true,
          sentAt: true,
          createdAt: true,
        },
        orderBy: { scheduledMessageId: 'asc' },
      }),
    );
    write(
      'activityAlertSettings',
      await this.prisma.coachActivityAlertSettings.findMany({
        where: { coachUserId: userId },
        select: {
          athleteId: true,
          notifyComments: true,
          notifyRpe: true,
          notifyNewActivities: true,
        },
      }),
    );
    // Bounds the user watches, as a coach, on athletes' metrics
    write(
      'metricThresholds',
      await this.prisma.coachMetricThreshold.findMany({
        where: { coachUserId: userId },
        select: { athleteId: true, metricType: true, min: true, max: true },
        orderBy: { metricThresholdId: 'asc' },
      }),
    );
    // Automatic alerts the user received as a coach
    write(
      'monitoringEpisodes',
      await this.prisma.coachMonitoringEpisode.findMany({
        where: { coachUserId: userId },
        select: {
          athleteId: true,
          metricKey: true,
          level: true,
          startedOn: true,
          resolvedAt: true,
          notifiedAt: true,
          acknowledgedAt: true,
          current: true,
          low: true,
          high: true,
        },
        orderBy: { episodeId: 'asc' },
      }),
    );
    // Measures the user defined as a coach, without athletes' values
    write(
      'customMetrics',
      await this.prisma.customMetric.findMany({
        where: { coachUserId: userId },
        select: {
          name: true,
          unit: true,
          direction: true,
          decimals: true,
          athleteCanLog: true,
          template: true,
          archivedAt: true,
          createdAt: true,
        },
        orderBy: { customMetricId: 'asc' },
      }),
    );
    // The user's private notes as a coach, whoever they are about
    write(
      'coachNotes',
      await this.prisma.coachNote.findMany({
        where: { coachUserId: userId },
        select: {
          title: true,
          content: true,
          pinned: true,
          athleteId: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { coachNoteId: 'asc' },
      }),
    );
    // The questionnaires the user wrote as a coach
    write(
      'questionnaires',
      await this.prisma.questionnaire.findMany({
        where: { coachUserId: userId },
        select: {
          title: true,
          description: true,
          scoreKind: true,
          scoreMetricType: true,
          archivedAt: true,
          createdAt: true,
          questions: {
            select: {
              position: true,
              type: true,
              label: true,
              help: true,
              required: true,
              config: true,
              inScore: true,
              metricType: true,
              archivedAt: true,
            },
            orderBy: { position: 'asc' },
          },
        },
        orderBy: { questionnaireId: 'asc' },
      }),
    );
    write(
      'coachNotebook',
      await this.prisma.coachNotebook.findUnique({
        where: { coachUserId: userId },
        select: { content: true, updatedAt: true },
      }),
    );
    // The strength exercises the user added to the library
    write(
      'customExercises',
      await this.prisma.customExercise.findMany({
        where: { userId },
        select: {
          customExerciseId: true,
          name: true,
          instructions: true,
          mediaUrl: true,
          bodyPart: true,
          equipment: true,
          defaultDurationType: true,
          defaultDurationValue: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { customExerciseId: 'asc' },
      }),
    );
    // What the images in notes and messages are; their ids are those the
    // texts reference
    write(
      'images',
      await this.prisma.storedFile.findMany({
        where: { ownerUserId: userId },
        select: {
          storedFileId: true,
          contentType: true,
          size: true,
          purpose: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
    );
    write('aiAssistant', await this.aiAssistant(userId));
    write('aiSettings', await this.aiSettings(userId));

    sink.write('"events":[');
    if (athleteId) {
      await this.writeEvents(athleteId, sink, options.includeStreams);
    }
    sink.write(']}');
    sink.end();
    this.logger.log(`Data export for user ${userId}`);
  }

  private async athleteData(athleteId: number) {
    return this.prisma.athlete.findUniqueOrThrow({
      where: { athleteId },
      select: {
        createdAt: true,
        settings: true,
        metrics: { orderBy: { date: 'asc' } },
        sleepNights: { orderBy: [{ date: 'asc' }, { source: 'asc' }] },
        // Measures the athlete's coaches defined, with the athlete's values
        customMetricValues: {
          select: {
            date: true,
            value: true,
            customMetric: { select: { name: true, unit: true } },
          },
          orderBy: { date: 'asc' },
        },
        trainingZones: { include: { values: true } },
        equipment: true,
        injuries: true,
        availability: true,
        trainingPlans: true,
        cycles: { include: { weeks: true } },
        trainingLoadCalculations: { include: { entries: true } },
        records: true,
        garminPersonalConnection: {
          select: {
            activities: true,
            metrics: true,
            automatic: true,
            excludedSports: true,
            status: true,
            lastSyncedAt: true,
            createdAt: true,
            importTasks: {
              select: {
                startDate: true,
                endDate: true,
                automatic: true,
                status: true,
                attempts: true,
                nextRetryAt: true,
                error: true,
                createdAt: true,
                windows: {
                  select: {
                    position: true,
                    startDate: true,
                    endDate: true,
                    status: true,
                    attempts: true,
                  },
                },
                entries: {
                  select: {
                    externalId: true,
                    name: true,
                    outcome: true,
                    reason: true,
                    stage: true,
                    retryable: true,
                    attempts: true,
                    fingerprint: true,
                    ruleVersion: true,
                    resolvedAt: true,
                  },
                },
              },
            },
            incidents: {
              select: {
                externalId: true,
                name: true,
                windowStart: true,
                windowEnd: true,
                stage: true,
                reason: true,
                occurrences: true,
                firstSeenAt: true,
                lastSeenAt: true,
                resolvedAt: true,
              },
              orderBy: { firstSeenAt: 'asc' },
