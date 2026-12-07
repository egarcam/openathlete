-- CreateTable
CREATE TABLE "garmin_personal_import_task" (
    "id" SERIAL NOT NULL,
    "connection_id" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "automatic" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "dispatches" INTEGER NOT NULL DEFAULT 1,
    "error" TEXT,
    "next_retry_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "garmin_personal_import_task_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "garmin_personal_import_window" (
    "id" SERIAL NOT NULL,
    "task_id" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "garmin_personal_import_window_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "garmin_personal_import_entry" (
    "id" SERIAL NOT NULL,
    "task_id" INTEGER NOT NULL,
    "external_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "reason" TEXT,
    "stage" TEXT NOT NULL,
    "retryable" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "fingerprint" TEXT,
    "rule_version" TEXT NOT NULL,
    "resolved_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "garmin_personal_import_entry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "garmin_personal_import_task_connection_id_created_at_idx" ON "garmin_personal_import_task"("connection_id", "created_at");

-- CreateIndex
CREATE INDEX "garmin_personal_import_task_status_next_retry_at_idx" ON "garmin_personal_import_task"("status", "next_retry_at");

-- CreateIndex
CREATE UNIQUE INDEX "garmin_personal_import_window_task_id_position_key" ON "garmin_personal_import_window"("task_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "garmin_personal_import_entry_task_id_external_id_key" ON "garmin_personal_import_entry"("task_id", "external_id");

-- AddForeignKey
ALTER TABLE "garmin_personal_import_task" ADD CONSTRAINT "garmin_personal_import_task_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "garmin_personal_connection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garmin_personal_import_window" ADD CONSTRAINT "garmin_personal_import_window_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "garmin_personal_import_task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garmin_personal_import_entry" ADD CONSTRAINT "garmin_personal_import_entry_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "garmin_personal_import_task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
