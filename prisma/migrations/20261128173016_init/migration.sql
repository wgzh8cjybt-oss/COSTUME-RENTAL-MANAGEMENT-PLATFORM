-- btree_gist: equality on uuid inside a GiST exclusion constraint.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- CreateEnum
CREATE TYPE "Locale" AS ENUM ('uk', 'ru');

-- CreateEnum
CREATE TYPE "StaffRole" AS ENUM ('OWNER', 'STAFF');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('CUSTOMER', 'STAFF', 'SYSTEM');

-- CreateEnum
CREATE TYPE "ProductKind" AS ENUM ('COSTUME', 'ACCESSORY');

-- CreateEnum
CREATE TYPE "PublicationStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "AttributeValueType" AS ENUM ('TEXT', 'NUMBER', 'BOOLEAN', 'ENUM');

-- CreateEnum
CREATE TYPE "AttributeScope" AS ENUM ('PRODUCT', 'UNIT');

-- CreateEnum
CREATE TYPE "UnitState" AS ENUM ('AVAILABLE', 'RESERVED', 'RENTED', 'AWAITING_INSPECTION', 'CLEANING', 'REPAIR', 'DAMAGED', 'RETIRED');

-- CreateEnum
CREATE TYPE "TechStatus" AS ENUM ('UNCHECKED', 'OK', 'FAULTY');

-- CreateEnum
CREATE TYPE "AllocationKind" AS ENUM ('BOOKING', 'MANUAL_BLOCK');

-- CreateEnum
CREATE TYPE "MaintenanceType" AS ENUM ('CLEANING', 'DRYING', 'REPAIR', 'TECH_CHECK');

-- CreateEnum
CREATE TYPE "MaintenanceStatus" AS ENUM ('OPEN', 'DONE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BookingStatus" AS ENUM ('NEW_REQUEST', 'RESERVED', 'AWAITING_PAYMENT', 'PREPARING', 'READY_TO_SHIP', 'SHIPPED_TO_CUSTOMER', 'DELIVERED_TO_CUSTOMER', 'RENTAL_ACTIVE', 'RETURN_EXPECTED', 'RETURN_SHIPPED', 'RETURNED', 'INSPECTION', 'COMPLETED', 'OVERDUE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('UNPAID', 'PARTIALLY_PAID', 'PAID', 'REFUNDED');

-- CreateEnum
CREATE TYPE "DepositStatus" AS ENUM ('NOT_PAID', 'PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'WITHHELD');

-- CreateEnum
CREATE TYPE "BookingSource" AS ENUM ('MINI_APP', 'CLIENT_BOT', 'ADMIN');

-- CreateEnum
CREATE TYPE "DeliveryMethod" AS ENUM ('PICKUP', 'NOVA_POSHTA');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING', 'SHIPPED', 'DELIVERED', 'HANDED_OVER');

-- CreateEnum
CREATE TYPE "ReturnStatus" AS ENUM ('PENDING', 'SHIPPED', 'RECEIVED');

-- CreateEnum
CREATE TYPE "WaybillDirection" AS ENUM ('OUTBOUND', 'RETURN');

-- CreateEnum
CREATE TYPE "WaybillSource" AS ENUM ('MANUAL', 'API');

-- CreateEnum
CREATE TYPE "LedgerEntryType" AS ENUM ('RENT_CHARGE', 'FEE_CHARGE', 'DELIVERY_CHARGE', 'PENALTY_CHARGE', 'CHARGE_ADJUSTMENT', 'PAYMENT', 'CUSTOMER_REFUND', 'DEPOSIT_RECEIVED', 'DEPOSIT_REFUND', 'DEPOSIT_WITHHOLD', 'EXPENSE', 'REVERSAL');

-- CreateEnum
CREATE TYPE "MoneyMethod" AS ENUM ('CASH', 'CARD_TRANSFER', 'OTHER');

-- CreateEnum
CREATE TYPE "InspectionOutcome" AS ENUM ('READY', 'CLEANING', 'REPAIR', 'DAMAGED', 'RETIRED');

-- CreateEnum
CREATE TYPE "MediaKind" AS ENUM ('ORIGINAL', 'PROCESSED');

-- CreateEnum
CREATE TYPE "PhotoProcessingStatus" AS ENUM ('NOT_REQUESTED', 'PENDING', 'PROCESSING', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "PhotoApprovalStatus" AS ENUM ('NONE', 'PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "UnitPhotoContext" AS ENUM ('INTAKE', 'BEFORE_RENTAL', 'AFTER_RENTAL', 'INSPECTION', 'DAMAGE');

-- CreateEnum
CREATE TYPE "NotificationChannel" AS ENUM ('TELEGRAM_CLIENT_BOT', 'TELEGRAM_ADMIN_BOT');

-- CreateEnum
CREATE TYPE "NotificationStatus" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED');

-- CreateTable
CREATE TABLE "Customer" (
    "id" UUID NOT NULL,
    "telegramId" BIGINT,
    "firstName" TEXT,
    "lastName" TEXT,
    "username" TEXT,
    "phone" TEXT,
    "locale" "Locale" NOT NULL DEFAULT 'uk',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Customer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StaffUser" (
    "id" UUID NOT NULL,
    "telegramId" BIGINT NOT NULL,
    "name" TEXT NOT NULL,
    "role" "StaffRole" NOT NULL,
    "permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "StaffUser_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Category" (
    "id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "parentId" UUID,
    "name" JSONB NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isPublished" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Product" (
    "id" UUID NOT NULL,
    "sku" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "kind" "ProductKind" NOT NULL DEFAULT 'COSTUME',
    "isInflatable" BOOLEAN NOT NULL DEFAULT false,
    "categoryId" UUID,
    "name" JSONB NOT NULL,
    "description" JSONB,
    "color" TEXT,
    "careInstructions" JSONB,
    "dayPrice" INTEGER NOT NULL,
    "extraDayPrice" INTEGER,
    "deposit" INTEGER NOT NULL,
    "minDays" INTEGER,
    "maxDays" INTEGER,
    "bufferBeforeHours" INTEGER,
    "bufferAfterHours" INTEGER,
    "status" "PublicationStatus" NOT NULL DEFAULT 'DRAFT',
    "isRecommended" BOOLEAN NOT NULL DEFAULT false,
    "seoTitle" JSONB,
    "seoDescription" JSONB,
    "videoUrl" TEXT,
    "purchaseCost" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductVariant" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "sizeLabel" TEXT NOT NULL,
    "heightMinCm" INTEGER,
    "heightMaxCm" INTEGER,
    "ageCategory" TEXT,
    "dayPrice" INTEGER,
    "extraDayPrice" INTEGER,
    "deposit" INTEGER,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductAccessory" (
    "productId" UUID NOT NULL,
    "accessoryId" UUID NOT NULL,
    "isRecommended" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ProductAccessory_pkey" PRIMARY KEY ("productId","accessoryId")
);

-- CreateTable
CREATE TABLE "KitComponent" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "name" JSONB NOT NULL,
    "isRequired" BOOLEAN NOT NULL DEFAULT true,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KitComponent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttributeDefinition" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" JSONB NOT NULL,
    "valueType" "AttributeValueType" NOT NULL,
    "scope" "AttributeScope" NOT NULL,
    "options" JSONB,
    "categoryId" UUID,
    "isFilterable" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttributeDefinition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductAttributeValue" (
    "productId" UUID NOT NULL,
    "attributeId" UUID NOT NULL,
    "value" JSONB NOT NULL,

    CONSTRAINT "ProductAttributeValue_pkey" PRIMARY KEY ("productId","attributeId")
);

-- CreateTable
CREATE TABLE "UnitAttributeValue" (
    "unitId" UUID NOT NULL,
    "attributeId" UUID NOT NULL,
    "value" JSONB NOT NULL,

    CONSTRAINT "UnitAttributeValue_pkey" PRIMARY KEY ("unitId","attributeId")
);

-- CreateTable
CREATE TABLE "Location" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Location_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CostumeUnit" (
    "id" UUID NOT NULL,
    "inventoryNumber" TEXT NOT NULL,
    "productId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "state" "UnitState" NOT NULL DEFAULT 'AVAILABLE',
    "readyAt" TIMESTAMPTZ(3),
    "locationId" UUID,
    "acquiredAt" DATE,
    "purchaseCost" INTEGER,
    "dayPriceOverride" INTEGER,
    "depositOverride" INTEGER,
    "lastCleanedAt" TIMESTAMPTZ(3),
    "notes" TEXT,
    "powerType" TEXT,
    "hasBatteryPack" BOOLEAN,
    "batteryCondition" TEXT,
    "techStatus" "TechStatus" NOT NULL DEFAULT 'UNCHECKED',
    "techCheckedAt" TIMESTAMPTZ(3),
    "faults" TEXT,
    "instructions" TEXT,
    "retiredAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CostumeUnit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UnitStateHistory" (
    "id" UUID NOT NULL,
    "unitId" UUID NOT NULL,
    "fromState" "UnitState",
    "toState" "UnitState" NOT NULL,
    "actorType" "ActorType" NOT NULL,
    "actorId" UUID,
    "reason" TEXT,
    "comment" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnitStateHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UnitAllocation" (
    "id" UUID NOT NULL,
    "unitId" UUID NOT NULL,
    "kind" "AllocationKind" NOT NULL,
    "bookingItemUnitId" UUID,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3),
    "period" tstzrange GENERATED ALWAYS AS (tstzrange("startsAt", "endsAt", '[)')) STORED,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "reason" TEXT,
    "createdById" UUID,
    "releasedAt" TIMESTAMPTZ(3),
    "releaseReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnitAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MaintenanceTask" (
    "id" UUID NOT NULL,
    "unitId" UUID NOT NULL,
    "type" "MaintenanceType" NOT NULL,
    "status" "MaintenanceStatus" NOT NULL DEFAULT 'OPEN',
    "bookingId" UUID,
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expectedReadyAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "cost" INTEGER,
    "notes" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MaintenanceTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DamageReport" (
    "id" UUID NOT NULL,
    "unitId" UUID NOT NULL,
    "bookingId" UUID,
    "inspectionId" UUID,
    "description" TEXT NOT NULL,
    "estimatedCost" INTEGER,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DamageReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Booking" (
    "id" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "customerId" UUID NOT NULL,
    "status" "BookingStatus" NOT NULL,
    "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'UNPAID',
    "depositStatus" "DepositStatus" NOT NULL DEFAULT 'NOT_PAID',
    "source" "BookingSource" NOT NULL,
    "deliveryMethod" "DeliveryMethod" NOT NULL,
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "pickupAt" TIMESTAMPTZ(3),
    "returnAt" TIMESTAMPTZ(3),
    "returnDeadline" TIMESTAMPTZ(3) NOT NULL,
    "billableDays" INTEGER NOT NULL,
    "holdExpiresAt" TIMESTAMPTZ(3),
    "contactName" TEXT NOT NULL,
    "contactPhone" TEXT NOT NULL,
    "comment" TEXT,
    "locale" "Locale" NOT NULL DEFAULT 'uk',
    "rentAmount" INTEGER NOT NULL,
    "discountAmount" INTEGER NOT NULL,
    "feesAmount" INTEGER NOT NULL,
    "deliveryAmount" INTEGER,
    "depositAmount" INTEGER NOT NULL,
    "totalDue" INTEGER NOT NULL,
    "pricingSnapshot" JSONB NOT NULL,
    "idempotencyKey" TEXT,
    "cancelledAt" TIMESTAMPTZ(3),
    "cancelReason" TEXT,
    "handedOverAt" TIMESTAMPTZ(3),
    "returnedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Booking_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BookingItem" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "quantity" INTEGER NOT NULL,
    "rentAmount" INTEGER NOT NULL,
    "depositAmount" INTEGER NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BookingItemUnit" (
    "id" UUID NOT NULL,
    "bookingItemId" UUID NOT NULL,
    "unitId" UUID NOT NULL,
    "dayPrice" INTEGER NOT NULL,
    "extraDayPrice" INTEGER,
    "rentAmount" INTEGER NOT NULL,
    "depositAmount" INTEGER NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BookingItemUnit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BookingStatusHistory" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "fromStatus" "BookingStatus",
    "toStatus" "BookingStatus" NOT NULL,
    "actorType" "ActorType" NOT NULL,
    "actorId" UUID,
    "reason" TEXT,
    "comment" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingStatusHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BookingNumberCounter" (
    "year" INTEGER NOT NULL,
    "lastValue" INTEGER NOT NULL,

    CONSTRAINT "BookingNumberCounter_pkey" PRIMARY KEY ("year")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "id" UUID NOT NULL,
    "bookingId" UUID,
    "unitId" UUID,
    "type" "LedgerEntryType" NOT NULL,
    "amount" INTEGER NOT NULL,
    "method" "MoneyMethod",
    "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversesEntryId" UUID,
    "reason" TEXT,
    "comment" TEXT,
    "actorType" "ActorType" NOT NULL,
    "actorId" UUID,
    "idempotencyKey" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentMethod" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" JSONB NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentMethod_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Delivery" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "method" "DeliveryMethod" NOT NULL,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "returnStatus" "ReturnStatus" NOT NULL DEFAULT 'PENDING',
    "recipientName" TEXT,
    "recipientPhone" TEXT,
    "city" TEXT,
    "cityRef" TEXT,
    "warehouse" TEXT,
    "warehouseRef" TEXT,
    "address" TEXT,
    "pickupAddress" TEXT,
    "pickupInstructions" TEXT,
    "shippedAt" TIMESTAMPTZ(3),
    "deliveredAt" TIMESTAMPTZ(3),
    "handedOverAt" TIMESTAMPTZ(3),
    "returnShippedAt" TIMESTAMPTZ(3),
    "returnReceivedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Delivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NovaPoshtaWaybill" (
    "id" UUID NOT NULL,
    "deliveryId" UUID NOT NULL,
    "direction" "WaybillDirection" NOT NULL,
    "number" TEXT NOT NULL,
    "source" "WaybillSource" NOT NULL,
    "trackingStatus" TEXT,
    "trackingCode" TEXT,
    "trackedAt" TIMESTAMPTZ(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "idempotencyKey" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NovaPoshtaWaybill_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReturnInspection" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "unitId" UUID NOT NULL,
    "completenessOk" BOOLEAN NOT NULL,
    "missingItems" JSONB,
    "isDirty" BOOLEAN NOT NULL,
    "isDamaged" BOOLEAN NOT NULL,
    "blowerOk" BOOLEAN,
    "batteryOk" BOOLEAN,
    "outcome" "InspectionOutcome" NOT NULL,
    "expectedReadyAt" TIMESTAMPTZ(3),
    "notes" TEXT,
    "inspectedById" UUID,
    "inspectedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReturnInspection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MediaAsset" (
    "id" UUID NOT NULL,
    "storageKey" TEXT NOT NULL,
    "kind" "MediaKind" NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "checksum" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MediaAsset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductPhoto" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "originalAssetId" UUID NOT NULL,
    "processedAssetId" UUID,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isCover" BOOLEAN NOT NULL DEFAULT false,
    "isVisible" BOOLEAN NOT NULL DEFAULT true,
    "processingStatus" "PhotoProcessingStatus" NOT NULL DEFAULT 'NOT_REQUESTED',
    "processingOperations" JSONB,
    "processingAttempts" INTEGER NOT NULL DEFAULT 0,
    "processingError" TEXT,
    "nextAttemptAt" TIMESTAMPTZ(3),
    "processingStartedAt" TIMESTAMPTZ(3),
    "approvalStatus" "PhotoApprovalStatus" NOT NULL DEFAULT 'NONE',
    "approvedAt" TIMESTAMPTZ(3),
    "approvedById" UUID,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProductPhoto_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UnitPhoto" (
    "id" UUID NOT NULL,
    "unitId" UUID NOT NULL,
    "assetId" UUID NOT NULL,
    "context" "UnitPhotoContext" NOT NULL,
    "bookingId" UUID,
    "inspectionId" UUID,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnitPhoto_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" UUID NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "channel" "NotificationChannel" NOT NULL,
    "customerId" UUID,
    "staffUserId" UUID,
    "bookingId" UUID,
    "templateKey" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "NotificationStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "sentAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Job" (
    "id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "runAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMPTZ(3),
    "lockedBy" TEXT,
    "lastError" TEXT,
    "dedupeKey" TEXT,
    "finishedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Job_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InboundEvent" (
    "id" UUID NOT NULL,
    "source" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMPTZ(3),

    CONSTRAINT "InboundEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BusinessSettings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "data" JSONB NOT NULL,
    "updatedById" UUID,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BusinessSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TextEntry" (
    "key" TEXT NOT NULL,
    "locale" "Locale" NOT NULL,
    "value" TEXT NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TextEntry_pkey" PRIMARY KEY ("key","locale")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" UUID NOT NULL,
    "actorType" "ActorType" NOT NULL,
    "actorId" UUID,
    "action" TEXT NOT NULL,
    "entityType" TEXT,
    "entityId" TEXT,
    "success" BOOLEAN NOT NULL DEFAULT true,
    "data" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Customer_telegramId_key" ON "Customer"("telegramId");

-- CreateIndex
CREATE UNIQUE INDEX "StaffUser_telegramId_key" ON "StaffUser"("telegramId");

-- CreateIndex
CREATE UNIQUE INDEX "Category_slug_key" ON "Category"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "Product_sku_key" ON "Product"("sku");

-- CreateIndex
CREATE UNIQUE INDEX "Product_slug_key" ON "Product"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "ProductVariant_productId_sizeLabel_key" ON "ProductVariant"("productId", "sizeLabel");

-- CreateIndex
CREATE UNIQUE INDEX "AttributeDefinition_code_key" ON "AttributeDefinition"("code");

-- CreateIndex
CREATE UNIQUE INDEX "CostumeUnit_inventoryNumber_key" ON "CostumeUnit"("inventoryNumber");

-- CreateIndex
CREATE INDEX "CostumeUnit_variantId_state_idx" ON "CostumeUnit"("variantId", "state");

-- CreateIndex
CREATE INDEX "UnitStateHistory_unitId_createdAt_idx" ON "UnitStateHistory"("unitId", "createdAt");

-- CreateIndex
CREATE INDEX "UnitAllocation_unitId_active_idx" ON "UnitAllocation"("unitId", "active");

-- CreateIndex
CREATE INDEX "UnitAllocation_bookingItemUnitId_idx" ON "UnitAllocation"("bookingItemUnitId");

-- CreateIndex
CREATE INDEX "MaintenanceTask_unitId_status_idx" ON "MaintenanceTask"("unitId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Booking_number_key" ON "Booking"("number");

-- CreateIndex
CREATE INDEX "Booking_status_idx" ON "Booking"("status");

-- CreateIndex
CREATE INDEX "Booking_holdExpiresAt_idx" ON "Booking"("holdExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "Booking_customerId_idempotencyKey_key" ON "Booking"("customerId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "BookingItemUnit_unitId_idx" ON "BookingItemUnit"("unitId");

-- CreateIndex
CREATE INDEX "BookingStatusHistory_bookingId_createdAt_idx" ON "BookingStatusHistory"("bookingId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerEntry_reversesEntryId_key" ON "LedgerEntry"("reversesEntryId");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerEntry_idempotencyKey_key" ON "LedgerEntry"("idempotencyKey");

-- CreateIndex
CREATE INDEX "LedgerEntry_bookingId_type_idx" ON "LedgerEntry"("bookingId", "type");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentMethod_code_key" ON "PaymentMethod"("code");

-- CreateIndex
CREATE UNIQUE INDEX "Delivery_bookingId_key" ON "Delivery"("bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "NovaPoshtaWaybill_idempotencyKey_key" ON "NovaPoshtaWaybill"("idempotencyKey");

-- CreateIndex
CREATE INDEX "NovaPoshtaWaybill_number_idx" ON "NovaPoshtaWaybill"("number");

-- CreateIndex
CREATE UNIQUE INDEX "NovaPoshtaWaybill_deliveryId_direction_number_key" ON "NovaPoshtaWaybill"("deliveryId", "direction", "number");

-- CreateIndex
CREATE UNIQUE INDEX "ReturnInspection_bookingId_unitId_key" ON "ReturnInspection"("bookingId", "unitId");

-- CreateIndex
CREATE UNIQUE INDEX "MediaAsset_storageKey_key" ON "MediaAsset"("storageKey");

-- CreateIndex
CREATE INDEX "ProductPhoto_productId_sortOrder_idx" ON "ProductPhoto"("productId", "sortOrder");

-- CreateIndex
CREATE INDEX "ProductPhoto_processingStatus_nextAttemptAt_idx" ON "ProductPhoto"("processingStatus", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_dedupeKey_key" ON "Notification"("dedupeKey");

-- CreateIndex
CREATE INDEX "Notification_status_createdAt_idx" ON "Notification"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Job_dedupeKey_key" ON "Job"("dedupeKey");

-- CreateIndex
CREATE INDEX "Job_status_runAt_idx" ON "Job"("status", "runAt");

-- CreateIndex
CREATE UNIQUE INDEX "InboundEvent_source_externalId_key" ON "InboundEvent"("source", "externalId");

-- CreateIndex
CREATE INDEX "AuditLog_entityType_entityId_idx" ON "AuditLog"("entityType", "entityId");

-- CreateIndex
CREATE INDEX "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");

-- AddForeignKey
ALTER TABLE "Category" ADD CONSTRAINT "Category_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Product" ADD CONSTRAINT "Product_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductAccessory" ADD CONSTRAINT "ProductAccessory_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductAccessory" ADD CONSTRAINT "ProductAccessory_accessoryId_fkey" FOREIGN KEY ("accessoryId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KitComponent" ADD CONSTRAINT "KitComponent_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttributeDefinition" ADD CONSTRAINT "AttributeDefinition_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductAttributeValue" ADD CONSTRAINT "ProductAttributeValue_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductAttributeValue" ADD CONSTRAINT "ProductAttributeValue_attributeId_fkey" FOREIGN KEY ("attributeId") REFERENCES "AttributeDefinition"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitAttributeValue" ADD CONSTRAINT "UnitAttributeValue_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "CostumeUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitAttributeValue" ADD CONSTRAINT "UnitAttributeValue_attributeId_fkey" FOREIGN KEY ("attributeId") REFERENCES "AttributeDefinition"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CostumeUnit" ADD CONSTRAINT "CostumeUnit_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CostumeUnit" ADD CONSTRAINT "CostumeUnit_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CostumeUnit" ADD CONSTRAINT "CostumeUnit_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitStateHistory" ADD CONSTRAINT "UnitStateHistory_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "CostumeUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitAllocation" ADD CONSTRAINT "UnitAllocation_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "CostumeUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitAllocation" ADD CONSTRAINT "UnitAllocation_bookingItemUnitId_fkey" FOREIGN KEY ("bookingItemUnitId") REFERENCES "BookingItemUnit"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MaintenanceTask" ADD CONSTRAINT "MaintenanceTask_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "CostumeUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DamageReport" ADD CONSTRAINT "DamageReport_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "CostumeUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DamageReport" ADD CONSTRAINT "DamageReport_inspectionId_fkey" FOREIGN KEY ("inspectionId") REFERENCES "ReturnInspection"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingItem" ADD CONSTRAINT "BookingItem_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingItem" ADD CONSTRAINT "BookingItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingItem" ADD CONSTRAINT "BookingItem_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingItemUnit" ADD CONSTRAINT "BookingItemUnit_bookingItemId_fkey" FOREIGN KEY ("bookingItemId") REFERENCES "BookingItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingItemUnit" ADD CONSTRAINT "BookingItemUnit_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "CostumeUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingStatusHistory" ADD CONSTRAINT "BookingStatusHistory_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "CostumeUnit"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_reversesEntryId_fkey" FOREIGN KEY ("reversesEntryId") REFERENCES "LedgerEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Delivery" ADD CONSTRAINT "Delivery_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NovaPoshtaWaybill" ADD CONSTRAINT "NovaPoshtaWaybill_deliveryId_fkey" FOREIGN KEY ("deliveryId") REFERENCES "Delivery"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReturnInspection" ADD CONSTRAINT "ReturnInspection_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReturnInspection" ADD CONSTRAINT "ReturnInspection_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "CostumeUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductPhoto" ADD CONSTRAINT "ProductPhoto_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductPhoto" ADD CONSTRAINT "ProductPhoto_originalAssetId_fkey" FOREIGN KEY ("originalAssetId") REFERENCES "MediaAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductPhoto" ADD CONSTRAINT "ProductPhoto_processedAssetId_fkey" FOREIGN KEY ("processedAssetId") REFERENCES "MediaAsset"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitPhoto" ADD CONSTRAINT "UnitPhoto_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "CostumeUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitPhoto" ADD CONSTRAINT "UnitPhoto_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "MediaAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitPhoto" ADD CONSTRAINT "UnitPhoto_inspectionId_fkey" FOREIGN KEY ("inspectionId") REFERENCES "ReturnInspection"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_staffUserId_fkey" FOREIGN KEY ("staffUserId") REFERENCES "StaffUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ───────────────────────── Hand-written constraints (not expressible in Prisma) ─────────────────────────

-- Core guarantee: one physical unit can never have two overlapping active occupancies
-- (bookings incl. buffers, manual blocks). Enforced by PostgreSQL even if code is wrong.
ALTER TABLE "UnitAllocation"
  ADD CONSTRAINT "UnitAllocation_no_overlap"
  EXCLUDE USING gist ("unitId" WITH =, "period" WITH &&) WHERE ("active");

ALTER TABLE "UnitAllocation"
  ADD CONSTRAINT "UnitAllocation_valid_range" CHECK ("endsAt" IS NULL OR "endsAt" > "startsAt"),
  ADD CONSTRAINT "UnitAllocation_booking_link" CHECK (("kind" = 'BOOKING') = ("bookingItemUnitId" IS NOT NULL));

-- At most one active allocation per booked unit slot.
CREATE UNIQUE INDEX "UnitAllocation_active_booking_slot"
  ON "UnitAllocation" ("bookingItemUnitId") WHERE ("active" AND "bookingItemUnitId" IS NOT NULL);

ALTER TABLE "Booking"
  ADD CONSTRAINT "Booking_dates" CHECK ("endDate" >= "startDate"),
  ADD CONSTRAINT "Booking_times" CHECK ("pickupAt" IS NULL OR "returnAt" IS NULL OR "returnAt" > "pickupAt"),
  ADD CONSTRAINT "Booking_amounts" CHECK (
    "rentAmount" >= 0 AND "discountAmount" >= 0 AND "feesAmount" >= 0 AND
    ("deliveryAmount" IS NULL OR "deliveryAmount" >= 0) AND "depositAmount" >= 0 AND "totalDue" >= 0 AND
    "billableDays" >= 1);

ALTER TABLE "BookingItem" ADD CONSTRAINT "BookingItem_quantity" CHECK ("quantity" >= 1);

ALTER TABLE "LedgerEntry"
  ADD CONSTRAINT "LedgerEntry_amount_sign" CHECK (
    ("type" = 'CHARGE_ADJUSTMENT' AND "amount" <> 0) OR ("type" <> 'CHARGE_ADJUSTMENT' AND "amount" > 0)),
  ADD CONSTRAINT "LedgerEntry_reversal_link" CHECK (("type" = 'REVERSAL') = ("reversesEntryId" IS NOT NULL));

ALTER TABLE "Product"
  ADD CONSTRAINT "Product_prices" CHECK ("dayPrice" >= 0 AND "deposit" >= 0 AND ("extraDayPrice" IS NULL OR "extraDayPrice" >= 0)),
  ADD CONSTRAINT "Product_days" CHECK (("minDays" IS NULL OR "minDays" >= 1) AND ("maxDays" IS NULL OR "maxDays" >= COALESCE("minDays", 1)));

-- Only one active waybill per delivery and direction.
CREATE UNIQUE INDEX "NovaPoshtaWaybill_active_direction"
  ON "NovaPoshtaWaybill" ("deliveryId", "direction") WHERE ("isActive");

-- Only one cover photo per product.
CREATE UNIQUE INDEX "ProductPhoto_single_cover" ON "ProductPhoto" ("productId") WHERE ("isCover");

-- Append-only history tables: financial journal, status history, audit log.
CREATE FUNCTION prevent_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "LedgerEntry_append_only" BEFORE UPDATE OR DELETE ON "LedgerEntry"
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER "BookingStatusHistory_append_only" BEFORE UPDATE OR DELETE ON "BookingStatusHistory"
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER "UnitStateHistory_append_only" BEFORE UPDATE OR DELETE ON "UnitStateHistory"
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER "AuditLog_append_only" BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
