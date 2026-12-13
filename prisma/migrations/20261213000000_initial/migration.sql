-- CreateTable
CREATE TABLE "Settings" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "time" TEXT NOT NULL DEFAULT '08:00',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastScheduledDate" TEXT
);

-- CreateTable
CREATE TABLE "Search" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "archivedAt" DATETIME
);

-- CreateTable
CREATE TABLE "SearchSource" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "searchId" INTEGER NOT NULL,
    "provider" TEXT NOT NULL,
    "originalUrl" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "archivedAt" DATETIME,
    "initializedAt" DATETIME,
    CONSTRAINT "SearchSource_searchId_fkey" FOREIGN KEY ("searchId") REFERENCES "Search" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Run" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "trigger" TEXT NOT NULL,
    "scheduledDate" TEXT,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'running'
);

-- CreateTable
CREATE TABLE "SourceExecution" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "runId" INTEGER NOT NULL,
    "sourceId" INTEGER NOT NULL,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'running',
    "count" INTEGER,
    "newCount" INTEGER,
    "reason" TEXT,
    CONSTRAINT "SourceExecution_runId_fkey" FOREIGN KEY ("runId") REFERENCES "Run" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SourceExecution_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "SearchSource" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Property" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "firstSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "mergedIntoId" INTEGER,
    CONSTRAINT "Property_mergedIntoId_fkey" FOREIGN KEY ("mergedIntoId") REFERENCES "Property" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PortalListing" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "provider" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "propertyId" INTEGER NOT NULL,
    "url" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "price" INTEGER,
    "area" REAL,
    "rooms" INTEGER,
    "location" TEXT,
    "operation" TEXT,
    "propertyType" TEXT,
    "firstSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME NOT NULL,
    "photoSignature" TEXT,
    "photoHashes" JSONB,
    CONSTRAINT "PortalListing_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "Property" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SourceListing" (
    "sourceId" INTEGER NOT NULL,
    "listingId" INTEGER NOT NULL,
    "firstSeenAt" DATETIME NOT NULL,
    "lastSeenAt" DATETIME NOT NULL,
    "misses" INTEGER NOT NULL DEFAULT 0,
    "lastRunId" INTEGER NOT NULL,

    PRIMARY KEY ("sourceId", "listingId"),
    CONSTRAINT "SourceListing_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "SearchSource" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SourceListing_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "PortalListing" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PriceHistory" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "listingId" INTEGER NOT NULL,
    "observedAt" DATETIME NOT NULL,
    "price" INTEGER NOT NULL,
    CONSTRAINT "PriceHistory_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "PortalListing" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PropertyMatch" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "propertyId" INTEGER NOT NULL,
    "evidence" JSONB NOT NULL,
    "observedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PropertyMatch_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "Property" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PropertyEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "propertyId" INTEGER,
    "runId" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PropertyEvent_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "Property" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "PropertyEvent_runId_fkey" FOREIGN KEY ("runId") REFERENCES "Run" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "eventId" INTEGER NOT NULL,
    "chatId" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttempt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" DATETIME,
    "messageId" INTEGER,
    CONSTRAINT "Notification_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "PropertyEvent" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "SearchSource_searchId_url_key" ON "SearchSource"("searchId", "url");

-- CreateIndex
CREATE UNIQUE INDEX "Run_scheduledDate_key" ON "Run"("scheduledDate");

-- CreateIndex
CREATE UNIQUE INDEX "SourceExecution_runId_sourceId_key" ON "SourceExecution"("runId", "sourceId");

-- CreateIndex
CREATE INDEX "PortalListing_propertyId_idx" ON "PortalListing"("propertyId");

-- CreateIndex
CREATE UNIQUE INDEX "PortalListing_provider_externalId_key" ON "PortalListing"("provider", "externalId");

-- CreateIndex
CREATE INDEX "SourceListing_listingId_idx" ON "SourceListing"("listingId");

-- CreateIndex
CREATE UNIQUE INDEX "PropertyEvent_key_key" ON "PropertyEvent"("key");

-- CreateIndex
CREATE INDEX "Notification_state_nextAttempt_idx" ON "Notification"("state", "nextAttempt");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_eventId_chatId_key" ON "Notification"("eventId", "chatId");

