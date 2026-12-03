import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  MessageEvent,
  NotFoundException,
  OnModuleDestroy,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import bcrypt from "bcrypt";
import { Observable, Subject, Subscription } from "rxjs";
import { Prisma } from "../../generated/prisma/client";
import {
  DevicePushApp,
  CustomerProblemReportStatus,
  ReservationStatus,
  ReservationTimeChangeRequestStatus,
  ReservationType,
  SpaceLayoutStatus,
  UserRole,
  VenueDocumentStatus,
  VenueRefundRequestStatus,
} from "../../generated/prisma/enums";
import { DeviceTokensService } from "../device-tokens/device-tokens.service";
import { EmailService } from "../email/email.service";
import { PaymentsService } from "../payments/payments.service";
import { PrismaService } from "../prisma/prisma.service";
import { VenueLiveSyncEventsService } from "../realtime/venue-live-sync-events.service";
import { isEnglishCustomer } from "../shared/customer-language";
import { CreateReservationDto } from "./dto/create-reservation.dto";
import { CreateReservationTimeChangeRequestDto } from "./dto/create-reservation-time-change-request.dto";
import { DeclineReservationDto } from "./dto/decline-reservation.dto";
import { ReservationAvailabilityQueryDto } from "./dto/reservation-availability-query.dto";
import { ReservationUnavailableSlotsQueryDto } from "./dto/reservation-unavailable-slots-query.dto";
import { UpdateReservationStatusDto } from "./dto/update-reservation-status.dto";
import { UpdateVenueLiveStatusDto } from "./dto/update-venue-live-status.dto";
import { UpdateVenueReservationSettingsDto } from "./dto/update-venue-reservation-settings.dto";
import { VenueReservationsQueryDto } from "./dto/venue-reservations-query.dto";

type ReservableTable = {
  tableId: string;
  tableLabel: string;
  roomLabel: string;
  chinChinTier: ChinChinTier;
  minPartySize: number;
  maxPartySize: number;
  isVipLike: boolean;
  reservable: boolean;
};

type ApprovedLiveSelectionRoom = {
  roomLabel: string;
  isTemporarySpace: boolean;
  tableCount: number;
  approvedChinChinTableIds: Set<string>;
};

type ReservationSlot = {
  startAt: Date;
  endAt: Date;
  checkInOpensAt: Date;
  checkInClosesAt: Date;
  arrivalDeadlineAt: Date;
};

type CustomerTrustStatus = "RISKY" | "NEW" | "RELIABLE";

type CustomerTrustSummary = {
  status: CustomerTrustStatus;
  label: string;
  reasons: string[];
  confirmedReservationCount: number;
  cancellationsLast7Days: number;
  reservationAttemptsToday: number;
  requestWithdrawalsToday: number;
};

function customerFacingTableLabel(value?: string | null): string {
  const label = value?.trim() || "Chin-Chin stol";
  return label.replace(/^table\s+/i, "Stol ");
}

const AUTO_DECLINE_TABLE_TAKEN_NOTE = "__CHIN_CHIN_TABLE_TAKEN__";

type VenueReservationState = {
  id: string;
  isLive: boolean;
  isChinChinPanelListed: boolean;
  latitude: number | null;
  longitude: number | null;
  venueType: string;
  advanceChinChinTableIds: string[];
  liveChinChinTableIds: string[];
  manualLiveBoost: boolean;
  livePricingBoost: ConfiguredLivePricingPackage;
  liveStartedAt: Date | null;
  reservationWindowStartMinutes: number;
  reservationWindowEndMinutes: number;
  liveReservationWindowStartMinutes: number;
  liveReservationWindowEndMinutes: number;
};

type ReservationWithVenue = Prisma.ReservationGetPayload<{
  include: { venue: true };
}>;

type ReservationWithVenueRefundRequests = ReservationWithVenue & {
  customerInvoices?: CustomerInvoiceSummary[];
  refundRequests?: {
    id: string;
    status: VenueRefundRequestStatus;
    resolutionAmountCents: number | null;
    resolutionCurrency: string | null;
    resolvedAt: Date | null;
  }[];
  customerProblemReports?: {
    id: string;
    status: CustomerProblemReportStatus;
    resolutionAmountCents: number | null;
    resolutionCurrency: string | null;
    resolvedAt: Date | null;
    updatedAt: Date;
  }[];
  timeChangeRequests?: ReservationTimeChangeRequestSummary[];
};

type CustomerInvoiceSummary = {
  id: string;
  invoiceNumber: string;
  status: string;
  documentTitle: string;
  amountCents: number;
  refundedCents: number;
  currency: string;
  pdfUrl: string | null;
  issuedAt: Date;
  emailedAt: Date | null;
  refundedAt: Date | null;
};

type ReservationTimeChangeRequestSummary = {
  id: string;
  status: ReservationTimeChangeRequestStatus;
  requestedStartAt: Date;
  requestedEndAt: Date;
  requestedCheckInOpensAt: Date | null;
  requestedCheckInClosesAt: Date | null;
  requestedArrivalDeadlineAt: Date | null;
  acceptedAt: Date | null;
  declinedAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type LivePricingBoost =
  | "DEFAULT"
  | "STRONG_DAY"
  | "EVENT"
  | "PREMIUM_STRONG_DAY"
  | "PREMIUM_EVENT";
type ChinChinTier = "STANDARD" | "LARGE" | "VIP";
type ConfiguredLivePricingPackage = "DEFAULT" | "PREMIUM";
type PanelLiveEvent = {
  day: string;
};

const STANDARD_ADVANCE_STANDARD_PRICE_CENTS = 300;
const STANDARD_ADVANCE_LARGE_PRICE_CENTS = 400;
const STANDARD_ADVANCE_VIP_PRICE_CENTS = 600;
const CUSTOMER_MAX_DAILY_RESERVATION_ATTEMPTS = 8;
const CUSTOMER_MAX_DAILY_REQUEST_WITHDRAWALS = 8;
const CUSTOMER_MAX_WEEKLY_CANCELLATIONS = 3;
const CUSTOMER_MAX_MONTHLY_CANCELLATIONS = 7;
const CUSTOMER_MAX_TIME_CHANGE_REQUESTS_PER_SHORT_WINDOW = 3;
const CUSTOMER_TIME_CHANGE_SHORT_WINDOW_MS = 10 * 60 * 1000;
const CUSTOMER_MAX_TIME_CHANGE_REQUESTS_PER_HOUR = 5;
const CUSTOMER_TIME_CHANGE_COOLDOWN_MS = 60 * 60 * 1000;
const CUSTOMER_RELIABLE_CONFIRMED_RESERVATION_COUNT = 3;
const CUSTOMER_RISKY_WEEKLY_CANCELLATION_COUNT = 3;
const CUSTOMER_ADMIN_BLOCK_DURATION_HOURS = 24;
const CUSTOMER_TRUST_CONFIRMED_STATUSES = new Set<ReservationStatus>([
  ReservationStatus.CONFIRMED,
  ReservationStatus.RESERVED,
  ReservationStatus.CHECK_IN_PENDING,
  ReservationStatus.CHECKED_IN,
  ReservationStatus.SEATED,
  ReservationStatus.COMPLETED,
]);
const ADVANCE_TIME_CHANGE_ELIGIBLE_STATUSES: ReservationStatus[] = [
  ReservationStatus.CONFIRMED,
  ReservationStatus.RESERVED,
  ReservationStatus.CHECK_IN_PENDING,
];
const NIGHT_CAFFE_LIVE_PRICING_BOOSTS: Record<
  LivePricingBoost,
  { standardCents: number; largeCents: number; vipCents: number }
> = {
  DEFAULT: { standardCents: 300, largeCents: 400, vipCents: 600 },
  STRONG_DAY: { standardCents: 1000, largeCents: 1500, vipCents: 2000 },
  EVENT: { standardCents: 1000, largeCents: 1500, vipCents: 2000 },
  PREMIUM_STRONG_DAY: { standardCents: 1000, largeCents: 1500, vipCents: 2000 },
  PREMIUM_EVENT: { standardCents: 1000, largeCents: 1500, vipCents: 2000 },
};
const CLUB_LIVE_PRICING_BOOSTS: Record<
  LivePricingBoost,
  { standardCents: number; largeCents: number; vipCents: number }
> = {
  DEFAULT: { standardCents: 300, largeCents: 400, vipCents: 600 },
  STRONG_DAY: { standardCents: 1000, largeCents: 1500, vipCents: 2000 },
  EVENT: { standardCents: 1000, largeCents: 1500, vipCents: 2000 },
  PREMIUM_STRONG_DAY: { standardCents: 1000, largeCents: 1500, vipCents: 2000 },
  PREMIUM_EVENT: { standardCents: 1000, largeCents: 1500, vipCents: 2000 },
};
const LARGE_TABLE_MIN_CAPACITY = 6;
const MIN_PUBLIC_SELECTION_ALLOWED_RATIO = 0.3;
const DEFAULT_LIVE_RESERVATION_RADIUS_METERS = 10000;
const LIVE_START_WINDOW_START_MINUTES = 18 * 60;
const LIVE_START_WINDOW_END_MINUTES = 26 * 60;
const LIVE_END_GRACE_MINUTES = 0;
const LIVE_CUSTOMER_NEARBY_BEFORE_MINUTES = 15;
const LIVE_CUSTOMER_NEARBY_AFTER_MINUTES = 10;
const LIVE_CUSTOMER_NEARBY_RADIUS_METERS = 50;
const ARRIVAL_GRACE_MINUTES = 15;
const VENUE_CONFIRMATION_WINDOW_SECONDS = 60;
const ADVANCE_CUSTOMER_CHECK_IN_OPENS_BEFORE_MINUTES = 4 * 60;
const ADVANCE_CUSTOMER_CHECK_IN_WINDOW_MINUTES = 60;
const ADVANCE_CUSTOMER_CHECK_IN_FINAL_REMINDER_BEFORE_MINUTES = 10;
const MAX_ADVANCE_RESERVATION_DAYS = 7;
const RESERVATION_WINDOW_MIN_START_MINUTES = 12 * 60;
const RESERVATION_WINDOW_MAX_END_MINUTES = 26 * 60;
const DEFAULT_RESERVATION_WINDOW_START_MINUTES = 18 * 60;
const DEFAULT_RESERVATION_WINDOW_END_MINUTES = 22 * 60;
const LAST_RESERVATION_REQUEST_BUFFER_MINUTES = 15;
const ZAGREB_TIME_ZONE = "Europe/Zagreb";
const VENUE_WEEKLY_CANCELLATION_LIMIT = 7;

@Injectable()
export class ReservationsService implements OnModuleDestroy {
  private readonly logger = new Logger(ReservationsService.name);
  private readonly venueLiveSyncSubjects = new Map<
    string,
    Subject<MessageEvent>
  >();
  private readonly externalLiveSyncSubscription: Subscription;

  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentsService: PaymentsService,
    private readonly deviceTokensService: DeviceTokensService,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
    venueLiveSyncEvents: VenueLiveSyncEventsService,
  ) {
    this.externalLiveSyncSubscription = venueLiveSyncEvents.triggers$.subscribe(
      ({ venueId, reason }) => {
        void this.emitVenueLiveSync(venueId, reason);
      },
    );
  }

  private get liveReservationRadiusMeters(): number | null {
    const configured = this.configService
      .get<string>("LIVE_RESERVATION_RADIUS_METERS")
      ?.trim()
      .toUpperCase();

    if (configured === "0" || configured === "UNLIMITED") {
      return null;
    }

    const parsed = Number(configured);
    return Number.isFinite(parsed) && parsed > 0
      ? parsed
      : DEFAULT_LIVE_RESERVATION_RADIUS_METERS;
  }

  onModuleDestroy() {
    this.externalLiveSyncSubscription.unsubscribe();
  }

  async runScheduledReservationCleanup() {
    const now = new Date();
    const latestRelevantAdvanceStart = new Date(
      now.getTime() +
        ADVANCE_CUSTOMER_CHECK_IN_OPENS_BEFORE_MINUTES * 60 * 1000,
    );
    const reservations = await this.prisma.reservation.findMany({
      where: {
        status: {
          in: [
            ReservationStatus.CONFIRMED,
            ReservationStatus.RESERVED,
            ReservationStatus.CHECK_IN_PENDING,
            ReservationStatus.PENDING_VENUE_CONFIRMATION,
            ReservationStatus.CHECKED_IN,
            ReservationStatus.SEATED,
          ],
        },
        OR: [
          { confirmationExpiresAt: { lt: now } },
          { arrivalDeadlineAt: { lt: now } },
          { timeSlotEnd: { lt: now } },
          {
            type: ReservationType.ADVANCE,
            timeSlotStart: { lte: latestRelevantAdvanceStart },
          },
        ],
      },
      select: { venueId: true },
      distinct: ["venueId"],
      take: 100,
    });

    const liveVenues = await this.prisma.venue.findMany({
      where: { isLive: true },
      select: { id: true },
      take: 100,
    });

    const venueIds = Array.from(
      new Set([
        ...reservations.map((reservation) => reservation.venueId),
        ...liveVenues.map((venue) => venue.id),
      ]),
    );

    if (!venueIds.length) {
      return 0;
    }

    const autoDisableResults = await Promise.all(
      venueIds.map((venueId) => this.releaseExpiredReservationLocks(venueId)),
    );
    return (
      reservations.length +
      autoDisableResults.filter((result): result is string => Boolean(result))
        .length
    );
  }

  async getVenueAvailability(
    venueId: string,
    query: ReservationAvailabilityQueryDto,
  ) {
    const venue = await this.getVenueReservationState(venueId);
    const slot = this.parseSlot(query.startAt, query.endAt, venue);
    const reservationType = this.resolveReservationType(
      venue,
      query.type,
      slot.startAt,
    );
    this.assertAdvanceReservationHorizon(reservationType, slot.startAt);
    const liveDistanceMeters = this.validateReservationRuleContext(
      venue,
      reservationType,
      query.userLatitude,
      query.userLongitude,
    );
    const effectiveLivePricingBoost =
      await this.getEffectiveLivePricingBoostForSlot(
        venueId,
        reservationType,
        slot.startAt,
        this.effectiveConfiguredLivePricingPackage(venue),
        venue.manualLiveBoost,
      );
    await this.releaseExpiredReservationLocks(venueId);
    const tables = await this.filterTablesForReservationType(
      await this.getApprovedChinChinTables(venueId),
      venue,
      reservationType,
      slot.startAt,
    );
    const blockingReservations = await this.findBlockingReservations(
      venueId,
      slot.startAt,
      slot.endAt,
    );
    const blockedTableKeys = new Set(
      blockingReservations.flatMap((reservation) =>
        this.tableIdentityKeys(
          reservation.tableId,
          reservation.tableLabel,
          reservation.roomLabel,
        ),
      ),
    );

    return {
      venueId,
      type: reservationType,
      startAt: slot.startAt.toISOString(),
      endAt: slot.endAt.toISOString(),
      checkInOpensAt: slot.checkInOpensAt.toISOString(),
      checkInClosesAt: slot.checkInClosesAt.toISOString(),
      arrivalDeadlineAt: slot.arrivalDeadlineAt.toISOString(),
      partySize: query.partySize,
      liveRadiusMeters:
        reservationType === "LIVE" ? this.liveReservationRadiusMeters : null,
      distanceMeters: liveDistanceMeters,
      livePricingBoost:
        reservationType === "LIVE" ? effectiveLivePricingBoost : null,
      livePrices:
        reservationType === "LIVE"
          ? this.livePricingForBoost(effectiveLivePricingBoost, venue.venueType)
          : null,
      tables: tables.map((table) => {
        const reserved = this.isTableReservedByKeys(table, blockedTableKeys);
        return {
          ...table,
          priceCents: this.calculateFeeCents(
            reservationType,
            table,
            effectiveLivePricingBoost,
            venue.venueType,
          ),
          livePricingBoost:
            reservationType === "LIVE" ? effectiveLivePricingBoost : null,
          currency: "EUR",
          available:
            table.reservable &&
            query.partySize >= table.minPartySize &&
            query.partySize <= table.maxPartySize &&
            !reserved,
          unavailableReason: this.unavailableReason(
            table,
            query.partySize,
            reserved,
          ),
        };
      }),
    };
  }

  async getVenueUnavailableSlots(
    venueId: string,
    query: ReservationUnavailableSlotsQueryDto,
  ) {
    const venue = await this.getVenueReservationState(venueId);
    const date = this.parseLocalDateKey(query.date);
    const latestReservationStartMinutes =
      venue.reservationWindowEndMinutes -
      LAST_RESERVATION_REQUEST_BUFFER_MINUTES;
    const tables = await this.filterTablesForReservationType(
      await this.getApprovedChinChinTables(venueId),
      venue,
      query.type,
      this.zagrebDateTimeToUtc(date.year, date.month, date.day, 12, 0),
    );
    const table = tables.find((item) => item.tableId === query.tableId);

    if (!table) {
      throw new BadRequestException(
        "Odabrani stol nije odobren Chin-Chin stol.",
      );
    }

    const unavailableMinutes: number[] = [];
    for (
      let minutes = venue.reservationWindowStartMinutes;
      minutes <= latestReservationStartMinutes;
      minutes += 15
    ) {
      const startAt = this.zagrebDateTimeToUtc(
        date.year,
        date.month,
        date.day,
        Math.floor(minutes / 60),
        minutes % 60,
      );
      const endAt = new Date(startAt.getTime() + 90 * 60 * 1000);
      const blocked = await this.findBlockingReservations(
        venueId,
        startAt,
        endAt,
        {
          tableId: table.tableId,
          tableLabel: table.tableLabel,
          roomLabel: table.roomLabel,
        },
        query.excludeReservationId,
      );
      if (blocked.length) {
        unavailableMinutes.push(minutes);
      }
    }

    return {
      venueId,
      tableId: table.tableId,
      date: query.date,
      unavailableMinutes,
      generatedAt: new Date(),
    };
  }

  async createReservation(
    venueId: string,
    dto: CreateReservationDto,
    options?: { customerId?: string },
  ) {
    const venue = await this.getVenueReservationState(venueId);
    const slot = this.parseSlot(dto.startAt, dto.endAt, venue);
    const reservationType = this.resolveReservationType(
      venue,
      dto.type,
      slot.startAt,
    );
    this.assertAdvanceReservationHorizon(reservationType, slot.startAt);
    const liveDistanceMeters = this.validateReservationRuleContext(
      venue,
      reservationType,
      dto.userLatitude,
      dto.userLongitude,
    );
    const effectiveLivePricingBoost =
      await this.getEffectiveLivePricingBoostForSlot(
        venueId,
        reservationType,
        slot.startAt,
        this.effectiveConfiguredLivePricingPackage(venue),
        venue.manualLiveBoost,
      );
    await this.releaseExpiredReservationLocks(venueId);
    const tables = await this.filterTablesForReservationType(
      await this.getApprovedChinChinTables(venueId),
      venue,
      reservationType,
      slot.startAt,
    );
    const table = tables.find((item) => item.tableId === dto.tableId);

    if (!table) {
      throw new BadRequestException(
        "Odabrani stol nije odobren Chin-Chin stol.",
      );
    }

    if (!table.reservable) {
      throw new BadRequestException(
        "Odabrani stol nije dostupan za rezervaciju.",
      );
    }

    if (
      dto.partySize < table.minPartySize ||
      dto.partySize > table.maxPartySize
    ) {
      throw new BadRequestException(
        "Party size does not match table capacity.",
      );
    }

    const blockingReservations = await this.findBlockingReservations(
      venueId,
      slot.startAt,
      slot.endAt,
      {
        tableId: dto.tableId,
        tableLabel: table.tableLabel,
        roomLabel: table.roomLabel,
      },
    );

    if (blockingReservations.length) {
      throw new ConflictException(
        "Odabrani stol je već rezerviran za ovaj termin.",
      );
    }

    await this.assertSingleActiveCustomerReservationPerDay(
      dto,
      slot.startAt,
      options?.customerId,
    );

    const preferredDrinks = this.normalizeReservationPreferredDrinks(dto);
    const firstPreferredDrink = preferredDrinks[0];

    const reservation = await this.prisma.reservation.create({
      data: {
        venueId,
        customerId: options?.customerId,
        tableId: table.tableId,
        tableLabel: table.tableLabel,
        roomLabel: table.roomLabel,
        type: reservationType as ReservationType,
        status: ReservationStatus.REQUESTED,
        partySize: dto.partySize,
        timeSlotStart: slot.startAt,
        timeSlotEnd: slot.endAt,
        checkInOpensAt: slot.checkInOpensAt,
        checkInClosesAt: slot.checkInClosesAt,
        arrivalDeadlineAt: slot.arrivalDeadlineAt,
        confirmationExpiresAt: null,
        feeCents: this.calculateFeeCents(
          reservationType,
          table,
          effectiveLivePricingBoost,
          venue.venueType,
        ),
        refundCents: 0,
        currency: "EUR",
        userLatitude: dto.userLatitude,
        userLongitude: dto.userLongitude,
        distanceMeters: liveDistanceMeters,
        customerName: dto.customerName?.trim(),
        customerEmail: dto.customerEmail?.trim().toLowerCase(),
        customerPhone: dto.customerPhone?.trim(),
        preferredDrinkName:
          firstPreferredDrink?.name ?? dto.preferredDrinkName?.trim(),
        preferredDrinkSizeLabel:
          firstPreferredDrink?.sizeLabel ?? dto.preferredDrinkSizeLabel?.trim(),
        preferredDrinkPriceLabel:
          firstPreferredDrink?.priceLabel ??
          dto.preferredDrinkPriceLabel?.trim(),
        preferredDrinks: preferredDrinks.length
          ? (preferredDrinks as Prisma.InputJsonValue)
          : undefined,
        notes: dto.notes?.trim(),
      },
      include: { venue: true },
    });

    void this.emitVenueLiveSync(venueId, "reservation_created");

    return this.serializeReservation(reservation);
  }

  async createCustomerReservation(
    customerId: string,
    venueId: string,
    dto: CreateReservationDto,
  ) {
    const customer = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phoneNumber: true,
        customerBlockedAt: true,
        customerBlockedReason: true,
        role: true,
      },
    });

    if (!customer) {
      throw new BadRequestException("Customer account was not found.");
    }
    if (customer.role !== UserRole.CUSTOMER) {
      throw new BadRequestException(
        "Only customer accounts can reserve tables.",
      );
    }
    if (this.isCustomerAdminBlockActive(customer.customerBlockedAt)) {
      throw new BadRequestException("CUSTOMER_RESERVATION_BLOCKED");
    }

    await this.assertCustomerReservationRateLimits(customerId);

    const now = new Date();
    const activeReservationCount = await this.prisma.reservation.count({
      where: {
        customerId,
        timeSlotEnd: { gt: now },
        refundCents: 0,
        payments: {
          none: {
            refundedCents: { gt: 0 },
          },
        },
        status: {
          in: [
            ReservationStatus.REQUESTED,
            ReservationStatus.PENDING_VENUE_CONFIRMATION,
            ReservationStatus.CONFIRMED,
            ReservationStatus.RESERVED,
            ReservationStatus.CHECK_IN_PENDING,
            ReservationStatus.CHECKED_IN,
            ReservationStatus.SEATED,
          ],
        },
      },
    });
    if (activeReservationCount >= 2) {
      throw new BadRequestException("CUSTOMER_WEEKLY_RESERVATION_LIMIT");
    }

    return this.createReservation(
      venueId,
      {
        ...dto,
        customerName: `${customer.firstName} ${customer.lastName}`.trim(),
        customerEmail: customer.email,
        customerPhone: customer.phoneNumber ?? dto.customerPhone,
      },
      { customerId },
    );
  }

  async createCustomerReservationTimeChangeRequest(
    customerId: string,
    reservationId: string,
    dto: CreateReservationTimeChangeRequestDto,
  ) {
    const reservation = await this.prisma.reservation.findFirst({
      where: { id: reservationId, customerId },
      include: {
        venue: true,
        timeChangeRequests: {
          where: { status: ReservationTimeChangeRequestStatus.PENDING },
          take: 1,
        },
      },
    });

    if (!reservation) {
      throw new NotFoundException("Rezervacija nije pronađena.");
    }

    if (reservation.type !== ReservationType.ADVANCE) {
      throw new BadRequestException(
        "Promjena termina dostupna je samo za rezervacije unaprijed.",
      );
    }

    if (!ADVANCE_TIME_CHANGE_ELIGIBLE_STATUSES.includes(reservation.status)) {
      throw new BadRequestException(
        "Termin se može promijeniti samo za potvrđenu rezervaciju.",
      );
    }

    if (reservation.customerCheckedInAt || reservation.checkedInAt) {
      throw new BadRequestException(
        "Termin nije moguće promijeniti nakon potvrde dolaska.",
      );
    }

    const now = new Date();
    const checkInOpensAt =
      this.effectiveCustomerCheckInWindow(reservation).opensAt;
    if (now.getTime() >= checkInOpensAt.getTime()) {
      throw new BadRequestException(
        "Termin nije moguće promijeniti nakon otvaranja potvrde dolaska.",
      );
    }

    if (reservation.timeChangeRequests.length > 0) {
      throw new ConflictException(
        "Zahtjev za promjenu termina već čeka potvrdu kafića.",
      );
    }

    await this.assertCustomerTimeChangeRequestRateLimits(
      customerId,
      reservation.id,
    );

    const venue = await this.getVenueReservationState(reservation.venueId);
    const requestedStartAt = dto.requestedStartAt;
    const requestedEndAt =
      dto.requestedEndAt ??
      new Date(
        new Date(dto.requestedStartAt).getTime() +
          (reservation.timeSlotEnd.getTime() -
            reservation.timeSlotStart.getTime()),
      ).toISOString();
    const slot = this.parseSlot(requestedStartAt, requestedEndAt, venue);
    this.assertAdvanceReservationHorizon("ADVANCE", slot.startAt);

    if (
      Math.abs(slot.startAt.getTime() - reservation.timeSlotStart.getTime()) <
        60 * 1000 &&
      Math.abs(slot.endAt.getTime() - reservation.timeSlotEnd.getTime()) <
        60 * 1000
    ) {
      throw new BadRequestException("Odaberite novi termin rezervacije.");
    }

    const blockers = await this.findBlockingReservations(
      reservation.venueId,
      slot.startAt,
      slot.endAt,
      {
        tableId: reservation.tableId,
        tableLabel: reservation.tableLabel,
        roomLabel: reservation.roomLabel,
      },
      reservation.id,
    );
    if (blockers.length > 0) {
      throw new ConflictException(
        "Odabrani stol je već rezerviran za novi termin.",
      );
    }

    const request = await this.prisma.reservationTimeChangeRequest.create({
      data: {
        reservationId: reservation.id,
        venueId: reservation.venueId,
        customerId,
        requestedStartAt: slot.startAt,
        requestedEndAt: slot.endAt,
        requestedCheckInOpensAt: slot.checkInOpensAt,
        requestedCheckInClosesAt: slot.checkInClosesAt,
        requestedArrivalDeadlineAt: slot.arrivalDeadlineAt,
      },
    });

    await this.notifyVenueOwner(reservation, {
      title: "Zahtjev za promjenu termina",
      body: `${reservation.customerName ?? "Chin-Chin gost"} želi promijeniti termin za ${customerFacingTableLabel(reservation.tableLabel)}.`,
      type: "advance_reservation_time_change_request",
    });

    void this.emitVenueLiveSync(reservation.venueId, "reservation_time_change");

    return {
      pendingTimeChangeRequest:
        this.serializeReservationTimeChangeRequest(request),
    };
  }

  async acceptReservationTimeChangeRequest(requestId: string) {
    const request = await this.prisma.reservationTimeChangeRequest.findUnique({
      where: { id: requestId },
      include: { reservation: { include: { venue: true } } },
    });

    if (!request) {
      throw new NotFoundException("Zahtjev za promjenu termina nije pronađen.");
    }
    if (request.status !== ReservationTimeChangeRequestStatus.PENDING) {
      throw new BadRequestException(
        "Zahtjev za promjenu termina više nije aktivan.",
      );
    }

    const reservation = request.reservation;
    if (reservation.type !== ReservationType.ADVANCE) {
      throw new BadRequestException(
        "Promjena termina dostupna je samo za rezervacije unaprijed.",
      );
    }
    if (!ADVANCE_TIME_CHANGE_ELIGIBLE_STATUSES.includes(reservation.status)) {
      throw new BadRequestException("Rezervacija više nije aktivna.");
    }

    const blockers = await this.findBlockingReservations(
      reservation.venueId,
      request.requestedStartAt,
      request.requestedEndAt,
      {
        tableId: reservation.tableId,
        tableLabel: reservation.tableLabel,
        roomLabel: reservation.roomLabel,
      },
      reservation.id,
    );
    if (blockers.length > 0) {
      throw new ConflictException(
        "Odabrani stol je već rezerviran za novi termin.",
      );
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.reservationTimeChangeRequest.update({
        where: { id: request.id },
        data: {
          status: ReservationTimeChangeRequestStatus.ACCEPTED,
          acceptedAt: now,
        },
      });
      await tx.reservationTimeChangeRequest.updateMany({
        where: {
          reservationId: reservation.id,
          status: ReservationTimeChangeRequestStatus.PENDING,
          id: { not: request.id },
        },
        data: {
          status: ReservationTimeChangeRequestStatus.CANCELLED,
          cancelledAt: now,
        },
      });
      return tx.reservation.update({
        where: { id: reservation.id },
        data: {
          timeSlotStart: request.requestedStartAt,
          timeSlotEnd: request.requestedEndAt,
          checkInOpensAt: request.requestedCheckInOpensAt,
          checkInClosesAt: request.requestedCheckInClosesAt,
          checkInReminderSentAt: null,
          checkInFinalReminderSentAt: null,
          arrivalDeadlineAt: request.requestedArrivalDeadlineAt,
        },
        include: {
          venue: true,
          timeChangeRequests: {
            where: { status: ReservationTimeChangeRequestStatus.PENDING },
            orderBy: { createdAt: "desc" },
            take: 1,
          },
        },
      });
    });

    await this.notifyCustomer(updated, {
      title: "Novi termin je prihvaćen",
      body: `${updated.venue.name} je prihvatio novi termin rezervacije za ${customerFacingTableLabel(updated.tableLabel)}.`,
      type: "reservation_time_change_accepted",
    });
    await this.notifyDueCustomerCheckInReminders(updated.venueId);

    void this.emitVenueLiveSync(updated.venueId, "reservation_time_changed");

    return this.serializeReservation(updated);
  }

  async declineReservationTimeChangeRequest(requestId: string) {
    const request = await this.prisma.reservationTimeChangeRequest.findUnique({
      where: { id: requestId },
      include: { reservation: { include: { venue: true } } },
    });

    if (!request) {
      throw new NotFoundException("Zahtjev za promjenu termina nije pronađen.");
    }
    if (request.status !== ReservationTimeChangeRequestStatus.PENDING) {
      throw new BadRequestException(
        "Zahtjev za promjenu termina više nije aktivan.",
      );
    }

    const updatedRequest =
      await this.prisma.reservationTimeChangeRequest.update({
        where: { id: request.id },
        data: {
          status: ReservationTimeChangeRequestStatus.DECLINED,
          declinedAt: new Date(),
        },
      });

    await this.notifyCustomer(request.reservation, {
      title: "Promjena termina nije prihvaćena",
      body: `${request.reservation.venue.name} ne može prihvatiti novi termin. Rezervacija ostaje na starom terminu.`,
      type: "reservation_time_change_declined",
    });

    void this.emitVenueLiveSync(
      request.reservation.venueId,
      "reservation_time_change_declined",
    );

    return {
      pendingTimeChangeRequest:
        this.serializeReservationTimeChangeRequest(updatedRequest),
    };
  }

  async listVenueReservations(
    venueId: string,
    query: VenueReservationsQueryDto = {},
  ) {
    await this.releaseExpiredReservationLocks(venueId);

    const from = query.from ? new Date(query.from) : null;
    const to = query.to ? new Date(query.to) : null;
    if (from && Number.isNaN(from.getTime())) {
      throw new BadRequestException("Invalid reservation range start.");
    }
    if (to && Number.isNaN(to.getTime())) {
      throw new BadRequestException("Invalid reservation range end.");
    }
    if (from && to && to.getTime() <= from.getTime()) {
      throw new BadRequestException(
        "Reservation range end must be after its start.",
      );
    }

    const where: Prisma.ReservationWhereInput = { venueId };
    if (from || to) {
      const timeSlotStart: Prisma.DateTimeFilter = {};
      if (from) {
        timeSlotStart.gte = from;
      }
      if (to) {
        timeSlotStart.lt = to;
      }

      where.OR = [
        { status: ReservationStatus.PENDING_VENUE_CONFIRMATION },
        {
          type: ReservationType.ADVANCE,
          timeChangeRequests: {
            some: { status: ReservationTimeChangeRequestStatus.PENDING },
          },
        },
        { timeSlotStart },
      ];
    }

    const reservations = await this.prisma.reservation.findMany({
      where,
      orderBy: { timeSlotStart: "asc" },
      take: query.limit ?? 100,
      include: {
        venue: true,
        timeChangeRequests: {
          where: { status: ReservationTimeChangeRequestStatus.PENDING },
          orderBy: { createdAt: "desc" },
          take: 1,
        },
        customerInvoices: {
          orderBy: { issuedAt: "desc" },
          take: 1,
        },
        refundRequests: {
          where: {
            status: VenueRefundRequestStatus.REFUNDED_BY_CHIN_CHIN,
          },
          orderBy: [{ resolvedAt: "desc" }, { updatedAt: "desc" }],
          take: 1,
        },
        customerProblemReports: {
          orderBy: [{ resolvedAt: "desc" }, { updatedAt: "desc" }],
          take: 1,
        },
      },
    });

    const items = await Promise.all(
      reservations.map((reservation) =>
        this.serializeVenueReservationRequest(reservation),
      ),
    );

    return {
      items,
      from: from?.toISOString() ?? null,
      to: to?.toISOString() ?? null,
      includesPendingRequests: Boolean(from || to),
    };
  }

  async listVenueReservationHistory(
    venueId: string,
    query: VenueReservationsQueryDto = {},
  ) {
    await this.releaseExpiredReservationLocks(venueId);

    const from = query.from ? new Date(query.from) : null;
    const to = query.to ? new Date(query.to) : null;
    if (from && Number.isNaN(from.getTime())) {
      throw new BadRequestException("Invalid reservation history range start.");
    }
    if (to && Number.isNaN(to.getTime())) {
      throw new BadRequestException("Invalid reservation history range end.");
    }
    if (from && to && to.getTime() <= from.getTime()) {
      throw new BadRequestException(
        "Reservation history range end must be after its start.",
      );
    }

    const timeSlotStart: Prisma.DateTimeFilter = {};
    if (from) {
      timeSlotStart.gte = from;
    }
    if (to) {
      timeSlotStart.lt = to;
    }

    const historyStatuses: ReservationStatus[] = [
      ReservationStatus.DECLINED,
      ReservationStatus.EXPIRED,
      ReservationStatus.CANCELLED,
      ReservationStatus.CANCELLED_BY_USER,
      ReservationStatus.COMPLETED,
      ReservationStatus.NO_SHOW,
      ReservationStatus.RELEASED,
    ];

    const historyConditions: Prisma.ReservationWhereInput[] = [
      { timeSlotStart: { lt: new Date() } },
      { status: { in: historyStatuses } },
      { refundCents: { gt: 0 } },
      {
        refundRequests: {
          some: { status: VenueRefundRequestStatus.REFUNDED_BY_CHIN_CHIN },
        },
      },
      { customerProblemReports: { some: {} } },
    ];

    const statusConditions: Record<string, Prisma.ReservationWhereInput> = {
      COMPLETED: { status: ReservationStatus.COMPLETED },
      CANCELLED: {
        status: {
          in: [
            ReservationStatus.CANCELLED,
            ReservationStatus.CANCELLED_BY_USER,
            ReservationStatus.DECLINED,
            ReservationStatus.EXPIRED,
            ReservationStatus.RELEASED,
          ],
        },
      },
      REFUNDED: {
        OR: [
          { refundCents: { gt: 0 } },
          {
            refundRequests: {
              some: { status: VenueRefundRequestStatus.REFUNDED_BY_CHIN_CHIN },
            },
          },
        ],
      },
      NO_SHOW: { status: ReservationStatus.NO_SHOW },
      REPORTED: { customerProblemReports: { some: {} } },
    };
    const statusCondition =
      query.status && query.status !== "ALL"
        ? statusConditions[query.status]
        : null;
    const orderBy =
      query.sort === "OLDEST"
        ? [{ timeSlotStart: "asc" as const }, { createdAt: "asc" as const }]
        : [{ timeSlotStart: "desc" as const }, { createdAt: "desc" as const }];

    const reservations = await this.prisma.reservation.findMany({
      where: {
        venueId,
        AND: [
          { OR: historyConditions },
          ...(from || to ? [{ timeSlotStart }] : []),
          ...(statusCondition ? [statusCondition] : []),
        ],
      },
      orderBy,
      take: Math.min(query.limit ?? 10, 10),
      include: {
        venue: true,
        timeChangeRequests: {
          where: { status: ReservationTimeChangeRequestStatus.PENDING },
          orderBy: { createdAt: "desc" },
          take: 1,
        },
        customerInvoices: {
          orderBy: { issuedAt: "desc" },
          take: 1,
        },
        refundRequests: {
          where: {
            status: VenueRefundRequestStatus.REFUNDED_BY_CHIN_CHIN,
          },
          orderBy: [{ resolvedAt: "desc" }, { updatedAt: "desc" }],
          take: 1,
        },
        customerProblemReports: {
          orderBy: [{ resolvedAt: "desc" }, { updatedAt: "desc" }],
          take: 1,
        },
      },
    });

    const items = await Promise.all(
      reservations.map((reservation) =>
        this.serializeVenueReservationRequest(reservation),
      ),
    );

    return {
      items,
      from: from?.toISOString() ?? null,
      to: to?.toISOString() ?? null,
      limit: Math.min(query.limit ?? 10, 10),
    };
  }

  async listPendingVenueReservationRequests(venueId: string) {
    await this.releaseExpiredReservationLocks(venueId);
    const reservations = await this.prisma.reservation.findMany({
      where: {
        venueId,
        OR: [
          { status: ReservationStatus.PENDING_VENUE_CONFIRMATION },
          {
            type: ReservationType.ADVANCE,
            timeChangeRequests: {
              some: { status: ReservationTimeChangeRequestStatus.PENDING },
            },
          },
        ],
      },
      orderBy: { createdAt: "asc" },
      include: {
        venue: true,
        timeChangeRequests: {
          where: { status: ReservationTimeChangeRequestStatus.PENDING },
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
    });

    const items = await Promise.all(
      reservations.map((reservation) =>
        this.serializeVenueReservationRequest(reservation),
      ),
    );

    return items.sort((left, right) => {
      const leftDate = new Date(
        left.pendingTimeChangeRequest?.createdAt ?? left.createdAt,
      ).getTime();
      const rightDate = new Date(
        right.pendingTimeChangeRequest?.createdAt ?? right.createdAt,
      ).getTime();
      return leftDate - rightDate;
    });
  }

  async listVenueReservedTableIds(
    venueId: string,
    query: VenueReservationsQueryDto = {},
  ) {
    await this.releaseExpiredReservationLocks(venueId);

    const from = query.from ? new Date(query.from) : null;
    const to = query.to ? new Date(query.to) : null;
    if (from && Number.isNaN(from.getTime())) {
      throw new BadRequestException("Invalid reservation range start.");
    }
    if (to && Number.isNaN(to.getTime())) {
      throw new BadRequestException("Invalid reservation range end.");
    }
    if (from && to && to.getTime() <= from.getTime()) {
      throw new BadRequestException(
        "Reservation range end must be after its start.",
      );
    }

    const timeSlotStart: Prisma.DateTimeFilter = {};
    if (from) {
      timeSlotStart.gte = from;
    }
    if (to) {
      timeSlotStart.lt = to;
    }

    const reservations = await this.prisma.reservation.findMany({
      where: {
        venueId,
        status: {
          in: [
            ReservationStatus.PENDING_VENUE_CONFIRMATION,
            ReservationStatus.CONFIRMED,
            ReservationStatus.RESERVED,
            ReservationStatus.CHECK_IN_PENDING,
            ReservationStatus.CHECKED_IN,
            ReservationStatus.SEATED,
          ],
        },
        ...(from || to ? { timeSlotStart } : {}),
      },
      select: {
        id: true,
        tableId: true,
        tableLabel: true,
        customerName: true,
        customerCheckedInAt: true,
        status: true,
        updatedAt: true,
      },
      orderBy: { updatedAt: "desc" },
      take: query.limit ?? 200,
    });

    return {
      reservedTableIds: Array.from(
        new Set(
          reservations
            .map((reservation) => reservation.tableId.trim())
            .filter(Boolean),
        ),
      ),
      items: reservations.map((reservation) => ({
        id: reservation.id,
        tableId: reservation.tableId,
        tableLabel: reservation.tableLabel,
        customerName: reservation.customerName,
        customerCheckedInAt:
          reservation.customerCheckedInAt?.toISOString() ?? null,
        status: reservation.status,
      })),
      updatedAt: reservations[0]?.updatedAt.toISOString() ?? null,
      from: from?.toISOString() ?? null,
      to: to?.toISOString() ?? null,
    };
  }

  streamVenueLiveSync(venueId: string): Observable<MessageEvent> {
    const subject = this.venueLiveSyncSubject(venueId);
    void this.emitVenueLiveSync(venueId, "connected");
    return subject.asObservable();
  }

  async listCustomerReservations(
    customerEmail?: string,
    query: VenueReservationsQueryDto = {},
    options: { historyOnly?: boolean } = {},
  ) {
    const normalizedEmail = customerEmail?.trim().toLowerCase();
    const from = query.from ? new Date(query.from) : null;
    const to = query.to ? new Date(query.to) : null;
    if (from && Number.isNaN(from.getTime())) {
      throw new BadRequestException(
        "Invalid customer reservation range start.",
      );
    }
    if (to && Number.isNaN(to.getTime())) {
      throw new BadRequestException("Invalid customer reservation range end.");
    }
    if (from && to && to.getTime() <= from.getTime()) {
      throw new BadRequestException(
        "Customer reservation range end must be after its start.",
      );
    }

    const timeSlotStart: Prisma.DateTimeFilter = {};
    if (from) {
      timeSlotStart.gte = from;
    }
    if (to) {
      timeSlotStart.lt = to;
    }

    const historyConditions: Prisma.ReservationWhereInput[] = [
      { timeSlotStart: { lt: new Date() } },
      {
        status: {
          in: [
            ReservationStatus.DECLINED,
            ReservationStatus.EXPIRED,
            ReservationStatus.CANCELLED,
            ReservationStatus.CANCELLED_BY_USER,
            ReservationStatus.COMPLETED,
            ReservationStatus.NO_SHOW,
            ReservationStatus.RELEASED,
          ],
        },
      },
      { refundCents: { gt: 0 } },
      {
        refundRequests: {
          some: { status: VenueRefundRequestStatus.REFUNDED_BY_CHIN_CHIN },
        },
      },
      { customerProblemReports: { some: {} } },
    ];
    const filters: Prisma.ReservationWhereInput[] = [];
    if (from || to) {
      filters.push({ timeSlotStart });
    }
    if (options.historyOnly) {
      filters.push({ OR: historyConditions });
    }

    const where: Prisma.ReservationWhereInput = {
      source: "user-app",
      ...(normalizedEmail ? { customerEmail: normalizedEmail } : {}),
      ...(filters.length ? { AND: filters } : {}),
    };
    const orderBy =
      query.sort === "OLDEST"
        ? [{ timeSlotStart: "asc" as const }, { createdAt: "asc" as const }]
        : [{ timeSlotStart: "desc" as const }, { createdAt: "desc" as const }];

    const reservations = await this.prisma.reservation.findMany({
      where,
      orderBy,
      take: Math.min(query.limit ?? 100, 100),
      include: { venue: true },
    });

    const venueIds = Array.from(
      new Set(reservations.map((reservation) => reservation.venueId)),
    );
    await Promise.all(
      venueIds.map((venueId) => this.releaseExpiredReservationLocks(venueId)),
    );

    const refreshedReservations = await this.prisma.reservation.findMany({
      where,
      orderBy,
      take: Math.min(query.limit ?? 100, 100),
      include: {
        venue: true,
        timeChangeRequests: {
          where: { status: ReservationTimeChangeRequestStatus.PENDING },
          orderBy: { createdAt: "desc" },
          take: 1,
        },
        refundRequests: {
          where: {
            status: VenueRefundRequestStatus.REFUNDED_BY_CHIN_CHIN,
          },
          orderBy: [{ resolvedAt: "desc" }, { updatedAt: "desc" }],
          take: 1,
        },
        customerProblemReports: {
          orderBy: [{ resolvedAt: "desc" }, { updatedAt: "desc" }],
          take: 1,
        },
      },
    });

    return {
      items: refreshedReservations.map((reservation) =>
        this.serializeCustomerReservation(reservation),
      ),
    };
  }

  async listCustomerReservationsForUser(
    customerId: string,
    query: VenueReservationsQueryDto = {},
  ) {
    const customer = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: { id: true, email: true, role: true },
    });

    if (!customer) {
      throw new BadRequestException("Customer account was not found.");
    }
    if (customer.role !== UserRole.CUSTOMER) {
      throw new BadRequestException(
        "Only customer accounts can list customer reservations.",
      );
    }

    return this.listCustomerReservations(customer.email, query);
  }

  async listCustomerReservationHistoryForUser(
    customerId: string,
    query: VenueReservationsQueryDto = {},
  ) {
    const customer = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: { id: true, email: true, role: true },
    });

    if (!customer) {
      throw new BadRequestException("Customer account was not found.");
    }
    if (customer.role !== UserRole.CUSTOMER) {
      throw new BadRequestException(
        "Only customer accounts can list customer reservations.",
      );
    }

    return this.listCustomerReservations(customer.email, query, {
      historyOnly: true,
    });
  }

  async listReservationMonitoring(filters?: {
    status?: string;
    venueId?: string;
  }) {
    const status = filters?.status?.trim();
    const venueId = filters?.venueId?.trim();

    const reservations = await this.prisma.reservation.findMany({
      where: {
        ...(status &&
        Object.values(ReservationStatus).includes(status as ReservationStatus)
          ? { status: status as ReservationStatus }
          : {}),
        ...(venueId ? { venueId } : {}),
      },
      orderBy: [{ createdAt: "desc" }],
      take: 250,
      include: { venue: true },
    });

    const venueIds = Array.from(
      new Set(reservations.map((reservation) => reservation.venueId)),
    );
    await Promise.all(
      venueIds.map((id) => this.releaseExpiredReservationLocks(id)),
    );

    const refreshedReservations = await this.prisma.reservation.findMany({
      where: {
        ...(status &&
        Object.values(ReservationStatus).includes(status as ReservationStatus)
          ? { status: status as ReservationStatus }
          : {}),
        ...(venueId ? { venueId } : {}),
      },
      orderBy: [{ createdAt: "desc" }],
      take: 250,
      include: { venue: true },
    });

    return {
      items: refreshedReservations.map((reservation) =>
        this.serializeReservation(reservation),
      ),
      total: refreshedReservations.length,
      generatedAt: new Date(),
    };
  }

  async listVenueAcceptanceStatistics() {
    const sampleLimit = 100;
    const venues = await this.prisma.venue.findMany({
      orderBy: [{ name: "asc" }],
      select: {
        id: true,
        name: true,
        venueType: true,
        reservations: {
          where: {
            OR: [
              { confirmedAt: { not: null } },
              { declinedAt: { not: null } },
              { status: ReservationStatus.EXPIRED },
            ],
          },
          orderBy: [{ updatedAt: "desc" }],
          take: sampleLimit,
          select: {
            status: true,
            confirmedAt: true,
            declinedAt: true,
            updatedAt: true,
          },
        },
      },
    });

    const items = venues.map((venue) => {
      let acceptedCount = 0;
      let declinedCount = 0;
      let expiredCount = 0;

      for (const reservation of venue.reservations) {
        if (reservation.confirmedAt) {
          acceptedCount += 1;
        } else if (
          reservation.declinedAt ||
          reservation.status === ReservationStatus.DECLINED
        ) {
          declinedCount += 1;
        } else if (reservation.status === ReservationStatus.EXPIRED) {
          expiredCount += 1;
        }
      }

      const sampleSize = acceptedCount + declinedCount + expiredCount;

      return {
        venueId: venue.id,
        venueName: venue.name,
        venueType: venue.venueType,
        acceptedCount,
        declinedCount,
        expiredCount,
        sampleSize,
        sampleLimit,
        acceptanceRate:
          sampleSize === 0
            ? null
            : Math.round((acceptedCount / sampleSize) * 1000) / 10,
        lastDecisionAt: venue.reservations[0]?.updatedAt ?? null,
      };
    });

    return {
      items,
      total: items.length,
      sampleLimit,
      generatedAt: new Date(),
    };
  }

  async listAdminCustomerRiskUsers() {
    const now = new Date();
    const thirtyDaysAgo = new Date(now);
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const ninetyDaysAgo = new Date(now);
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

    const customers = await this.prisma.user.findMany({
      where: { role: UserRole.CUSTOMER },
      orderBy: [{ customerBlockedAt: "desc" }, { createdAt: "desc" }],
      take: 500,
      include: {
        reservations: {
          where: { createdAt: { gte: ninetyDaysAgo } },
          select: {
            id: true,
            type: true,
            status: true,
            tableId: true,
            roomLabel: true,
            feeCents: true,
            refundCents: true,
            confirmedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        customerProblemReports: {
          where: { createdAt: { gte: ninetyDaysAgo } },
          select: {
            id: true,
            status: true,
            resolutionAmountCents: true,
            createdAt: true,
          },
        },
        paymentMethods: {
          select: {
            id: true,
            status: true,
            brand: true,
            last4: true,
            createdAt: true,
          },
        },
        paymentRefundEvents: {
          where: { createdAt: { gte: ninetyDaysAgo } },
          select: {
            id: true,
            amountCents: true,
            createdAt: true,
          },
        },
      },
    });

    const items = customers.map((customer) => {
      const todayStart = this.startOfLocalCalendarDay(now);
      const tomorrowStart = new Date(
        todayStart.getTime() + 24 * 60 * 60 * 1000,
      );
      const reservationsLast30 = customer.reservations.filter(
        (reservation) => reservation.createdAt >= thirtyDaysAgo,
      );
      const reservationAttemptsToday = customer.reservations.filter(
        (reservation) =>
          reservation.createdAt >= todayStart &&
          reservation.createdAt < tomorrowStart,
      );
      const activeStatuses = new Set<ReservationStatus>([
        ReservationStatus.REQUESTED,
        ReservationStatus.PENDING_VENUE_CONFIRMATION,
        ReservationStatus.CONFIRMED,
        ReservationStatus.RESERVED,
        ReservationStatus.CHECK_IN_PENDING,
        ReservationStatus.CHECKED_IN,
        ReservationStatus.SEATED,
      ]);
      const activeReservationCount = customer.reservations.filter(
        (reservation) => activeStatuses.has(reservation.status),
      ).length;
      const cancelledByUserLast30 = reservationsLast30.filter(
        (reservation) =>
          reservation.status === ReservationStatus.CANCELLED_BY_USER &&
          reservation.confirmedAt != null,
      ).length;
      const weekAgo = new Date(now);
      weekAgo.setDate(weekAgo.getDate() - 7);
      const confirmedReservationCount = customer.reservations.filter(
        (reservation) =>
          CUSTOMER_TRUST_CONFIRMED_STATUSES.has(reservation.status),
      ).length;
      const cancellationsLast7Days = customer.reservations.filter(
        (reservation) =>
          reservation.status === ReservationStatus.CANCELLED_BY_USER &&
          reservation.confirmedAt != null &&
          reservation.updatedAt >= weekAgo,
      ).length;
      const requestWithdrawalsToday = customer.reservations.filter(
        (reservation) =>
          reservation.status === ReservationStatus.CANCELLED_BY_USER &&
          reservation.confirmedAt == null &&
          reservation.updatedAt >= todayStart &&
          reservation.updatedAt < tomorrowStart,
      ).length;
      const noShowLast90 = customer.reservations.filter(
        (reservation) => reservation.status === ReservationStatus.NO_SHOW,
      ).length;
      const declinedOrExpiredLast30 = reservationsLast30.filter(
        (reservation) =>
          reservation.status === ReservationStatus.DECLINED ||
          reservation.status === ReservationStatus.EXPIRED,
      ).length;
      const refundedReservationCount = customer.reservations.filter(
        (reservation) => reservation.refundCents > 0,
      ).length;
      const refundEventCount = customer.paymentRefundEvents.length;
      const problemReportCount = customer.customerProblemReports.length;
      const paidProblemReportCount = customer.customerProblemReports.filter(
        (report) => (report.resolutionAmountCents ?? 0) > 0,
      ).length;
      const paymentMethodCount = customer.paymentMethods.length;
      const riskReasons: string[] = [];

      if (noShowLast90 > 0) {
        riskReasons.push(`${noShowLast90} no-show u zadnjih 90 dana`);
      }
      if (
        reservationAttemptsToday.length >=
        CUSTOMER_MAX_DAILY_RESERVATION_ATTEMPTS
      ) {
        riskReasons.push(
          `${reservationAttemptsToday.length} pokušaja rezervacije danas`,
        );
      }
      if (requestWithdrawalsToday >= CUSTOMER_MAX_DAILY_REQUEST_WITHDRAWALS) {
        riskReasons.push(`${requestWithdrawalsToday} opoziva zahtjeva danas`);
      }
      if (cancellationsLast7Days >= CUSTOMER_MAX_WEEKLY_CANCELLATIONS) {
        riskReasons.push(
          `${cancellationsLast7Days} korisnička otkazivanja u 7 dana`,
        );
      }
      if (cancelledByUserLast30 >= CUSTOMER_MAX_MONTHLY_CANCELLATIONS) {
        riskReasons.push(
          `${cancelledByUserLast30} korisničkih otkazivanja u 30 dana`,
        );
      }
      if (problemReportCount >= 2) {
        riskReasons.push(`${problemReportCount} prijave problema u 90 dana`);
      }
      if (
        refundedReservationCount + refundEventCount + paidProblemReportCount >=
        2
      ) {
        riskReasons.push("više refundova ili korekcija u 90 dana");
      }
      if (paymentMethodCount >= 3) {
        riskReasons.push(`${paymentMethodCount} spremljene kartice`);
      }
      if (declinedOrExpiredLast30 >= 5) {
        riskReasons.push(
          `${declinedOrExpiredLast30} odbijenih ili isteklih zahtjeva u 30 dana`,
        );
      }

      const customerBlockExpiresAt = this.customerAdminBlockExpiresAt(
        customer.customerBlockedAt,
      );
      const isCustomerBlocked = Boolean(
        customerBlockExpiresAt && customerBlockExpiresAt > now,
      );
      const accountStatus = isCustomerBlocked
        ? "BLOCKED"
        : riskReasons.length
          ? "RISKY"
          : "CLEAN";
      const customerTrust = this.buildCustomerTrustSummary({
        isBlocked: isCustomerBlocked,
        confirmedReservationCount,
        cancellationsLast7Days,
        reservationAttemptsToday: reservationAttemptsToday.length,
        requestWithdrawalsToday,
      });

      return {
        id: customer.id,
        email: customer.email,
        firstName: customer.firstName,
        lastName: customer.lastName,
        phoneNumber: customer.phoneNumber,
        accountStatus,
        riskReasons,
        customerTrustStatus: customerTrust.status,
        customerTrustLabel: customerTrust.label,
        customerTrustReasons: customerTrust.reasons,
        customerBlockedAt: customer.customerBlockedAt,
        customerBlockExpiresAt,
        customerBlockedReason: customer.customerBlockedReason,
        createdAt: customer.createdAt,
        updatedAt: customer.updatedAt,
        metrics: {
          activeReservationCount,
          reservationAttemptsToday: reservationAttemptsToday.length,
          confirmedReservationCount,
          cancellationsLast7Days,
          requestWithdrawalsToday,
          reservationsLast30: reservationsLast30.length,
          reservationsLast90: customer.reservations.length,
          cancelledByUserLast30,
          noShowLast90,
          declinedOrExpiredLast30,
          problemReportCount,
          refundCount:
            refundedReservationCount +
            refundEventCount +
            paidProblemReportCount,
          paymentMethodCount,
        },
      };
    });

    return {
      items,
      total: items.length,
      generatedAt: now,
    };
  }

  async adminBlockCustomer(customerId: string, reason?: string) {
    const customer = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: { id: true, role: true },
    });

    if (!customer || customer.role !== UserRole.CUSTOMER) {
      throw new NotFoundException("Customer user was not found.");
    }

    await this.prisma.user.update({
      where: { id: customerId },
      data: {
        customerBlockedAt: new Date(),
        customerBlockedReason:
          reason?.trim() || "Blokirano 24 sata iz Chin-Chin admin panela.",
      },
    });

    return this.listAdminCustomerRiskUsers();
  }

  async adminUnblockCustomer(customerId: string) {
    const customer = await this.prisma.user.findUnique({
      where: { id: customerId },
      select: { id: true, role: true },
    });

    if (!customer || customer.role !== UserRole.CUSTOMER) {
      throw new NotFoundException("Customer user was not found.");
    }

    await this.prisma.user.update({
      where: { id: customerId },
      data: {
        customerBlockedAt: null,
        customerBlockedReason: null,
      },
    });

    return this.listAdminCustomerRiskUsers();
  }

  private async assertCustomerReservationRateLimits(customerId: string) {
    const now = new Date();
    const todayStart = this.startOfLocalCalendarDay(now);
    const tomorrowStart = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);
    const weekWindowStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const monthWindowStart = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const [
      reservationAttemptsToday,
      requestWithdrawalsToday,
      weeklyCancellationCount,
      monthlyCancellationCount,
    ] = await this.prisma.$transaction([
      this.prisma.reservation.count({
        where: {
          customerId,
          createdAt: { gte: todayStart, lt: tomorrowStart },
        },
      }),
      this.prisma.reservation.count({
        where: {
          customerId,
          updatedAt: { gte: todayStart, lt: tomorrowStart },
          status: ReservationStatus.CANCELLED_BY_USER,
          confirmedAt: null,
        },
      }),
      this.prisma.reservation.count({
        where: {
          customerId,
          updatedAt: { gte: weekWindowStart },
          status: ReservationStatus.CANCELLED_BY_USER,
          confirmedAt: { not: null },
        },
      }),
      this.prisma.reservation.count({
        where: {
          customerId,
          updatedAt: { gte: monthWindowStart },
          status: ReservationStatus.CANCELLED_BY_USER,
          confirmedAt: { not: null },
        },
      }),
    ]);

    if (reservationAttemptsToday >= CUSTOMER_MAX_DAILY_RESERVATION_ATTEMPTS) {
      throw new BadRequestException("CUSTOMER_DAILY_RESERVATION_ATTEMPT_LIMIT");
    }

    if (requestWithdrawalsToday >= CUSTOMER_MAX_DAILY_REQUEST_WITHDRAWALS) {
      throw new BadRequestException("CUSTOMER_DAILY_REQUEST_WITHDRAWAL_LIMIT");
    }

    if (weeklyCancellationCount >= CUSTOMER_MAX_WEEKLY_CANCELLATIONS) {
      throw new BadRequestException("CUSTOMER_WEEKLY_CANCELLATION_LIMIT");
    }

    if (monthlyCancellationCount >= CUSTOMER_MAX_MONTHLY_CANCELLATIONS) {
      throw new BadRequestException("CUSTOMER_MONTHLY_CANCELLATION_LIMIT");
    }
  }

  private async assertCustomerTimeChangeRequestRateLimits(
    customerId: string,
    reservationId: string,
  ) {
    const now = new Date();
    const cooldownWindowStart = new Date(
      now.getTime() - CUSTOMER_TIME_CHANGE_COOLDOWN_MS,
    );

    const recentRequests =
      await this.prisma.reservationTimeChangeRequest.findMany({
        where: {
          customerId,
          reservationId,
          createdAt: { gte: cooldownWindowStart },
        },
        select: { createdAt: true },
        orderBy: { createdAt: "asc" },
      });

    if (recentRequests.length >= CUSTOMER_MAX_TIME_CHANGE_REQUESTS_PER_HOUR) {
      throw new BadRequestException("CUSTOMER_TIME_CHANGE_RATE_LIMIT");
    }

    for (
      let index = 0;
      index <=
      recentRequests.length -
        CUSTOMER_MAX_TIME_CHANGE_REQUESTS_PER_SHORT_WINDOW;
      index += 1
    ) {
      const firstRequestAt = recentRequests[index].createdAt.getTime();
      const lastRequestAt =
        recentRequests[
          index + CUSTOMER_MAX_TIME_CHANGE_REQUESTS_PER_SHORT_WINDOW - 1
        ].createdAt.getTime();

      if (
        lastRequestAt - firstRequestAt <=
          CUSTOMER_TIME_CHANGE_SHORT_WINDOW_MS &&
        now.getTime() - lastRequestAt < CUSTOMER_TIME_CHANGE_COOLDOWN_MS
      ) {
        throw new BadRequestException("CUSTOMER_TIME_CHANGE_RATE_LIMIT");
      }
    }
  }

  async adminCancelReservation(id: string, dto?: DeclineReservationDto) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    const now = new Date();
    const notes =
      dto?.notes?.trim() ??
      reservation.notes ??
      "Reservation was cancelled by Chin-Chin admin override.";

    const updated = await this.prisma.reservation.update({
      where: { id },
      data: {
        status: ReservationStatus.CANCELLED,
        cancelledAt: now,
        releasedAt: now,
        confirmationExpiresAt: null,
        notes,
      },
      include: { venue: true },
    });

    await this.notifyCustomer(updated, {
      title: "Rezervacija otkazana",
      body: `${updated.venue.name} je otkazao rezervaciju za ${customerFacingTableLabel(updated.tableLabel)}.`,
      type: "reservation_cancelled_by_admin",
    });

    void this.emitVenueLiveSync(updated.venueId, "reservation_cancelled");
    void this.autoDisableVenueLiveIfNeeded(
      updated.venueId,
      "reservation_cancelled_by_admin",
    );

    return this.serializeReservation(updated);
  }

  async adminDeleteReservation(id: string) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    await this.prisma.$transaction([
      this.prisma.venueReservationPenalty.deleteMany({
        where: { reservationId: id },
      }),
      this.prisma.reservation.delete({
        where: { id },
      }),
    ]);

    void this.emitVenueLiveSync(reservation.venueId, "reservation_deleted");

    return {
      deletedId: id,
      venueId: reservation.venueId,
      tableId: reservation.tableId,
    };
  }

  async adminCustomerCheckInReservation(id: string) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    await this.releaseExpiredReservationLocks(reservation.venueId);

    const refreshed = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!refreshed) {
      throw new NotFoundException("Reservation was not found.");
    }

    if (this.isTerminalReservationStatus(refreshed.status)) {
      throw new BadRequestException(
        "Terminal reservations cannot be customer checked in by admin.",
      );
    }

    const checkedIn = await this.prisma.reservation.update({
      where: { id },
      data: {
        status: ReservationStatus.CHECK_IN_PENDING,
        customerCheckedInAt: refreshed.customerCheckedInAt ?? new Date(),
      },
      include: { venue: true },
    });

    await this.notifyCustomer(checkedIn, {
      title: "Dolazak potvrden",
      body: `${checkedIn.venue.name} je potvrdio da si u lokalu.`,
      type: "venue_check_in_confirmed",
    });

    void this.emitVenueLiveSync(checkedIn.venueId, "customer_check_in");

    return this.serializeReservation(checkedIn);
  }

  async adminVenueCheckInReservation(id: string) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    await this.releaseExpiredReservationLocks(reservation.venueId);

    const refreshed = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!refreshed) {
      throw new NotFoundException("Reservation was not found.");
    }

    if (this.isTerminalReservationStatus(refreshed.status)) {
      throw new BadRequestException(
        "Terminal reservations cannot be venue checked in by admin.",
      );
    }

    const checkedIn = await this.prisma.reservation.update({
      where: { id },
      data: {
        status: ReservationStatus.CHECKED_IN,
        checkedInAt: refreshed.checkedInAt ?? new Date(),
        confirmationExpiresAt: null,
      },
      include: { venue: true },
    });

    await this.notifyVenueOwner(checkedIn, {
      title: "Gost je potvrdio dolazak",
      body: `${checkedIn.customerName ?? "Chin-Chin korisnik"} je potvrdio dolazak za ${customerFacingTableLabel(checkedIn.tableLabel)}.`,
      type: "customer_check_in_confirmed",
    });

    void this.emitVenueLiveSync(checkedIn.venueId, "venue_check_in");

    return this.serializeReservation(checkedIn);
  }

  async getReservation(id: string) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    await this.releaseExpiredReservationLocks(reservation.venueId);

    const refreshed = await this.prisma.reservation.findUnique({
      where: { id },
      include: {
        venue: true,
        customerInvoices: {
          orderBy: { issuedAt: "desc" },
          take: 1,
        },
      },
    });

    if (!refreshed) {
      throw new NotFoundException("Reservation was not found.");
    }

    return {
      ...this.serializeReservation(refreshed),
      customerInvoice: this.serializeCustomerInvoiceSummary(
        refreshed.customerInvoices?.[0] ?? null,
      ),
    };
  }

  async acceptReservation(id: string) {
    let reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    await this.releaseExpiredReservationLocks(reservation.venueId);

    reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    if (reservation.status !== ReservationStatus.PENDING_VENUE_CONFIRMATION) {
      throw new BadRequestException(
        "Only pending reservation requests can be accepted.",
      );
    }

    if (
      reservation.type === ReservationType.ADVANCE &&
      reservation.timeSlotStart.getTime() <= Date.now()
    ) {
      const expired = await this.prisma.reservation.update({
        where: { id },
        data: {
          status: ReservationStatus.EXPIRED,
          releasedAt: new Date(),
          confirmationExpiresAt: null,
        },
        include: { venue: true },
      });
      await this.paymentsService.voidForInactiveReservation(
        reservation.id,
        "Advance reservation request expired before venue confirmation.",
      );
      void this.emitVenueLiveSync(expired.venueId, "reservation_expired");
      return this.serializeReservation(expired);
    }

    if (
      reservation.confirmationExpiresAt &&
      reservation.confirmationExpiresAt.getTime() < Date.now() &&
      reservation.type === ReservationType.LIVE
    ) {
      const expired = await this.prisma.reservation.update({
        where: { id },
        data: {
          status: ReservationStatus.EXPIRED,
          releasedAt: new Date(),
        },
        include: { venue: true },
      });
      await this.paymentsService.voidForInactiveReservation(
        reservation.id,
        "Venue confirmation window expired.",
      );
      void this.emitVenueLiveSync(expired.venueId, "reservation_expired");
      void this.autoDisableVenueLiveIfNeeded(
        expired.venueId,
        "reservation_expired",
      );
      return this.serializeReservation(expired);
    }

    const blockers = await this.findBlockingReservations(
      reservation.venueId,
      reservation.timeSlotStart,
      reservation.timeSlotEnd,
      {
        tableId: reservation.tableId,
        tableLabel: reservation.tableLabel,
        roomLabel: reservation.roomLabel,
      },
      reservation.id,
    );

    const activeBlockers = blockers.filter(
      (blocker) =>
        blocker.status !== ReservationStatus.PENDING_VENUE_CONFIRMATION,
    );
    const competingPendingReservations = blockers.filter(
      (blocker) =>
        blocker.status === ReservationStatus.PENDING_VENUE_CONFIRMATION,
    );

    if (activeBlockers.length) {
      throw new ConflictException(
        "Odabrani stol je već rezerviran za ovaj termin.",
      );
    }

    const now = new Date();
    const isLiveReservation = reservation.type === ReservationType.LIVE;
    await this.paymentsService.captureForAcceptedReservation(reservation.id);

    const updated = await this.prisma.reservation.update({
      where: { id },
      data: {
        status: isLiveReservation
          ? ReservationStatus.CHECK_IN_PENDING
          : ReservationStatus.CONFIRMED,
        confirmedAt: now,
        confirmationExpiresAt: null,
        ...(isLiveReservation
          ? {
              checkInOpensAt: reservation.timeSlotStart,
              checkInClosesAt: null,
              customerCheckedInAt: now,
            }
          : {}),
      },
      include: { venue: true },
    });

    await this.notifyCustomer(updated, {
      title: "Rezervacija potvrđena",
      body: `${updated.venue.name} je potvrdio rezervaciju za ${customerFacingTableLabel(updated.tableLabel)}.`,
      type: "reservation_confirmed",
    });

    if (updated.type === ReservationType.ADVANCE) {
      await this.notifyCustomerReservationConfirmedByEmail(updated);
      await this.notifyDueCustomerCheckInReminders(updated.venueId);
    }

    // Re-read after the accepted reservation is committed. This also catches
    // pending requests created while payment capture/acceptance was in flight.
    const pendingAfterAcceptance = await this.findBlockingReservations(
      updated.venueId,
      updated.timeSlotStart,
      updated.timeSlotEnd,
      {
        tableId: updated.tableId,
        tableLabel: updated.tableLabel,
        roomLabel: updated.roomLabel,
      },
      updated.id,
    );
    await this.declineCompetingPendingReservations([
      ...new Set([
        ...competingPendingReservations.map((item) => item.id),
        ...pendingAfterAcceptance
          .filter(
            (item) =>
              item.status === ReservationStatus.PENDING_VENUE_CONFIRMATION,
          )
          .map((item) => item.id),
      ]),
    ]);

    void this.emitVenueLiveSync(updated.venueId, "reservation_accepted");
    void this.autoDisableVenueLiveIfNeeded(
      updated.venueId,
      "reservation_accepted",
    );

    return this.serializeReservation(updated);
  }

  private async declineCompetingPendingReservations(reservationIds: string[]) {
    if (!reservationIds.length) {
      return;
    }

    for (const reservationId of reservationIds) {
      let transitionCount = 0;
      try {
        const transition = await this.prisma.reservation.updateMany({
          where: {
            id: reservationId,
            status: ReservationStatus.PENDING_VENUE_CONFIRMATION,
          },
          data: {
            status: ReservationStatus.DECLINED,
            declinedAt: new Date(),
            releasedAt: new Date(),
            confirmationExpiresAt: null,
            notes: AUTO_DECLINE_TABLE_TAKEN_NOTE,
          },
        });
        transitionCount = transition.count;
      } catch (error) {
        this.logger.warn(
          `Competing pending reservation ${reservationId} status transition failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        continue;
      }

      if (!transitionCount) {
        continue;
      }

      let updated;
      try {
        updated = await this.prisma.reservation.findUnique({
          where: { id: reservationId },
          include: { venue: true },
        });
      } catch (error) {
        this.logger.warn(
          `Competing pending reservation ${reservationId} reload failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        continue;
      }
      if (!updated) continue;

      try {
        await this.notifyCustomer(updated, {
          title: "Kafić je odbio zahtjev",
          body: `${updated.venue.name} nije mogao potvrditi ${customerFacingTableLabel(updated.tableLabel)} jer je stol u međuvremenu zauzet.`,
          type: "reservation_declined_table_taken",
        });
      } catch (error) {
        this.logger.warn(
          `Competing pending reservation ${reservationId} customer notification failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      try {
        await this.paymentsService.voidForInactiveReservation(
          reservationId,
          "Reservation request was declined because the table was taken by another accepted reservation.",
        );
      } catch (error) {
        this.logger.warn(
          `Competing pending reservation ${reservationId} payment void failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  async checkInReservation(id: string) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    await this.releaseExpiredReservationLocks(reservation.venueId);

    const refreshed = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!refreshed) {
      throw new NotFoundException("Reservation was not found.");
    }

    if (
      refreshed.status !== ReservationStatus.CONFIRMED &&
      refreshed.status !== ReservationStatus.RESERVED &&
      refreshed.status !== ReservationStatus.CHECK_IN_PENDING
    ) {
      throw new BadRequestException(
        "Only accepted active reservations can be checked in.",
      );
    }

    if (refreshed.timeSlotStart.getTime() > Date.now()) {
      throw new BadRequestException(
        "Reservation check-in is available from the reservation start time.",
      );
    }

    const checkedIn = await this.prisma.reservation.update({
      where: { id },
      data: {
        status: ReservationStatus.CHECKED_IN,
        checkedInAt: new Date(),
        confirmationExpiresAt: null,
      },
      include: { venue: true },
    });

    void this.emitVenueLiveSync(checkedIn.venueId, "reservation_checked_in");
    void this.autoDisableVenueLiveIfNeeded(
      checkedIn.venueId,
      "reservation_checked_in",
    );

    return this.serializeReservation(checkedIn);
  }

  async customerCheckInReservation(id: string) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    await this.releaseExpiredReservationLocks(reservation.venueId);

    const refreshed = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!refreshed) {
      throw new NotFoundException("Reservation was not found.");
    }

    if (
      refreshed.status !== ReservationStatus.CONFIRMED &&
      refreshed.status !== ReservationStatus.RESERVED &&
      refreshed.status !== ReservationStatus.CHECK_IN_PENDING
    ) {
      throw new BadRequestException(
        "Only accepted active reservations can be confirmed by customer.",
      );
    }

    if (refreshed.customerCheckedInAt) {
      return this.serializeReservation(refreshed);
    }

    const now = new Date();
    const { opensAt, closesAt } =
      this.effectiveCustomerCheckInWindow(refreshed);

    if (now.getTime() < opensAt.getTime()) {
      throw new BadRequestException(
        refreshed.type === ReservationType.LIVE
          ? "Live customer check-in is not open yet."
          : "Customer check-in opens four hours before the reservation and stays open for one hour.",
      );
    }

    if (now.getTime() > closesAt.getTime()) {
      throw new BadRequestException("Customer check-in window has expired.");
    }

    const checkedIn = await this.prisma.reservation.update({
      where: { id },
      data: {
        status: ReservationStatus.CHECK_IN_PENDING,
        customerCheckedInAt: now,
      },
      include: { venue: true },
    });

    await this.notifyVenueOwner(checkedIn, {
      title: "Gost je potvrdio dolazak",
      body: `${checkedIn.customerName ?? "Chin-Chin korisnik"} je potvrdio/la dolazak za ${customerFacingTableLabel(checkedIn.tableLabel)}.`,
      type: "customer_check_in_confirmed",
    });

    void this.emitVenueLiveSync(checkedIn.venueId, "customer_check_in");

    return this.serializeReservation(checkedIn);
  }

  async declineReservation(id: string, dto?: DeclineReservationDto) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    if (reservation.status !== ReservationStatus.PENDING_VENUE_CONFIRMATION) {
      throw new BadRequestException(
        "Only pending reservation requests can be declined.",
      );
    }

    const updated = await this.prisma.reservation.update({
      where: { id },
      data: {
        status: ReservationStatus.DECLINED,
        declinedAt: new Date(),
        releasedAt: new Date(),
        confirmationExpiresAt: null,
        notes: dto?.notes?.trim() ?? reservation.notes,
      },
      include: { venue: true },
    });

    await this.notifyCustomer(updated, {
      title: "Rezervacija je odbijena",
      body: `${updated.venue.name} je odbio rezervaciju. Pokušajte s drugim stolom.`,
      type: "reservation_declined",
    });

    await this.paymentsService.voidForInactiveReservation(
      reservation.id,
      "Reservation request was declined by venue.",
    );

    void this.emitVenueLiveSync(updated.venueId, "reservation_declined");
    void this.autoDisableVenueLiveIfNeeded(
      updated.venueId,
      "reservation_declined",
    );

    return this.serializeReservation(updated);
  }

  async cancelReservationByCustomer(id: string, dto?: DeclineReservationDto) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    if (this.isTerminalReservationStatus(reservation.status)) {
      throw new BadRequestException("Reservation is not active.");
    }

    if (
      reservation.status === ReservationStatus.CHECKED_IN ||
      reservation.status === ReservationStatus.SEATED ||
      this.isNightLocked(reservation)
    ) {
      throw new BadRequestException(
        "Reservation is already confirmed in the venue and cannot be cancelled by customer.",
      );
    }

    const now = new Date();
    if (reservation.timeSlotStart.getTime() <= now.getTime()) {
      throw new BadRequestException(
        "Termin rezervacije je prošao i više se ne može otkazati.",
      );
    }

    const isPendingVenueResponse =
      reservation.status === ReservationStatus.REQUESTED ||
      reservation.status === ReservationStatus.PENDING_VENUE_CONFIRMATION;
    const refundCents = isPendingVenueResponse
      ? 0
      : this.customerCancellationRefundCents(reservation, now);
    const updated = await this.prisma.reservation.update({
      where: { id },
      data: {
        status: ReservationStatus.CANCELLED_BY_USER,
        cancelledAt: now,
        releasedAt: now,
        confirmationExpiresAt: null,
        refundCents,
        notes: dto?.notes?.trim() ?? reservation.notes,
      },
      include: { venue: true },
    });

    if (!isPendingVenueResponse && refundCents > 0) {
      await this.paymentsService.refundCapturedReservation(
        reservation.id,
        refundCents,
        "Reservation was cancelled by customer.",
      );
    }
    await this.paymentsService.voidForInactiveReservation(
      reservation.id,
      isPendingVenueResponse
        ? "Reservation request was withdrawn by customer before confirmation."
        : "Reservation was cancelled by customer before capture.",
    );

    if (!isPendingVenueResponse) {
      await this.notifyVenueOwner(updated, {
        title: "Gost je otkazao rezervaciju",
        body: `${updated.customerName ?? "Chin-Chin korisnik"} je otkazao rezervaciju za ${customerFacingTableLabel(updated.tableLabel)}.`,
        type: "reservation_cancelled_by_customer",
      });
    }

    void this.emitVenueLiveSync(updated.venueId, "reservation_cancelled");
    void this.autoDisableVenueLiveIfNeeded(
      updated.venueId,
      "reservation_cancelled_by_customer",
    );

    return this.serializeReservation(updated);
  }

  async cancelReservationByVenue(id: string, dto?: DeclineReservationDto) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    if (reservation.status === ReservationStatus.PENDING_VENUE_CONFIRMATION) {
      throw new BadRequestException(
        "Pending reservation requests must be declined, not cancelled.",
      );
    }

    if (
      reservation.status === ReservationStatus.CANCELLED ||
      reservation.status === ReservationStatus.CANCELLED_BY_USER ||
      reservation.status === ReservationStatus.COMPLETED ||
      reservation.status === ReservationStatus.DECLINED ||
      reservation.status === ReservationStatus.EXPIRED ||
      reservation.status === ReservationStatus.NO_SHOW ||
      reservation.status === ReservationStatus.RELEASED
    ) {
      throw new BadRequestException("Reservation is not active.");
    }

    const now = new Date();
    const cancellationUsage = await this.getVenueCancellationUsage(
      reservation.venueId,
      now,
    );
    if (!cancellationUsage.canCancel) {
      throw new BadRequestException(cancellationUsage.message);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const cancelled = await tx.reservation.update({
        where: { id },
        data: {
          status: ReservationStatus.CANCELLED,
          cancelledAt: now,
          releasedAt: now,
          refundCents: reservation.feeCents,
          confirmationExpiresAt: null,
          notes: dto?.notes?.trim() ?? reservation.notes,
        },
        include: { venue: true },
      });

      await tx.venueReservationPenalty.create({
        data: {
          venueId: reservation.venueId,
          reservationId: reservation.id,
          monthKey: this.monthKey(now),
          reason: "VENUE_CANCELLED_RESERVATION",
          notes:
            dto?.notes?.trim() ??
            "Reservation was cancelled by venue from dashboard.",
        },
      });

      return cancelled;
    });

    await this.notifyCustomer(updated, {
      title: "Rezervacija otkazana",
      body: `${updated.venue.name} je otkazao rezervaciju za ${customerFacingTableLabel(updated.tableLabel)}.`,
      type: "reservation_cancelled_by_venue",
    });

    await this.paymentsService.refundCapturedReservation(
      reservation.id,
      reservation.feeCents,
      "Reservation was cancelled by venue.",
    );
    await this.paymentsService.voidForInactiveReservation(
      reservation.id,
      "Reservation was cancelled by venue before capture.",
    );
    await this.notifyCustomerReservationRefundByEmail(
      updated,
      reservation,
      now,
    );

    void this.emitVenueLiveSync(updated.venueId, "reservation_cancelled");
    void this.autoDisableVenueLiveIfNeeded(
      updated.venueId,
      "reservation_cancelled_by_venue",
    );

    return {
      reservation: this.serializeReservation(updated),
      penalty: {
        monthKey: this.monthKey(now),
        reason: "VENUE_CANCELLED_RESERVATION",
        weeklyAllowedCancellations: VENUE_WEEKLY_CANCELLATION_LIMIT,
        weeklyUsedCancellations: cancellationUsage.used + 1,
        resetsAt: cancellationUsage.resetsAt,
      },
    };
  }

  async getVenueCancellationUsage(venueId: string, now = new Date()) {
    const weekStart = this.startOfLocalWeek(now);
    const nextWeekStart = this.nextLocalWeekStart(now);
    const used = await this.prisma.venueReservationPenalty.count({
      where: {
        venueId,
        reason: "VENUE_CANCELLED_RESERVATION",
        createdAt: {
          gte: weekStart,
          lt: nextWeekStart,
        },
      },
    });
    const remaining = Math.max(0, VENUE_WEEKLY_CANCELLATION_LIMIT - used);
    const canCancel = used < VENUE_WEEKLY_CANCELLATION_LIMIT;
    const resetLabel = this.formatZagrebResetDate(nextWeekStart);

    return {
      used,
      limit: VENUE_WEEKLY_CANCELLATION_LIMIT,
      remaining,
      canCancel,
      weekStartAt: weekStart.toISOString(),
      resetsAt: nextWeekStart.toISOString(),
      message: canCancel
        ? `Preostalo ${remaining} od ${VENUE_WEEKLY_CANCELLATION_LIMIT} otkazivanja ovaj tjedan.`
        : `Dosegnuli ste tjedni limit od ${VENUE_WEEKLY_CANCELLATION_LIMIT} otkazivanja. Otkazivanje je ponovno dostupno od ${resetLabel}.`,
    };
  }

  async updateReservationStatus(id: string, dto: UpdateReservationStatusDto) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
      include: { venue: true },
    });

    if (!reservation) {
      throw new NotFoundException("Reservation was not found.");
    }

    const updated = await this.prisma.reservation.update({
      where: { id },
      data: {
        status: dto.status as ReservationStatus,
        notes: dto.notes?.trim() ?? reservation.notes,
        ...this.statusTimestampsAndRefunds(
          reservation,
          dto.status as ReservationStatus,
        ),
      },
      include: { venue: true },
    });

    if (updated.status !== reservation.status) {
      if (updated.status === ReservationStatus.CANCELLED) {
        await this.notifyCustomer(updated, {
          title: "Rezervacija otkazana",
          body: `${updated.venue.name} je otkazao rezervaciju za ${customerFacingTableLabel(updated.tableLabel)}.`,
          type: "reservation_cancelled_by_venue",
        });
      }

      if (updated.status === ReservationStatus.DECLINED) {
        await this.notifyCustomer(updated, {
          title: "Rezervacija je odbijena",
          body: `${updated.venue.name} je odbio rezervaciju. Pokušajte s drugim stolom.`,
          type: "reservation_declined",
        });
      }
    }

    void this.emitVenueLiveSync(updated.venueId, "reservation_status_updated");
    void this.autoDisableVenueLiveIfNeeded(
      updated.venueId,
      "reservation_status_updated",
    );

    return this.serializeReservation(updated);
  }

  async setManualLiveBoost(venueId: string, sessionStart: string, enabled: boolean) {
    const venue = await this.getVenueReservationState(venueId);
    if (!venue.isLive || venue.liveStartedAt?.toISOString() !== sessionStart) {
      throw new ConflictException("Live sesija se promijenila. Osvježite popis.");
    }
    if (enabled && !(await this.venueHasEventForLiveBusinessDay(venueId, new Date()))) {
      throw new ConflictException("Za ovu live sesiju nema eventa.");
    }
    const result = await this.prisma.venue.updateMany({
      where: { id: venueId, isLive: true, liveStartedAt: venue.liveStartedAt },
      data: { manualLiveBoost: enabled },
    });
    if (!result.count) throw new ConflictException("Live sesija je završila.");
    void this.emitVenueLiveSync(venueId, "live_pricing_updated");
    return { enabled };
  }

  async getVenueLiveStatus(venueId: string) {
    await this.autoDisableVenueLiveIfNeeded(venueId, "live_status");
    const venue = await this.getVenueReservationState(venueId);
    const hasApprovedLayout = await this.venueHasApprovedLayout(venueId);
    const hasApprovedDocuments = await this.venueHasApprovedDocuments(venueId);
    const canGoLive = hasApprovedLayout && hasApprovedDocuments;
    const isLive = canGoLive ? venue.isLive : false;
    const now = new Date();
    const liveWindow = this.liveStartWindowStatus(
      venue.liveReservationWindowStartMinutes,
      venue.liveReservationWindowEndMinutes,
      now,
    );
    const hasEventToday = await this.venueHasEventForLiveBusinessDay(
      venueId,
      now,
    );
    const liveStartAllowed = liveWindow.canStartNow && hasEventToday;
    const configuredLivePricingBoost =
      this.effectiveConfiguredLivePricingPackage(venue);
    const livePricingReferenceAt = new Date();
    const automaticLivePricingBoost =
      await this.getAutomaticLivePricingBoostForSlot(
        venueId,
        livePricingReferenceAt,
      );
    const effectiveLivePricingBoost =
      await this.getEffectiveLivePricingBoostForSlot(
        venueId,
        "LIVE",
        livePricingReferenceAt,
        configuredLivePricingBoost,
        venue.manualLiveBoost,
      );
    return {
      id: venue.id,
      isLive,
      isChinChinPanelListed: venue.isChinChinPanelListed,
      documentsApproved: hasApprovedDocuments,
      canGoLive,
      liveRadiusMeters: this.liveReservationRadiusMeters,
      liveStartWindow: {
        ...liveWindow,
        canStartNow: liveStartAllowed,
        hasEventToday,
        message: !hasEventToday
          ? "Live možete pokrenuti samo na dan kada objekt ima uneseni event."
          : liveWindow.message,
      },
      liveBlockReason: !hasApprovedLayout
        ? "LAYOUT_NOT_APPROVED"
        : !hasApprovedDocuments
          ? "DOCUMENTS_NOT_APPROVED"
          : null,
      latitude: venue.latitude,
      longitude: venue.longitude,
      advanceChinChinTableIds: venue.advanceChinChinTableIds,
      liveChinChinTableIds: venue.liveChinChinTableIds,
      configuredLivePricingBoost,
      automaticLivePricingBoost,
      effectiveLivePricingBoost,
      livePricingBoost: effectiveLivePricingBoost,
      livePrices: this.livePricingForBoost(
        effectiveLivePricingBoost,
        venue.venueType,
      ),
      reservationWindowStartMinutes: venue.reservationWindowStartMinutes,
      reservationWindowEndMinutes: venue.reservationWindowEndMinutes,
      liveReservationWindowStartMinutes:
        venue.liveReservationWindowStartMinutes,
      liveReservationWindowEndMinutes: venue.liveReservationWindowEndMinutes,
    };
  }

  async getVenueReservationSettings(venueId: string) {
    const venue = await this.getVenueReservationState(venueId);
    return {
      venueId: venue.id,
      reservationWindowStartMinutes: venue.reservationWindowStartMinutes,
      reservationWindowEndMinutes: venue.reservationWindowEndMinutes,
      liveReservationWindowStartMinutes:
        venue.liveReservationWindowStartMinutes,
      liveReservationWindowEndMinutes: venue.liveReservationWindowEndMinutes,
      minReservationWindowStartMinutes: RESERVATION_WINDOW_MIN_START_MINUTES,
      maxReservationWindowEndMinutes: RESERVATION_WINDOW_MAX_END_MINUTES,
      minLiveReservationWindowStartMinutes: LIVE_START_WINDOW_START_MINUTES,
      maxLiveReservationWindowEndMinutes: LIVE_START_WINDOW_END_MINUTES,
    };
  }

  async updateVenueReservationSettings(
    venueId: string,
    dto: UpdateVenueReservationSettingsDto,
  ) {
    this.assertReservationWindow(
      dto.reservationWindowStartMinutes,
      dto.reservationWindowEndMinutes,
    );
    const liveReservationWindowStartMinutes =
      dto.liveReservationWindowStartMinutes ?? LIVE_START_WINDOW_START_MINUTES;
    const liveReservationWindowEndMinutes =
      dto.liveReservationWindowEndMinutes ?? LIVE_START_WINDOW_END_MINUTES;
    this.assertLiveReservationWindow(
      liveReservationWindowStartMinutes,
      liveReservationWindowEndMinutes,
    );

    const venue = await this.prisma.venue.update({
      where: { id: venueId },
      data: {
        reservationWindowStartMinutes: dto.reservationWindowStartMinutes,
        reservationWindowEndMinutes: dto.reservationWindowEndMinutes,
        liveReservationWindowStartMinutes,
        liveReservationWindowEndMinutes,
      },
      select: {
        id: true,
        reservationWindowStartMinutes: true,
        reservationWindowEndMinutes: true,
        liveReservationWindowStartMinutes: true,
        liveReservationWindowEndMinutes: true,
      },
    });

    void this.emitVenueLiveSync(venue.id, "reservation_settings_updated");

    return {
      venueId: venue.id,
      reservationWindowStartMinutes: venue.reservationWindowStartMinutes,
      reservationWindowEndMinutes: venue.reservationWindowEndMinutes,
      liveReservationWindowStartMinutes:
        venue.liveReservationWindowStartMinutes,
      liveReservationWindowEndMinutes: venue.liveReservationWindowEndMinutes,
      minReservationWindowStartMinutes: RESERVATION_WINDOW_MIN_START_MINUTES,
      maxReservationWindowEndMinutes: RESERVATION_WINDOW_MAX_END_MINUTES,
      minLiveReservationWindowStartMinutes: LIVE_START_WINDOW_START_MINUTES,
      maxLiveReservationWindowEndMinutes: LIVE_START_WINDOW_END_MINUTES,
    };
  }

  async updateVenueLiveStatus(venueId: string, dto: UpdateVenueLiveStatusDto) {
    this.logger.log(
      `[venue-live] update request venueId=${venueId} isLive=${dto.isLive} liveRoomLabel=${dto.liveRoomLabel ?? ""} advanceIds=${JSON.stringify(dto.advanceChinChinTableIds ?? [])} liveIds=${JSON.stringify(dto.liveChinChinTableIds ?? [])}`,
    );

    const existingVenue = await this.prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        id: true,
        isLive: true,
        isChinChinPanelListed: true,
        advanceChinChinTableIds: true,
        liveChinChinTableIds: true,
        reservationWindowEndMinutes: true,
        liveReservationWindowStartMinutes: true,
        liveReservationWindowEndMinutes: true,
        liveStartedAt: true,
      },
    });

    if (!existingVenue) {
      throw new NotFoundException("Venue was not found.");
    }

    if (dto.isLive && !(await this.venueHasApprovedLayout(venueId))) {
      throw new BadRequestException(
        "Venue cannot go live before Chin-Chin approves the first space draft.",
      );
    }

    const existingVenueIsEffectivelyLive = this.isVenueLiveWithinGraceWindow({
      isLive: existingVenue.isLive,
      liveStartedAt: existingVenue.liveStartedAt,
      liveReservationWindowEndMinutes:
        existingVenue.liveReservationWindowEndMinutes,
    });

    if (dto.isLive) {
      if (!existingVenueIsEffectivelyLive) {
        this.assertLiveStartWindowAllowed(
          existingVenue.liveReservationWindowStartMinutes,
          existingVenue.liveReservationWindowEndMinutes,
        );
      }
      if (!(await this.venueHasEventForLiveBusinessDay(venueId, new Date()))) {
        throw new BadRequestException(
          "Live možete pokrenuti samo na dan kada objekt ima uneseni event.",
        );
      }
    }

    const requiresApprovedDocuments =
      dto.isLive ||
      dto.isChinChinPanelListed !== undefined ||
      dto.advanceChinChinTableIds !== undefined ||
      dto.liveChinChinTableIds !== undefined;

    if (
      requiresApprovedDocuments &&
      !(await this.venueHasApprovedDocuments(venueId))
    ) {
      throw new BadRequestException(
        "Dokumenti moraju biti odobreni prije spremanja odabira ili pokretanja live sesije.",
      );
    }

    const isLegacyAdvanceSelectionPayload =
      !dto.isLive &&
      dto.advanceChinChinTableIds === undefined &&
      dto.liveChinChinTableIds !== undefined &&
      !!dto.liveRoomLabel?.trim();

    let advanceChinChinTableIds =
      dto.advanceChinChinTableIds !== undefined ||
      isLegacyAdvanceSelectionPayload
        ? this.uniqueNonEmptyStrings(
            dto.advanceChinChinTableIds ?? dto.liveChinChinTableIds ?? [],
          )
        : undefined;
    let liveChinChinTableIds =
      !isLegacyAdvanceSelectionPayload &&
      (dto.isLive || dto.liveChinChinTableIds !== undefined)
        ? this.uniqueNonEmptyStrings(dto.liveChinChinTableIds ?? [])
        : undefined;

    this.logger.log(
      `[venue-live] existing selection venueId=${venueId} advanceIds=${JSON.stringify(this.jsonStringArray(existingVenue.advanceChinChinTableIds))} liveIds=${JSON.stringify(this.jsonStringArray(existingVenue.liveChinChinTableIds))}`,
    );

    if (advanceChinChinTableIds !== undefined && dto.liveRoomLabel?.trim()) {
      advanceChinChinTableIds = await this.mergeLiveRoomTableSelection(
        venueId,
        this.jsonStringArray(existingVenue.advanceChinChinTableIds),
        advanceChinChinTableIds,
        dto.liveRoomLabel,
      );
    }

    if (
      dto.isLive &&
      liveChinChinTableIds !== undefined &&
      dto.liveRoomLabel?.trim()
    ) {
      liveChinChinTableIds = await this.mergeLiveRoomTableSelection(
        venueId,
        this.jsonStringArray(existingVenue.liveChinChinTableIds),
        liveChinChinTableIds,
        dto.liveRoomLabel,
      );
    }

    if (advanceChinChinTableIds !== undefined) {
      this.logger.log(
        `[venue-live] validating advance selection venueId=${venueId} finalIds=${JSON.stringify(advanceChinChinTableIds)}`,
      );
      await this.validateLiveChinChinTableSelection(
        venueId,
        advanceChinChinTableIds,
        { enforcePublicMinimum: true },
      );
    }

    if (
      dto.isChinChinPanelListed === true &&
      advanceChinChinTableIds === undefined
    ) {
      await this.validateLiveChinChinTableSelection(
        venueId,
        this.jsonStringArray(existingVenue.advanceChinChinTableIds),
        { enforcePublicMinimum: true },
      );
    }

    if (liveChinChinTableIds !== undefined && dto.isLive) {
      this.logger.log(
        `[venue-live] validating live selection venueId=${venueId} finalIds=${JSON.stringify(liveChinChinTableIds)}`,
      );
      await this.validateLiveChinChinTableSelection(
        venueId,
        liveChinChinTableIds,
        { isLive: dto.isLive },
      );
    }

    const shouldClearLiveSelection =
      dto.isLive === false && !isLegacyAdvanceSelectionPayload;

    const venue = await this.prisma.venue.update({
      where: { id: venueId },
      data: {
        isLive: dto.isLive,
        isChinChinPanelListed: dto.isChinChinPanelListed,
        latitude: dto.latitude,
        longitude: dto.longitude,
        advanceChinChinTableIds:
          advanceChinChinTableIds === undefined
            ? undefined
            : advanceChinChinTableIds,
        liveChinChinTableIds: shouldClearLiveSelection
          ? []
          : liveChinChinTableIds === undefined
            ? undefined
            : liveChinChinTableIds,
        liveStartedAt: dto.isLive && !existingVenueIsEffectivelyLive ? new Date() : undefined,
        manualLiveBoost: dto.isLive && existingVenueIsEffectivelyLive ? undefined : false,
        liveEndedAt: dto.isLive ? null : new Date(),
      },
    });
    const configuredLivePricingBoost =
      this.effectiveConfiguredLivePricingPackage(venue);
    const livePricingReferenceAt = new Date();
    const automaticLivePricingBoost =
      await this.getAutomaticLivePricingBoostForSlot(
        venueId,
        livePricingReferenceAt,
      );
    const effectiveLivePricingBoost =
      await this.getEffectiveLivePricingBoostForSlot(
        venueId,
        "LIVE",
        livePricingReferenceAt,
        configuredLivePricingBoost,
        venue.manualLiveBoost,
      );

    const result = {
      id: venue.id,
      isLive: venue.isLive,
      isChinChinPanelListed: venue.isChinChinPanelListed,
      latitude: venue.latitude,
      longitude: venue.longitude,
      advanceChinChinTableIds: this.jsonStringArray(
        venue.advanceChinChinTableIds,
      ),
      liveChinChinTableIds: this.jsonStringArray(venue.liveChinChinTableIds),
      configuredLivePricingBoost,
      automaticLivePricingBoost,
      effectiveLivePricingBoost,
      livePricingBoost: effectiveLivePricingBoost,
      livePrices: this.livePricingForBoost(
        effectiveLivePricingBoost,
        venue.venueType,
      ),
      liveStartedAt: venue.liveStartedAt,
      liveEndedAt: venue.liveEndedAt,
    };

    this.logger.log(
      `[venue-live] updated venueId=${venueId} isLive=${venue.isLive} storedIds=${JSON.stringify(this.jsonStringArray(venue.liveChinChinTableIds))}`,
    );

    void this.emitVenueLiveSync(venueId, "live_status_updated");

    return result;
  }

  private venueLiveSyncSubject(venueId: string) {
    const existing = this.venueLiveSyncSubjects.get(venueId);
    if (existing) {
      return existing;
    }

    const subject = new Subject<MessageEvent>();
    this.venueLiveSyncSubjects.set(venueId, subject);
    return subject;
  }

  private async emitVenueLiveSync(venueId: string, reason: string) {
    try {
      if (
        reason === "chin_chin_panel_updated" ||
        reason === "chin_chin_panel_events_updated"
      ) {
        if (reason === "chin_chin_panel_events_updated") {
          await this.autoDisableVenueLiveIfNeeded(venueId, reason);
        }
        // A menu edit does not change occupancy. Customers batch these notices
        // for 15 seconds; avoid rebuilding the reservation snapshot on each save.
        this.venueLiveSyncSubject(venueId).next({
          type: "venue_live_sync",
          data: { venueId, reason, emittedAt: new Date().toISOString() },
        });
        return;
      }
      const now = new Date();
      const from = this.startOfLocalCalendarDay(now);
      const to = new Date(from.getTime() + 24 * 60 * 60 * 1000);
      const [reservedTables, liveStatus] = await Promise.all([
        this.listVenueReservedTableIds(venueId, {
          from: from.toISOString(),
          to: to.toISOString(),
          limit: 200,
        }),
        this.getVenueLiveStatus(venueId),
      ]);

      this.venueLiveSyncSubject(venueId).next({
        type: "venue_live_sync",
        data: {
          venueId,
          reason,
          reservedTables,
          liveStatus,
          emittedAt: new Date().toISOString(),
        },
      });
    } catch (error) {
      this.logger.warn(
        `[venue-live-sync] failed venueId=${venueId} reason=${reason}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async mergeLiveRoomTableSelection(
    venueId: string,
    existingLiveTableIds: string[],
    roomLiveTableIds: string[],
    roomLabel: string,
  ) {
    const normalizedRoomLabel = this.normalizeRoomLabel(roomLabel);
    if (!normalizedRoomLabel) {
      return roomLiveTableIds;
    }

    const rooms = await this.getApprovedLiveSelectionRooms(venueId);
    this.logger.log(
      `[venue-live] merge room selection venueId=${venueId} roomLabel=${roomLabel} incomingIds=${JSON.stringify(roomLiveTableIds)} rooms=${JSON.stringify(
        rooms.map((room) => ({
          roomLabel: room.roomLabel,
          isTemporarySpace: room.isTemporarySpace,
          tableCount: room.tableCount,
          approvedIds: [...room.approvedChinChinTableIds],
        })),
      )}`,
    );
    const targetRoom = rooms.find(
      (room) => this.normalizeRoomLabel(room.roomLabel) === normalizedRoomLabel,
    );

    if (!targetRoom) {
      throw new BadRequestException(
        `Live room "${roomLabel}" was not found in the approved layout.`,
      );
    }

    const tableRoomById = new Map<string, ApprovedLiveSelectionRoom>();
    for (const room of rooms) {
      for (const tableId of room.approvedChinChinTableIds) {
        tableRoomById.set(tableId, room);
      }
    }

    const nextIds = new Set<string>();
    for (const tableId of existingLiveTableIds) {
      const tableRoom = tableRoomById.get(tableId);
      if (!tableRoom) {
        continue;
      }

      if (
        this.normalizeRoomLabel(tableRoom.roomLabel) !== normalizedRoomLabel
      ) {
        nextIds.add(tableId);
      }
    }

    for (const tableId of roomLiveTableIds) {
      nextIds.add(tableId);
    }

    this.logger.log(
      `[venue-live] merged room selection venueId=${venueId} roomLabel=${roomLabel} previousIds=${JSON.stringify(existingLiveTableIds)} nextIds=${JSON.stringify([...nextIds])}`,
    );

    return [...nextIds];
  }

  private async validateLiveChinChinTableSelection(
    venueId: string,
    tableIds: string[],
    options?: { isLive?: boolean; enforcePublicMinimum?: boolean },
  ) {
    if (!tableIds.length && !options?.enforcePublicMinimum) {
      if (options?.isLive) {
        throw new BadRequestException(
          "Live requires at least one selected Chin-Chin table.",
        );
      }
      return;
    }

    const rooms = await this.getApprovedLiveSelectionRooms(venueId);
    if (options?.enforcePublicMinimum && tableIds.length === 0) {
      const minimumTableCount =
        this.minimumPublicChinChinSelectionForRooms(rooms);
      throw new BadRequestException(
        `Odaberite barem ${minimumTableCount} Chin-Chin stola za prikaz kafića na Chin-Chin panelu.`,
      );
    }

    this.logger.log(
      `[venue-live] validation rooms venueId=${venueId} ids=${JSON.stringify(tableIds)} rooms=${JSON.stringify(
        rooms.map((room) => ({
          roomLabel: room.roomLabel,
          isTemporarySpace: room.isTemporarySpace,
          tableCount: room.tableCount,
          limit: this.maxChinChinTableCountForRoom(room),
          approvedIds: [...room.approvedChinChinTableIds],
        })),
      )}`,
    );
    const approvedTableToRoom = new Map<string, ApprovedLiveSelectionRoom>();
    for (const room of rooms) {
      for (const tableId of room.approvedChinChinTableIds) {
        approvedTableToRoom.set(tableId, room);
      }
    }

    const selectedByRoom = new Map<ApprovedLiveSelectionRoom, number>();
    for (const tableId of tableIds) {
      const room = approvedTableToRoom.get(tableId);
      if (!room) {
        this.logger.warn(
          `[venue-live] validation unknown table venueId=${venueId} tableId=${tableId}`,
        );
        throw new BadRequestException(
          "Live Chin-Chin table ids must belong to approved Chin-Chin tables with photos.",
        );
      }

      selectedByRoom.set(room, (selectedByRoom.get(room) ?? 0) + 1);
    }

    for (const [room, selectedCount] of selectedByRoom.entries()) {
      const maxChinChinTables = this.maxChinChinTableCountForRoom(room);
      const minimumChinChinTables =
        this.minimumPublicChinChinSelectionForRoom(room);
      this.logger.log(
        `[venue-live] validation room venueId=${venueId} roomLabel=${room.roomLabel} selected=${selectedCount} min=${minimumChinChinTables} max=${maxChinChinTables} temporary=${room.isTemporarySpace}`,
      );
      if (
        options?.enforcePublicMinimum &&
        selectedCount < minimumChinChinTables
      ) {
        this.logger.warn(
          `[venue-live] validation public minimum not met venueId=${venueId} roomLabel=${room.roomLabel} selected=${selectedCount} min=${minimumChinChinTables}`,
        );
        throw new BadRequestException(
          `${room.roomLabel}: odaberite barem ${minimumChinChinTables} Chin-Chin stola za spremanje odabira ove prostorije.`,
        );
      }
      if (selectedCount > maxChinChinTables) {
        this.logger.warn(
          `[venue-live] validation limit exceeded venueId=${venueId} roomLabel=${room.roomLabel} selected=${selectedCount} max=${maxChinChinTables}`,
        );
        throw new BadRequestException(
          `${room.roomLabel}: maximum ${maxChinChinTables} live Chin-Chin tables are allowed for ${room.tableCount} tables.`,
        );
      }
    }
  }

  private async minimumPublicChinChinSelectionForVenue(venueId: string) {
    return this.minimumPublicChinChinSelectionForRooms(
      await this.getApprovedLiveSelectionRooms(venueId),
    );
  }

  private minimumPublicChinChinSelectionForRooms(
    rooms: ApprovedLiveSelectionRoom[],
  ) {
    const allowedTableCount = rooms.reduce(
      (total, room) => total + this.maxChinChinTableCountForRoom(room),
      0,
    );
    if (allowedTableCount <= 0) {
      return 1;
    }

    return Math.max(
      1,
      Math.round(allowedTableCount * MIN_PUBLIC_SELECTION_ALLOWED_RATIO),
    );
  }

  private minimumPublicChinChinSelectionForRoom(
    room: ApprovedLiveSelectionRoom,
  ) {
    const allowedTableCount = this.maxChinChinTableCountForRoom(room);
    return Math.max(
      1,
      Math.round(allowedTableCount * MIN_PUBLIC_SELECTION_ALLOWED_RATIO),
    );
  }

  private maxChinChinTableCountForRoom(room: ApprovedLiveSelectionRoom) {
    return Math.max(
      1,
      Math.floor(room.tableCount * (room.isTemporarySpace ? 0.5 : 0.4)),
    );
  }

  private async getApprovedLiveSelectionRooms(venueId: string) {
    const project = await this.prisma.spaceLayoutProject.findFirst({
      where: { venueId, status: SpaceLayoutStatus.APPROVED },
      orderBy: [{ approvedAt: "desc" }, { updatedAt: "desc" }],
    });

    const savedLayout = this.asJsonObject(project?.savedLayout ?? null);
    const layout = this.asJsonObject(savedLayout?.layout ?? null);
    const rooms = Array.isArray(layout?.rooms) ? layout.rooms : [];
    const temporaryRoomLabels = this.temporaryRoomLabelsForProject(
      project?.space ?? null,
      savedLayout,
    );

    if (!project || !layout || !rooms.length) {
      throw new NotFoundException("Approved venue layout was not found.");
    }

    this.logger.log(
      `[venue-live] approved layout source venueId=${venueId} projectId=${project.id} rooms=${rooms.length} temporaryRoomLabels=${JSON.stringify([...temporaryRoomLabels])}`,
    );

    const selectionRooms: ApprovedLiveSelectionRoom[] = [];
    for (let roomIndex = 0; roomIndex < rooms.length; roomIndex++) {
      const room = rooms[roomIndex];
      if (typeof room !== "object" || !room || Array.isArray(room)) {
        continue;
      }

      const roomMap = room as Record<string, unknown>;
      if (this.isRoomHidden(roomMap)) {
        continue;
      }

      const roomLabel =
        roomMap.roomLabel?.toString().trim() || `Prostorija ${roomIndex + 1}`;
      const roomTables = Array.isArray(roomMap.tables) ? roomMap.tables : [];
      const approvedChinChinTableIds = new Set<string>();

      for (const table of roomTables) {
        if (typeof table !== "object" || !table || Array.isArray(table)) {
          continue;
        }

        const tableMap = table as Record<string, unknown>;
        const tableId = tableMap.id?.toString();
        if (!tableId) {
          continue;
        }

        const tablePhotoId = tableMap.tablePhotoId?.toString().trim() ?? "";
        const isApprovedChinChinTable =
          tableMap.tableRole === "CHIN_CHIN_TABLE" &&
          tablePhotoId.length > 0 &&
          !tablePhotoId.includes("change-request-photo");
        if (isApprovedChinChinTable) {
          approvedChinChinTableIds.add(tableId);
        }
      }

      selectionRooms.push({
        roomLabel,
        isTemporarySpace:
          roomMap.isTemporarySpace === true ||
          temporaryRoomLabels.has(this.normalizeRoomLabel(roomLabel)),
        tableCount: roomTables.length,
        approvedChinChinTableIds,
      });
    }

    return selectionRooms;
  }

  private temporaryRoomLabelsForProject(
    projectSpace: Prisma.JsonValue | null | undefined,
    savedLayout: Record<string, unknown> | null,
  ) {
    const labels = new Set<string>();

    const collectFromSpace = (value: unknown) => {
      if (typeof value !== "object" || !value || Array.isArray(value)) {
        return;
      }

      const rooms = (value as Record<string, unknown>).rooms;
      if (!Array.isArray(rooms)) {
        return;
      }

      for (const room of rooms) {
        if (typeof room !== "object" || !room || Array.isArray(room)) {
          continue;
        }

        const roomMap = room as Record<string, unknown>;
        if (roomMap.isTemporarySpace !== true) {
          continue;
        }

        const normalized = this.normalizeRoomLabel(roomMap.roomLabel);
        if (normalized) {
          labels.add(normalized);
        }
      }
    };

    collectFromSpace(projectSpace);
    collectFromSpace(savedLayout?.space);

    return labels;
  }

  private normalizeRoomLabel(value: unknown) {
    return value?.toString().trim().toLowerCase() ?? "";
  }

  private parseSlot(
    startAtValue: string,
    endAtValue: string,
    venue: VenueReservationState,
  ): ReservationSlot {
    const startAt = new Date(startAtValue);
    const endAt = new Date(endAtValue);

    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) {
      throw new BadRequestException("Odabrani termin rezervacije nije valjan.");
    }

    if (endAt.getTime() <= startAt.getTime()) {
      throw new BadRequestException(
        "Reservation end time must be after start time.",
      );
    }

    if (startAt.getTime() <= Date.now()) {
      throw new BadRequestException(
        "Reservation start time must be in the future.",
      );
    }

    const startMinutes = this.zagrebReservationWindowMinutes(
      startAt,
      venue.reservationWindowStartMinutes,
      venue.reservationWindowEndMinutes,
    );
    const latestReservationStartMinutes =
      venue.reservationWindowEndMinutes -
      LAST_RESERVATION_REQUEST_BUFFER_MINUTES;
    if (
      startMinutes < venue.reservationWindowStartMinutes ||
      startMinutes > latestReservationStartMinutes
    ) {
      throw new BadRequestException(
        `Rezervacije su dostupne od ${this.formatMinutes(
          venue.reservationWindowStartMinutes,
        )} do ${this.formatMinutes(latestReservationStartMinutes)}.`,
      );
    }

    const checkInWindow = this.customerCheckInWindowFor(startAt, new Date());
    const arrivalDeadlineAt = new Date(
      startAt.getTime() + ARRIVAL_GRACE_MINUTES * 60 * 1000,
    );

    return {
      startAt,
      endAt,
      checkInOpensAt: checkInWindow.checkInOpensAt,
      checkInClosesAt: checkInWindow.checkInClosesAt,
      arrivalDeadlineAt,
    };
  }

  private async getVenueReservationState(
    venueId: string,
  ): Promise<VenueReservationState> {
    const venue = await this.prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        id: true,
        isLive: true,
        isChinChinPanelListed: true,
        latitude: true,
        longitude: true,
        venueType: true,
        advanceChinChinTableIds: true,
        liveChinChinTableIds: true,
        manualLiveBoost: true,
        livePricingBoost: true,
        liveStartedAt: true,
        reservationWindowStartMinutes: true,
        reservationWindowEndMinutes: true,
        liveReservationWindowStartMinutes: true,
        liveReservationWindowEndMinutes: true,
      },
    });

    if (!venue) {
      throw new NotFoundException("Venue was not found.");
    }

    return {
      ...venue,
      isLive: this.isVenueLiveWithinGraceWindow({
        isLive: venue.isLive,
        liveStartedAt: venue.liveStartedAt,
        liveReservationWindowEndMinutes:
          venue.liveReservationWindowEndMinutes ??
          LIVE_START_WINDOW_END_MINUTES,
      }),
      advanceChinChinTableIds: this.jsonStringArray(
        venue.advanceChinChinTableIds,
      ),
      liveChinChinTableIds: this.jsonStringArray(venue.liveChinChinTableIds),
      venueType: this.normalizeVenueType(venue.venueType),
      livePricingBoost: this.normalizeConfiguredLivePricingPackage(
        venue.livePricingBoost,
      ),
      reservationWindowStartMinutes:
        venue.reservationWindowStartMinutes ??
        DEFAULT_RESERVATION_WINDOW_START_MINUTES,
      reservationWindowEndMinutes:
        venue.reservationWindowEndMinutes ??
        DEFAULT_RESERVATION_WINDOW_END_MINUTES,
      liveReservationWindowStartMinutes:
        venue.liveReservationWindowStartMinutes ??
        LIVE_START_WINDOW_START_MINUTES,
      liveReservationWindowEndMinutes:
        venue.liveReservationWindowEndMinutes ?? LIVE_START_WINDOW_END_MINUTES,
    };
  }

  private async filterTablesForReservationType(
    tables: ReservableTable[],
    venue: VenueReservationState,
    type: "ADVANCE" | "LIVE",
    startAt: Date,
  ) {
    if (type !== "LIVE") {
      const advanceTableIds = new Set(venue.advanceChinChinTableIds);
      if (!venue.isChinChinPanelListed) {
        return [];
      }
      const minimumTableCount =
        await this.minimumPublicChinChinSelectionForVenue(venue.id);
      if (
        advanceTableIds.size === 0 ||
        advanceTableIds.size < minimumTableCount
      ) {
        return [];
      }

      return tables.filter(
        (table) =>
          advanceTableIds.has(table.tableId) &&
          this.isTableTierAvailableForVenue(table, venue),
      );
    }

    const liveTableIds = new Set(venue.liveChinChinTableIds);
    if (!liveTableIds.size) {
      return [];
    }

    return tables.filter(
      (table) =>
        liveTableIds.has(table.tableId) &&
        this.isTableTierAvailableForVenue(table, venue),
    );
  }

  private isTableTierAvailableForVenue(
    table: ReservableTable,
    venue: VenueReservationState,
  ) {
    return table.chinChinTier !== "VIP" || venue.venueType === "CLUB";
  }

  private resolveReservationType(
    venue: VenueReservationState,
    requestedType: "ADVANCE" | "LIVE",
    startAt: Date,
  ): "ADVANCE" | "LIVE" {
    if (venue.isLive && this.isSameLocalCalendarDay(new Date(), startAt)) {
      return "LIVE";
    }

    return requestedType;
  }

  private validateReservationRuleContext(
    venue: VenueReservationState,
    type: "ADVANCE" | "LIVE",
    userLatitude?: number,
    userLongitude?: number,
  ) {
    if (type === "ADVANCE") {
      return null;
    }

    if (!venue.isLive) {
      throw new BadRequestException(
        "Live reservations are available only while the venue is live.",
      );
    }

    if (!venue.liveChinChinTableIds.length) {
      throw new BadRequestException(
        "Live reservations require active live Chin-Chin tables.",
      );
    }

    if (venue.latitude == null || venue.longitude == null) {
      throw new BadRequestException(
        "Venue location is required for live reservations.",
      );
    }

    if (userLatitude == null || userLongitude == null) {
      throw new BadRequestException(
        "User location is required for live reservations.",
      );
    }

    const distanceMeters = this.distanceMeters(
      venue.latitude,
      venue.longitude,
      userLatitude,
      userLongitude,
    );

    const liveRadiusMeters = this.liveReservationRadiusMeters;
    if (liveRadiusMeters != null && distanceMeters > liveRadiusMeters) {
      throw new BadRequestException(
        `Live rezervacija je dostupna samo korisnicima unutar ${this.formatDistanceKm(
          liveRadiusMeters,
        )} od kafića.`,
      );
    }

    return Math.round(distanceMeters);
  }

  private calculateFeeCents(
    type: "ADVANCE" | "LIVE",
    table: ReservableTable,
    livePricingBoost: LivePricingBoost,
    venueType: string,
  ) {
    const isClub = this.normalizeVenueType(venueType) === "CLUB";
    const tier = this.effectiveChinChinTier(table, isClub);
    const isLarge =
      tier === "LARGE" || table.maxPartySize >= LARGE_TABLE_MIN_CAPACITY;

    if (type === "LIVE") {
      const livePrices = this.livePricingForBoost(livePricingBoost, venueType);
      if (tier === "VIP") {
        return livePrices.vipCents;
      }
      return isLarge ? livePrices.largeCents : livePrices.standardCents;
    }

    if (tier === "VIP") {
      return STANDARD_ADVANCE_VIP_PRICE_CENTS;
    }
    return isLarge
      ? STANDARD_ADVANCE_LARGE_PRICE_CENTS
      : STANDARD_ADVANCE_STANDARD_PRICE_CENTS;
  }

  private effectiveChinChinTier(
    table: {
      chinChinTier?: ChinChinTier | string | null;
      tableLabel?: string | null;
      minPartySize?: number;
      maxPartySize: number;
      isVipLike?: boolean;
    },
    isClub = false,
  ): ChinChinTier {
    if (
      isClub &&
      (table.chinChinTier === "VIP" ||
        table.isVipLike === true ||
        this.isVipLikeReservableTable(table))
    ) {
      return "VIP";
    }
    if (
      table.chinChinTier === "LARGE" ||
      table.maxPartySize >= LARGE_TABLE_MIN_CAPACITY
    ) {
      return "LARGE";
    }
    return "STANDARD";
  }

  private async getEffectiveLivePricingBoostForSlot(
    venueId: string,
    type: "ADVANCE" | "LIVE",
    startAt: Date,
    configuredBoost: unknown,
    manualLiveBoost: boolean,
  ): Promise<LivePricingBoost> {
    const normalizedConfiguredBoost =
      this.normalizeConfiguredLivePricingPackage(configuredBoost);
    if (type !== "LIVE") {
      return "DEFAULT";
    }

    if (manualLiveBoost && await this.venueHasEventForLiveBusinessDay(venueId, startAt)) {
      return "PREMIUM_EVENT";
    }
    return this.getAutomaticLivePricingBoostForSlot(
      venueId,
      startAt,
      normalizedConfiguredBoost === "PREMIUM",
    );
  }

  private async getAutomaticLivePricingBoostForSlot(
    venueId: string,
    startAt: Date,
    hasPremiumPricingPackage = false,
  ): Promise<LivePricingBoost> {
    const isPremiumLiveDay = this.isPremiumLiveBusinessDay(startAt);
    const hasEvent = await this.venueHasEventForLiveBusinessDay(
      venueId,
      startAt,
    );

    if (!isPremiumLiveDay || !hasEvent) {
      return "DEFAULT";
    }

    return hasPremiumPricingPackage ? "PREMIUM_EVENT" : "EVENT";
  }

  private async venueHasEventForLiveBusinessDay(
    venueId: string,
    startAt: Date,
  ) {
    const panel = await this.prisma.venueChinChinPanel.findUnique({
      where: { venueId },
      select: {
        hasEvent: true,
        events: true,
        eventDay: true,
      },
    });

    if (!panel?.hasEvent) {
      return false;
    }

    const eventDateKeys = new Set(
      this.panelLiveEvents(panel.events).map((event) => event.day),
    );
    if (!eventDateKeys.size && panel.eventDay?.trim()) {
      eventDateKeys.add(panel.eventDay.trim());
    }

    if (!eventDateKeys.size) {
      return false;
    }

    return eventDateKeys.has(this.zagrebDateKey(startAt));
  }

  private panelLiveEvents(value: Prisma.JsonValue | null): PanelLiveEvent[] {
    if (!Array.isArray(value)) {
      return [];
    }

    return value
      .map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return null;
        }

        const item = entry as Record<string, unknown>;
        const day = item.day?.toString().trim() || "";
        if (!day) {
          return null;
        }

        return {
          day,
        };
      })
      .filter((event): event is PanelLiveEvent => event !== null);
  }

  private async getApprovedChinChinTables(venueId: string) {
    const project = await this.prisma.spaceLayoutProject.findFirst({
      where: { venueId, status: SpaceLayoutStatus.APPROVED },
      orderBy: [{ approvedAt: "desc" }, { updatedAt: "desc" }],
    });

    const savedLayout = this.asJsonObject(project?.savedLayout ?? null);
    const layout = this.asJsonObject(savedLayout?.layout ?? null);
    const rooms = Array.isArray(layout?.rooms) ? layout.rooms : [];

    if (!project || !layout || !rooms.length) {
      throw new NotFoundException("Approved venue layout was not found.");
    }

    const tables: ReservableTable[] = [];
    for (let roomIndex = 0; roomIndex < rooms.length; roomIndex++) {
      const room = rooms[roomIndex];
      if (typeof room !== "object" || !room || Array.isArray(room)) {
        continue;
      }

      const roomMap = room as Record<string, unknown>;
      if (this.isRoomHidden(roomMap)) {
        continue;
      }
      const roomLabel =
        roomMap.roomLabel?.toString().trim() || `Prostorija ${roomIndex + 1}`;
      const roomTables = Array.isArray(roomMap.tables) ? roomMap.tables : [];
      for (const table of roomTables) {
        if (typeof table !== "object" || !table || Array.isArray(table)) {
          continue;
        }

        const tableMap = table as Record<string, unknown>;
        const tableId = tableMap.id?.toString();
        if (!tableId) {
          continue;
        }

        const tablePhotoId = tableMap.tablePhotoId?.toString().trim() ?? "";
        const isChinChinTable =
          tableMap.tableRole === "CHIN_CHIN_TABLE" &&
          tablePhotoId.length > 0 &&
          !tablePhotoId.includes("change-request-photo");
        if (!isChinChinTable) {
          continue;
        }

        tables.push({
          tableId,
          tableLabel: tableMap.label?.toString() || tableId,
          roomLabel,
          chinChinTier: this.chinChinTierFrom(tableMap),
          minPartySize: this.minPartySizeFrom(tableMap),
          maxPartySize: this.maxPartySizeFrom(tableMap),
          isVipLike: this.isVipLikeTable(tableMap),
          reservable: tableMap.reservable !== false,
        });
      }
    }

    return tables;
  }

  private isRoomHidden(room: Record<string, unknown>) {
    return (
      room.hidden === true ||
      room.disabled === true ||
      typeof room.disabledAt === "string"
    );
  }

  private async venueHasApprovedLayout(venueId: string) {
    const approvedProject = await this.prisma.spaceLayoutProject.findFirst({
      where: { venueId, status: SpaceLayoutStatus.APPROVED },
      select: { id: true },
    });

    return approvedProject !== null;
  }

  private async venueHasApprovedDocuments(venueId: string) {
    const approvedRequest = await this.prisma.venueDocumentRequest.findFirst({
      where: { venueId, status: VenueDocumentStatus.APPROVED },
      select: { id: true },
    });

    return approvedRequest !== null;
  }

  private normalizeLivePricingBoost(value: unknown): LivePricingBoost {
    const boost = value?.toString().trim().toUpperCase();
    if (boost === "PREMIUM_EVENT") {
      return "PREMIUM_EVENT";
    }
    if (boost === "PREMIUM_STRONG_DAY") {
      return "PREMIUM_STRONG_DAY";
    }
    if (boost === "EVENT") {
      return "EVENT";
    }
    if (boost === "STRONG_DAY") {
      return "STRONG_DAY";
    }
    return "DEFAULT";
  }

  private normalizeConfiguredLivePricingPackage(
    value: unknown,
  ): ConfiguredLivePricingPackage {
    const boost = value?.toString().trim().toUpperCase();
    return boost === "PREMIUM" ? "PREMIUM" : "DEFAULT";
  }

  private effectiveConfiguredLivePricingPackage(venue: {
    livePricingBoost?: string | null;
    venueType?: string | null;
  }): ConfiguredLivePricingPackage {
    return this.normalizeVenueType(venue.venueType) === "CLUB"
      ? "PREMIUM"
      : "DEFAULT";
  }

  private normalizeVenueType(value?: string | null) {
    const normalized = value?.trim().toUpperCase();
    return normalized === "CLUB" || normalized === "NIGHT_CAFFE"
      ? normalized
      : "NIGHT_CAFFE";
  }

  private livePricingForBoost(value: unknown, venueType?: string | null) {
    const pricing =
      this.normalizeVenueType(venueType) === "CLUB"
        ? CLUB_LIVE_PRICING_BOOSTS
        : NIGHT_CAFFE_LIVE_PRICING_BOOSTS;
    return pricing[this.normalizeLivePricingBoost(value)];
  }

  private async assertAdminPassword(adminUserId: string, password: string) {
    const admin = await this.prisma.user.findUnique({
      where: { id: adminUserId },
      select: {
        id: true,
        role: true,
        passwordHash: true,
      },
    });

    if (
      !admin ||
      admin.role !== UserRole.ADMIN ||
      !(await bcrypt.compare(password, admin.passwordHash))
    ) {
      throw new UnauthorizedException("Admin password is not valid.");
    }
  }

  private findBlockingReservations(
    venueId: string,
    startAt: Date,
    endAt: Date,
    tableIdentity?: {
      tableId?: string | null;
      tableLabel?: string | null;
      roomLabel?: string | null;
    },
    excludeReservationId?: string,
  ) {
    const now = new Date();
    const dayStart = this.startOfLocalCalendarDay(startAt);
    const dayEnd = new Date(dayStart);
    dayEnd.setDate(dayEnd.getDate() + 1);
    const tableKeys = tableIdentity
      ? new Set(
          this.tableIdentityKeys(
            tableIdentity.tableId,
            tableIdentity.tableLabel,
            tableIdentity.roomLabel,
          ),
        )
      : null;

    return this.prisma.reservation
      .findMany({
        where: {
          ...(excludeReservationId
            ? { id: { not: excludeReservationId } }
            : {}),
          venueId,
          AND: [
            {
              OR: [
                {
                  status: ReservationStatus.PENDING_VENUE_CONFIRMATION,
                  OR: [
                    { confirmationExpiresAt: null },
                    { confirmationExpiresAt: { gt: now } },
                  ],
                },
                {
                  status: {
                    in: [
                      ReservationStatus.CONFIRMED,
                      ReservationStatus.RESERVED,
                      ReservationStatus.CHECK_IN_PENDING,
                      ReservationStatus.CHECKED_IN,
                      ReservationStatus.SEATED,
                    ],
                  },
                },
              ],
            },
            {
              OR: [
                {
                  timeSlotStart: {
                    gte: dayStart,
                    lt: dayEnd,
                  },
                },
                {
                  status: {
                    in: [
                      ReservationStatus.CHECKED_IN,
                      ReservationStatus.SEATED,
                    ],
                  },
                },
              ],
            },
          ],
        },
      })
      .then((reservations) =>
        reservations
          .filter((reservation) => {
            const blockEnd = this.effectiveReservationBlockEnd(reservation);
            return (
              this.isSameLocalCalendarDay(reservation.timeSlotStart, startAt) ||
              blockEnd.getTime() > startAt.getTime()
            );
          })
          .filter((reservation) => {
            if (!tableKeys) {
              return true;
            }
            return this.hasSharedTableIdentity(
              tableKeys,
              this.tableIdentityKeys(
                reservation.tableId,
                reservation.tableLabel,
                reservation.roomLabel,
              ),
            );
          }),
      );
  }

  private async assertSingleActiveCustomerReservationPerDay(
    dto: CreateReservationDto,
    startAt: Date,
    customerId?: string,
  ) {
    const normalizedCustomerId = customerId?.trim();
    const normalizedEmail = dto.customerEmail?.trim().toLowerCase();
    const normalizedPhone = dto.customerPhone?.trim();
    const customerFilters: Prisma.ReservationWhereInput[] = normalizedCustomerId
      ? [
          { customerId: normalizedCustomerId },
          ...(normalizedPhone ? [{ customerPhone: normalizedPhone }] : []),
        ]
      : [
          ...(normalizedEmail ? [{ customerEmail: normalizedEmail }] : []),
          ...(normalizedPhone ? [{ customerPhone: normalizedPhone }] : []),
        ];

    if (!customerFilters.length) {
      return;
    }

    const dayStart = this.startOfLocalCalendarDay(startAt);
    const dayEnd = new Date(dayStart);
    dayEnd.setDate(dayEnd.getDate() + 1);

    const existing = await this.prisma.reservation.findFirst({
      where: {
        OR: customerFilters,
        timeSlotStart: {
          gte: dayStart,
          lt: dayEnd,
        },
        status: {
          in: [
            ReservationStatus.PENDING_VENUE_CONFIRMATION,
            ReservationStatus.CONFIRMED,
            ReservationStatus.RESERVED,
            ReservationStatus.CHECK_IN_PENDING,
            ReservationStatus.CHECKED_IN,
            ReservationStatus.SEATED,
          ],
        },
      },
      select: {
        id: true,
        venueId: true,
        timeSlotStart: true,
        venue: {
          select: {
            name: true,
          },
        },
      },
    });

    if (existing) {
      throw new ConflictException({
        code: "CUSTOMER_ACTIVE_RESERVATION_FOR_DAY",
        message: "Customer already has an active reservation for this day.",
        reservationId: existing.id,
        venueId: existing.venueId,
        venueName: existing.venue.name,
        reservationDate: existing.timeSlotStart,
      });
    }
  }

  private effectiveReservationBlockEnd(reservation: {
    status: ReservationStatus;
    timeSlotStart: Date;
    timeSlotEnd: Date;
    customerCheckedInAt?: Date | null;
  }) {
    if (
      reservation.status === ReservationStatus.CHECKED_IN ||
      reservation.status === ReservationStatus.SEATED
    ) {
      return this.nightLockUntil(
        reservation.timeSlotStart,
        reservation.customerCheckedInAt,
      );
    }

    return reservation.timeSlotEnd;
  }

  private nightLockUntil(startAt: Date, customerCheckedInAt?: Date | null) {
    const lockEnd = new Date(startAt);
    lockEnd.setDate(lockEnd.getDate() + 1);
    lockEnd.setHours(customerCheckedInAt ? 6 : 8, 0, 0, 0);
    return lockEnd;
  }

  private customerCheckInOpensAt(startAt: Date) {
    return new Date(
      startAt.getTime() -
        ADVANCE_CUSTOMER_CHECK_IN_OPENS_BEFORE_MINUTES * 60 * 1000,
    );
  }

  private customerCheckInClosesAt(startAt: Date) {
    return new Date(
      startAt.getTime() -
        (ADVANCE_CUSTOMER_CHECK_IN_OPENS_BEFORE_MINUTES -
          ADVANCE_CUSTOMER_CHECK_IN_WINDOW_MINUTES) *
          60 *
          1000,
    );
  }

  private customerCheckInWindowFor(startAt: Date, referenceAt: Date) {
    const checkInOpensAt = this.customerCheckInOpensAt(startAt);
    const checkInClosesAt = this.customerCheckInClosesAt(startAt);
    if (
      checkInClosesAt.getTime() <= referenceAt.getTime() &&
      startAt.getTime() > referenceAt.getTime()
    ) {
      const lateCheckInClosesAt = new Date(
        referenceAt.getTime() +
          ADVANCE_CUSTOMER_CHECK_IN_WINDOW_MINUTES * 60 * 1000,
      );
      return {
        checkInOpensAt: referenceAt,
        checkInClosesAt:
          lateCheckInClosesAt.getTime() < startAt.getTime()
            ? lateCheckInClosesAt
            : startAt,
      };
    }

    return { checkInOpensAt, checkInClosesAt };
  }

  private effectiveCustomerCheckInOpensAt(reservation: {
    type?: ReservationType;
    timeSlotStart: Date;
    checkInOpensAt: Date | null;
    checkInClosesAt: Date | null;
    createdAt: Date;
  }) {
    if (reservation.type === ReservationType.LIVE) {
      return reservation.checkInOpensAt ?? reservation.timeSlotStart;
    }

    const checkInClosesAt =
      reservation.checkInClosesAt ??
      this.customerCheckInClosesAt(reservation.timeSlotStart);
    if (
      checkInClosesAt.getTime() <= reservation.createdAt.getTime() &&
      reservation.timeSlotStart.getTime() > reservation.createdAt.getTime()
    ) {
      return reservation.createdAt;
    }

    return (
      reservation.checkInOpensAt ??
      this.customerCheckInOpensAt(reservation.timeSlotStart)
    );
  }

  private effectiveCustomerCheckInClosesAt(reservation: {
    type?: ReservationType;
    timeSlotStart: Date;
    checkInOpensAt: Date | null;
    checkInClosesAt: Date | null;
    createdAt: Date;
  }) {
    if (reservation.type === ReservationType.LIVE) {
      return (
        reservation.checkInClosesAt ??
        this.nightLockUntil(reservation.timeSlotStart)
      );
    }

    const checkInClosesAt =
      reservation.checkInClosesAt ??
      this.customerCheckInClosesAt(reservation.timeSlotStart);
    if (
      checkInClosesAt.getTime() <= reservation.createdAt.getTime() &&
      reservation.timeSlotStart.getTime() > reservation.createdAt.getTime()
    ) {
      const lateCheckInClosesAt = new Date(
        reservation.createdAt.getTime() +
          ADVANCE_CUSTOMER_CHECK_IN_WINDOW_MINUTES * 60 * 1000,
      );
      return lateCheckInClosesAt.getTime() < reservation.timeSlotStart.getTime()
        ? lateCheckInClosesAt
        : reservation.timeSlotStart;
    }

    return checkInClosesAt;
  }

  private effectiveCustomerCheckInWindow(reservation: {
    type?: ReservationType;
    timeSlotStart: Date;
    checkInOpensAt: Date | null;
    checkInClosesAt: Date | null;
    createdAt: Date;
  }) {
    const opensAt = this.effectiveCustomerCheckInOpensAt(reservation);
    const closesAt = this.effectiveCustomerCheckInClosesAt(reservation);
    return {
      opensAt: opensAt.getTime() > closesAt.getTime() ? closesAt : opensAt,
      closesAt,
    };
  }

  private chinChinTierFrom(tableMap: Record<string, unknown>) {
    const tier = tableMap.chinChinTier?.toString().trim().toUpperCase();
    if (tier === "VIP") {
      return "VIP" as const;
    }

    if (tier === "LARGE") {
      return "LARGE" as const;
    }

    if (this.numberFrom(tableMap.maxPartySize, 4) >= LARGE_TABLE_MIN_CAPACITY) {
      return "LARGE" as const;
    }

    return "STANDARD" as const;
  }

  private isVipLikeTable(tableMap: Record<string, unknown>) {
    const tier = tableMap.chinChinTier?.toString().trim().toUpperCase();
    const label = tableMap.label?.toString().trim().toUpperCase() ?? "";
    const seats = this.numberFrom(tableMap.seats, 0);
    const minPartySize = this.numberFrom(tableMap.minPartySize, 0);
    const maxPartySize = this.numberFrom(tableMap.maxPartySize, 0);
    return (
      tier === "VIP" ||
      label === "VIP" ||
      label.startsWith("VIP ") ||
      (minPartySize >= 6 && maxPartySize >= 12) ||
      seats >= 12
    );
  }

  private isVipLikeReservableTable(table: {
    tableLabel?: string | null;
    minPartySize?: number;
    maxPartySize: number;
  }) {
    const label = table.tableLabel?.trim().toUpperCase() ?? "";
    return (
      label === "VIP" ||
      label.startsWith("VIP ") ||
      ((table.minPartySize ?? 0) >= 6 && table.maxPartySize >= 12)
    );
  }

  private maxPartySizeFrom(tableMap: Record<string, unknown>) {
    const tier = this.chinChinTierFrom(tableMap);
    const fallback =
      tier === "VIP" ? 12 : tier === "LARGE" ? LARGE_TABLE_MIN_CAPACITY : 4;
    return Math.max(fallback, this.numberFrom(tableMap.maxPartySize, fallback));
  }

  private minPartySizeFrom(tableMap: Record<string, unknown>) {
    const tier = this.chinChinTierFrom(tableMap);
    const fallback = tier === "VIP" ? 6 : tier === "LARGE" ? 4 : 2;
    return Math.max(fallback, this.numberFrom(tableMap.minPartySize, fallback));
  }

  private assertReservationWindow(startMinutes: number, endMinutes: number) {
    if (
      startMinutes < RESERVATION_WINDOW_MIN_START_MINUTES ||
      endMinutes > RESERVATION_WINDOW_MAX_END_MINUTES ||
      endMinutes < startMinutes
    ) {
      throw new BadRequestException(
        "Vrijeme rezervacija mora biti između 12:00 i 02:00 sljedećeg dana.",
      );
    }
  }

  private assertLiveReservationWindow(
    startMinutes: number,
    endMinutes: number,
  ) {
    if (
      startMinutes < LIVE_START_WINDOW_START_MINUTES ||
      endMinutes > LIVE_START_WINDOW_END_MINUTES ||
      endMinutes < startMinutes
    ) {
      throw new BadRequestException(
        "Vrijeme live rezervacija mora biti između 18:00 i 02:00 sljedećeg dana.",
      );
    }
  }

  private assertAdvanceReservationHorizon(
    reservationType: "ADVANCE" | "LIVE",
    startAt: Date,
  ) {
    if (reservationType !== "ADVANCE") {
      return;
    }

    const latestAllowedStart = new Date(
      Date.now() + MAX_ADVANCE_RESERVATION_DAYS * 24 * 60 * 60 * 1000,
    );
    if (startAt.getTime() > latestAllowedStart.getTime()) {
      throw new BadRequestException(
        "Advance reservations can be made up to 7 days in advance.",
      );
    }
  }

  private formatMinutes(totalMinutes: number) {
    const normalizedMinutes = totalMinutes % (24 * 60);
    const hour = Math.floor(normalizedMinutes / 60)
      .toString()
      .padStart(2, "0");
    const minute = (normalizedMinutes % 60).toString().padStart(2, "0");
    return `${hour}:${minute}`;
  }

  private formatDistanceKm(distanceMeters: number) {
    const kilometers = distanceMeters / 1000;
    return Number.isInteger(kilometers)
      ? `${kilometers} km`
      : `${kilometers.toFixed(1)} km`;
  }

  private liveStartWindowStatus(
    liveReservationWindowStartMinutes = LIVE_START_WINDOW_START_MINUTES,
    liveReservationWindowEndMinutes = LIVE_START_WINDOW_END_MINUTES,
    now = new Date(),
  ) {
    const startMinutes = this.effectiveLiveStartMinutes(
      liveReservationWindowStartMinutes,
    );
    const endMinutes = this.effectiveLiveEndMinutes(
      liveReservationWindowEndMinutes,
    );
    const enforced = true;
    return {
      enforced,
      startMinutes,
      endMinutes,
      graceEndMinutes: endMinutes + LIVE_END_GRACE_MINUTES,
      startLabel: this.formatMinutes(startMinutes),
      endLabel: this.formatMinutes(endMinutes),
      graceEndLabel: this.formatMinutes(endMinutes + LIVE_END_GRACE_MINUTES),
      canStartNow:
        this.isMinuteInsideWindow(
          this.zagrebReservationWindowMinutes(now, startMinutes, endMinutes),
          startMinutes,
          endMinutes,
        ),
      message: this.liveStartWindowMessage(startMinutes, endMinutes),
    };
  }

  private assertLiveStartWindowAllowed(
    liveReservationWindowStartMinutes: number,
    liveReservationWindowEndMinutes: number,
    now = new Date(),
  ) {
    const status = this.liveStartWindowStatus(
      liveReservationWindowStartMinutes,
      liveReservationWindowEndMinutes,
      now,
    );
    if (!status.canStartNow) {
      throw new BadRequestException(status.message);
    }
  }

  private liveStartWindowMessage(
    startMinutes = LIVE_START_WINDOW_START_MINUTES,
    endMinutes = LIVE_START_WINDOW_END_MINUTES,
  ) {
    return `Live sesiju možete pokrenuti od ${this.formatMinutes(
      startMinutes,
    )} do ${this.formatMinutes(
      endMinutes,
    )}. Ako live ostane uključen, automatski se gasi u ${this.formatMinutes(
      endMinutes,
    )}.`;
  }

  private isMinuteInsideWindow(
    minuteOfDay: number,
    startMinutes: number,
    endMinutes: number,
  ) {
    if (startMinutes === endMinutes) {
      return false;
    }

    if (startMinutes <= endMinutes) {
      return minuteOfDay >= startMinutes && minuteOfDay < endMinutes;
    }

    return minuteOfDay >= startMinutes || minuteOfDay < endMinutes;
  }

  private effectiveLiveEndMinutes(
    liveReservationWindowEndMinutes = LIVE_START_WINDOW_END_MINUTES,
  ) {
    return Math.min(
      LIVE_START_WINDOW_END_MINUTES,
      Math.max(0, liveReservationWindowEndMinutes),
    );
  }

  private effectiveLiveStartMinutes(
    liveReservationWindowStartMinutes = LIVE_START_WINDOW_START_MINUTES,
  ) {
    return Math.max(
      LIVE_START_WINDOW_START_MINUTES,
      Math.min(
        LIVE_START_WINDOW_END_MINUTES - 1,
        liveReservationWindowStartMinutes,
      ),
    );
  }

  private zagrebReservationWindowMinutes(
    value: Date,
    windowStartMinutes: number,
    windowEndMinutes: number,
  ) {
    const minutes = this.zagrebMinutesOfDay(value);
    if (
      windowEndMinutes > 24 * 60 &&
      minutes < windowStartMinutes &&
      minutes < windowEndMinutes % (24 * 60)
    ) {
      return minutes + 24 * 60;
    }

    return minutes;
  }

  private isVenueLiveWithinGraceWindow(
    venue: {
      isLive: boolean;
      liveStartedAt?: Date | null;
      liveReservationWindowEndMinutes?: number | null;
    },
    now = new Date(),
  ) {
    if (!venue.isLive || !venue.liveStartedAt) {
      return false;
    }

    const liveDayStart = this.startOfLocalCalendarDay(venue.liveStartedAt);
    const nowDayStart = this.startOfLocalCalendarDay(now);
    const daysSinceLiveStarted = Math.round(
      (nowDayStart.getTime() - liveDayStart.getTime()) / 86400000,
    );
    if (daysSinceLiveStarted < 0) {
      return false;
    }

    const minutesSinceLiveDayStart =
      daysSinceLiveStarted * 24 * 60 + this.zagrebMinutesOfDay(now);
    const liveEndWithGraceMinutes =
      this.effectiveLiveEndMinutes(
        venue.liveReservationWindowEndMinutes ?? LIVE_START_WINDOW_END_MINUTES,
      ) + LIVE_END_GRACE_MINUTES;

    return minutesSinceLiveDayStart < liveEndWithGraceMinutes;
  }

  private isNightLocked(reservation: {
    status: ReservationStatus;
    timeSlotStart: Date;
    customerCheckedInAt?: Date | null;
  }) {
    if (
      reservation.status !== ReservationStatus.CHECKED_IN &&
      reservation.status !== ReservationStatus.SEATED
    ) {
      return false;
    }

    return (
      this.nightLockUntil(
        reservation.timeSlotStart,
        reservation.customerCheckedInAt,
      ).getTime() > Date.now()
    );
  }

  private lockedUntilForReservation(reservation: {
    status: ReservationStatus;
    timeSlotStart: Date;
    customerCheckedInAt?: Date | null;
  }) {
    if (
      reservation.status !== ReservationStatus.CHECKED_IN &&
      reservation.status !== ReservationStatus.SEATED
    ) {
      return null;
    }

    return this.nightLockUntil(
      reservation.timeSlotStart,
      reservation.customerCheckedInAt,
    );
  }

  private async releaseExpiredReservationLocks(venueId: string) {
    await this.notifyDueCustomerCheckInReminders(venueId);
    await this.releaseExpiredVenueConfirmationRequests(venueId);
    await this.releaseExpiredArrivalLocks(venueId);
    await this.releaseExpiredNightLocks(venueId);
    return this.autoDisableVenueLiveIfNeeded(venueId, "scheduled_cleanup");
  }

  private async autoDisableVenueLiveIfNeeded(venueId: string, trigger: string) {
    const venue = await this.prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        id: true,
        isLive: true,
        liveChinChinTableIds: true,
        liveStartedAt: true,
        liveReservationWindowEndMinutes: true,
      },
    });

    if (!venue?.isLive) {
      return null;
    }

    if (!(await this.venueHasEventForLiveBusinessDay(venueId, new Date()))) {
      return this.disableVenueLive(
        venueId,
        "live_auto_disabled_no_event_today",
        trigger,
      );
    }

    const liveTableIds = this.uniqueNonEmptyStrings(
      this.jsonStringArray(venue.liveChinChinTableIds),
    );

    if (
      !this.isVenueLiveWithinGraceWindow({
        isLive: venue.isLive,
        liveStartedAt: venue.liveStartedAt,
        liveReservationWindowEndMinutes: venue.liveReservationWindowEndMinutes,
      })
    ) {
      return this.disableVenueLive(
        venueId,
        "live_auto_disabled_after_grace_window",
        trigger,
        {
          liveStartedAt: venue.liveStartedAt,
          liveReservationWindowEndMinutes:
            venue.liveReservationWindowEndMinutes,
          graceMinutes: LIVE_END_GRACE_MINUTES,
        },
      );
    }

    if (!liveTableIds.length) {
      return this.disableVenueLive(
        venueId,
        "live_auto_disabled_no_live_tables",
        trigger,
      );
    }

    const freeLiveTableCount = await this.countFreeLiveTables(
      venueId,
      liveTableIds,
    );

    if (freeLiveTableCount === 0) {
      return this.disableVenueLive(
        venueId,
        "live_auto_disabled_no_free_tables",
        trigger,
      );
    }

    return null;
  }

  private async countFreeLiveTables(venueId: string, liveTableIds: string[]) {
    const now = new Date();
    const dayStart = this.startOfLocalCalendarDay(now);
    const dayEnd = new Date(dayStart);
    dayEnd.setDate(dayEnd.getDate() + 1);
    const reservedTables = await this.prisma.reservation.findMany({
      where: {
        venueId,
        type: ReservationType.LIVE,
        status: {
          in: [
            ReservationStatus.PENDING_VENUE_CONFIRMATION,
            ReservationStatus.CONFIRMED,
            ReservationStatus.RESERVED,
            ReservationStatus.CHECK_IN_PENDING,
            ReservationStatus.CHECKED_IN,
            ReservationStatus.SEATED,
          ],
        },
        OR: [
          {
            timeSlotStart: {
              gte: dayStart,
              lt: dayEnd,
            },
          },
          {
            status: {
              in: [ReservationStatus.CHECKED_IN, ReservationStatus.SEATED],
            },
          },
        ],
      },
      select: { tableId: true },
      take: 500,
    });

    const reservedTableIds = new Set(
      reservedTables
        .map((reservation) => this.normalizeTableIdentity(reservation.tableId))
        .filter(Boolean),
    );

    return liveTableIds.filter(
      (tableId) => !reservedTableIds.has(this.normalizeTableIdentity(tableId)),
    ).length;
  }

  private async disableVenueLive(
    venueId: string,
    reason: string,
    trigger: string,
    details: Record<string, unknown> = {},
  ) {
    const now = new Date();
    const updated = await this.prisma.venue.updateMany({
      where: { id: venueId, isLive: true },
      data: {
        isLive: false,
        manualLiveBoost: false,
        liveEndedAt: now,
      },
    });

    if (updated.count !== 1) {
      return null;
    }

    this.logger.log(
      `[venue-live] auto disabled venueId=${venueId} reason=${reason} trigger=${trigger} details=${JSON.stringify(details)}`,
    );
    void this.emitVenueLiveSync(venueId, reason);

    return reason;
  }

  private async notifyDueCustomerCheckInReminders(venueId: string) {
    const now = new Date();
    await this.notifyDueCustomerCheckInFinalReminders(venueId, now);

    const latestRelevantStart = new Date(
      now.getTime() +
        ADVANCE_CUSTOMER_CHECK_IN_OPENS_BEFORE_MINUTES * 60 * 1000,
    );
    const candidates = await this.prisma.reservation.findMany({
      where: {
        venueId,
        checkInReminderSentAt: null,
        checkInFinalReminderSentAt: null,
        type: ReservationType.ADVANCE,
        status: {
          in: [ReservationStatus.CONFIRMED, ReservationStatus.RESERVED],
        },
        customerCheckedInAt: null,
        timeSlotStart: {
          gte: now,
          lte: latestRelevantStart,
        },
      },
      include: { venue: true },
      take: 100,
      orderBy: { timeSlotStart: "asc" },
    });

    for (const reservation of candidates) {
      const { opensAt, closesAt } =
        this.effectiveCustomerCheckInWindow(reservation);
      if (
        now.getTime() < opensAt.getTime() ||
        now.getTime() > closesAt.getTime()
      ) {
        continue;
      }

      const locked = await this.prisma.reservation.updateMany({
        where: {
          id: reservation.id,
          checkInReminderSentAt: null,
          checkInFinalReminderSentAt: null,
          type: ReservationType.ADVANCE,
          customerCheckedInAt: null,
          status: {
            in: [ReservationStatus.CONFIRMED, ReservationStatus.RESERVED],
          },
        },
        data: { checkInReminderSentAt: now },
      });

      if (locked.count !== 1) {
        continue;
      }

      await this.notifyCustomer(reservation, {
        title: "Potvrdi dolazak",
        body: "Potvrdi dolazak u aplikaciji.",
        type: "reservation_check_in_reminder",
      });
    }
  }

  private async notifyDueCustomerCheckInFinalReminders(
    venueId: string,
    now: Date,
  ) {
    const latestRelevantStart = new Date(
      now.getTime() +
        ADVANCE_CUSTOMER_CHECK_IN_OPENS_BEFORE_MINUTES * 60 * 1000,
    );
    const candidates = await this.prisma.reservation.findMany({
      where: {
        venueId,
        checkInFinalReminderSentAt: null,
        type: ReservationType.ADVANCE,
        status: {
          in: [ReservationStatus.CONFIRMED, ReservationStatus.RESERVED],
        },
        customerCheckedInAt: null,
        timeSlotStart: {
          gte: now,
          lte: latestRelevantStart,
        },
      },
      include: { venue: true },
      take: 100,
      orderBy: { timeSlotStart: "asc" },
    });

    for (const reservation of candidates) {
      const { opensAt, closesAt } =
        this.effectiveCustomerCheckInWindow(reservation);
      const millisecondsUntilClose = closesAt.getTime() - now.getTime();
      if (
        now.getTime() < opensAt.getTime() ||
        millisecondsUntilClose < 0 ||
        millisecondsUntilClose >
          ADVANCE_CUSTOMER_CHECK_IN_FINAL_REMINDER_BEFORE_MINUTES * 60 * 1000
      ) {
        continue;
      }

      const updateData: Prisma.ReservationUpdateManyMutationInput = {
        checkInFinalReminderSentAt: now,
      };
      if (!reservation.checkInReminderSentAt) {
        updateData.checkInReminderSentAt = now;
      }

      const locked = await this.prisma.reservation.updateMany({
        where: {
          id: reservation.id,
          checkInFinalReminderSentAt: null,
          type: ReservationType.ADVANCE,
          customerCheckedInAt: null,
          status: {
            in: [ReservationStatus.CONFIRMED, ReservationStatus.RESERVED],
          },
        },
        data: updateData,
      });

      if (locked.count !== 1) {
        continue;
      }

      await this.notifyCustomer(reservation, {
        title: "Još 10 minuta za potvrdu dolaska",
        body: "Potvrdi dolazak u aplikaciji. Nakon isteka rezervacija se otkazuje i zadržava se 50% naknade.",
        type: "reservation_check_in_final_reminder",
      });
    }
  }

  private async releaseExpiredVenueConfirmationRequests(venueId: string) {
    const now = new Date();
    const expiredReservations = await this.prisma.reservation.findMany({
      where: {
        venueId,
        status: ReservationStatus.PENDING_VENUE_CONFIRMATION,
        OR: [
          {
            type: ReservationType.LIVE,
            OR: [
              { confirmationExpiresAt: { lt: now } },
              {
                confirmationExpiresAt: null,
                timeSlotEnd: { lt: now },
              },
            ],
          },
          {
            type: ReservationType.ADVANCE,
            timeSlotStart: { lte: now },
          },
        ],
      },
      select: { id: true },
    });

    if (!expiredReservations.length) {
      return;
    }

    await this.prisma.reservation.updateMany({
      where: {
        id: { in: expiredReservations.map((reservation) => reservation.id) },
      },
      data: {
        status: ReservationStatus.EXPIRED,
        releasedAt: now,
      },
    });

    await Promise.all(
      expiredReservations.map((reservation) =>
        this.paymentsService.voidForInactiveReservation(
          reservation.id,
          "Venue confirmation window expired.",
        ),
      ),
    );
  }

  private async releaseExpiredArrivalLocks(venueId: string) {
    const now = new Date();
    const latestRelevantAdvanceStart = new Date(
      now.getTime() +
        ADVANCE_CUSTOMER_CHECK_IN_OPENS_BEFORE_MINUTES * 60 * 1000,
    );
    const candidateReservations = await this.prisma.reservation.findMany({
      where: {
        venueId,
        OR: [
          { arrivalDeadlineAt: { lt: now } },
          {
            arrivalDeadlineAt: null,
            timeSlotEnd: { lt: now },
          },
          {
            type: ReservationType.ADVANCE,
            timeSlotStart: { lte: latestRelevantAdvanceStart },
          },
        ],
        status: {
          in: [
            ReservationStatus.CONFIRMED,
            ReservationStatus.RESERVED,
            ReservationStatus.CHECK_IN_PENDING,
          ],
        },
      },
      select: {
        id: true,
        type: true,
        tableLabel: true,
        timeSlotStart: true,
        timeSlotEnd: true,
        checkInOpensAt: true,
        checkInClosesAt: true,
        arrivalDeadlineAt: true,
        feeCents: true,
        refundCents: true,
        currency: true,
        customerEmail: true,
        customerCheckedInAt: true,
        checkedInAt: true,
        seatedAt: true,
        createdAt: true,
        venue: {
          select: { name: true },
        },
      },
    });
    const expiredReservations = candidateReservations.filter((reservation) => {
      if (reservation.type === ReservationType.LIVE) {
        return false;
      }

      if (reservation.checkedInAt || reservation.seatedAt) {
        return false;
      }

      const hasCustomerCheckIn = Boolean(reservation.customerCheckedInAt);
      if (reservation.type === ReservationType.ADVANCE && hasCustomerCheckIn) {
        return false;
      }

      if (reservation.type === ReservationType.ADVANCE) {
        return (
          this.effectiveCustomerCheckInWindow(reservation).closesAt.getTime() <=
          now.getTime()
        );
      }

      if (reservation.arrivalDeadlineAt) {
        return reservation.arrivalDeadlineAt.getTime() < now.getTime();
      }

      return reservation.timeSlotEnd.getTime() < now.getTime();
    });

    if (!expiredReservations.length) {
      return;
    }

    await this.prisma.$transaction(
      expiredReservations.map((reservation) =>
        this.prisma.reservation.update({
          where: { id: reservation.id },
          data: {
            status: ReservationStatus.NO_SHOW,
            releasedAt: now,
            refundCents: this.noShowRefundCents(reservation),
          },
        }),
      ),
    );

    await Promise.all(
      expiredReservations.map(async (reservation) => {
        const refundCents = this.noShowRefundCents(reservation);
        await this.paymentsService.refundCapturedReservation(
          reservation.id,
          refundCents,
          "Reservation was released as no-show.",
        );
        await this.notifyCustomerNoShowRefundByEmail({
          ...reservation,
          refundCents,
        });
      }),
    );
  }

  private async releaseExpiredNightLocks(venueId: string) {
    const now = new Date();
    const nightLockedReservations = await this.prisma.reservation.findMany({
      where: {
        venueId,
        status: {
          in: [ReservationStatus.CHECKED_IN, ReservationStatus.SEATED],
        },
      },
      select: {
        id: true,
        timeSlotStart: true,
        customerCheckedInAt: true,
      },
    });

    const expiredIds = nightLockedReservations
      .filter(
        (reservation) =>
          this.nightLockUntil(
            reservation.timeSlotStart,
            reservation.customerCheckedInAt,
          ).getTime() <= now.getTime(),
      )
      .map((reservation) => reservation.id);

    if (!expiredIds.length) {
      return;
    }

    await this.prisma.reservation.updateMany({
      where: { id: { in: expiredIds } },
      data: {
        status: ReservationStatus.COMPLETED,
        releasedAt: now,
      },
    });
  }

  private unavailableReason(
    table: ReservableTable,
    partySize: number,
    reserved: boolean,
  ) {
    if (reserved) {
      return "RESERVED";
    }
    if (!table.reservable) {
      return "NOT_RESERVABLE";
    }
    if (partySize < table.minPartySize || partySize > table.maxPartySize) {
      return "CAPACITY_MISMATCH";
    }
    return null;
  }

  private isTableReservedByKeys(
    table: ReservableTable,
    reservedTableKeys: Set<string>,
  ) {
    return this.hasSharedTableIdentity(
      reservedTableKeys,
      this.tableIdentityKeys(table.tableId, table.tableLabel, table.roomLabel),
    );
  }

  private hasSharedTableIdentity(left: Set<string>, right: string[]) {
    return right.some((key) => left.has(key));
  }

  private tableIdentityKeys(
    tableId?: string | null,
    tableLabel?: string | null,
    roomLabel?: string | null,
  ) {
    const keys = new Set<string>();
    const normalizedTableId = tableId?.trim()
      ? this.normalizeTableIdentity(tableId)
      : "";
    const normalizedTableLabel = tableLabel?.trim()
      ? this.normalizeTableIdentity(tableLabel)
      : "";
    const normalizedRoomLabel = roomLabel?.trim()
      ? this.normalizeTableIdentity(roomLabel)
      : "";

    if (normalizedTableId) {
      keys.add(
        normalizedRoomLabel
          ? `room:${normalizedRoomLabel}|id:${normalizedTableId}`
          : `id:${normalizedTableId}`,
      );
      return [...keys];
    }

    if (normalizedRoomLabel && normalizedTableLabel) {
      keys.add(`room:${normalizedRoomLabel}|label:${normalizedTableLabel}`);
    }

    return [...keys];
  }

  private normalizeTableIdentity(value: string) {
    return value
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, "");
  }

  private isTerminalReservationStatus(status: ReservationStatus) {
    return (
      status === ReservationStatus.CANCELLED ||
      status === ReservationStatus.CANCELLED_BY_USER ||
      status === ReservationStatus.COMPLETED ||
      status === ReservationStatus.DECLINED ||
      status === ReservationStatus.EXPIRED ||
      status === ReservationStatus.NO_SHOW ||
      status === ReservationStatus.RELEASED
    );
  }

  private statusTimestampsAndRefunds(
    reservation: {
      type: ReservationType;
      status: ReservationStatus;
      feeCents: number;
      notes: string | null;
      customerCheckedInAt?: Date | null;
      checkedInAt?: Date | null;
      seatedAt?: Date | null;
    },
    nextStatus: ReservationStatus,
  ) {
    const now = new Date();
    const data: {
      checkedInAt?: Date;
      seatedAt?: Date;
      cancelledAt?: Date;
      releasedAt?: Date;
      confirmedAt?: Date;
      declinedAt?: Date;
      confirmationExpiresAt?: Date | null;
      refundCents?: number;
    } = {};

    if (nextStatus === ReservationStatus.CONFIRMED) {
      data.confirmedAt = now;
      data.confirmationExpiresAt = null;
    }

    if (nextStatus === ReservationStatus.DECLINED) {
      data.declinedAt = now;
      data.releasedAt = now;
      data.confirmationExpiresAt = null;
    }

    if (nextStatus === ReservationStatus.EXPIRED) {
      data.releasedAt = now;
      data.confirmationExpiresAt = null;
    }

    if (nextStatus === ReservationStatus.CHECKED_IN) {
      data.checkedInAt = now;
    }

    if (nextStatus === ReservationStatus.SEATED) {
      data.seatedAt = now;
      if (reservation.status !== ReservationStatus.CHECKED_IN) {
        data.checkedInAt = now;
      }
    }

    if (
      nextStatus === ReservationStatus.CANCELLED_BY_USER ||
      nextStatus === ReservationStatus.CANCELLED
    ) {
      data.cancelledAt = now;
      data.refundCents = this.refundForCancellation(reservation);
    }

    if (nextStatus === ReservationStatus.NO_SHOW) {
      data.releasedAt = now;
      data.refundCents = this.noShowRefundCents(reservation);
    }

    if (nextStatus === ReservationStatus.RELEASED) {
      data.releasedAt = now;
    }

    return data;
  }

  private refundForCancellation(reservation: {
    type: ReservationType;
    status: ReservationStatus;
    feeCents: number;
  }) {
    if (reservation.type === ReservationType.LIVE) {
      return 0;
    }

    if (
      reservation.status === ReservationStatus.CHECKED_IN ||
      reservation.status === ReservationStatus.SEATED
    ) {
      return 0;
    }

    return reservation.feeCents;
  }

  private noShowRefundCents(reservation: {
    type: ReservationType;
    feeCents: number;
    customerCheckedInAt?: Date | null;
    checkedInAt?: Date | null;
    seatedAt?: Date | null;
  }) {
    if (reservation.type === ReservationType.LIVE) {
      return 0;
    }

    const customerConfirmedArrival = Boolean(reservation.customerCheckedInAt);
    const venueConfirmedArrival = Boolean(
      reservation.checkedInAt || reservation.seatedAt,
    );
    if (!customerConfirmedArrival) {
      return Math.floor(reservation.feeCents * 0.5);
    }

    if (customerConfirmedArrival && !venueConfirmedArrival) {
      return 0;
    }

    return Math.floor(reservation.feeCents * 0.5);
  }

  private customerCancellationRefundCents(
    reservation: {
      status: ReservationStatus;
      timeSlotStart: Date;
      feeCents: number;
      refundCents: number;
      customerCheckedInAt: Date | null;
    },
    now: Date,
  ) {
    return Math.max(
      0,
      reservation.feeCents -
        this.customerCancellationChargeCents(reservation, now),
    );
  }

  private customerCancellationChargeCents(
    reservation: {
      status: ReservationStatus;
      timeSlotStart: Date;
      feeCents: number;
      refundCents: number;
      customerCheckedInAt: Date | null;
    },
    now: Date,
  ) {
    if (reservation.status === ReservationStatus.CANCELLED_BY_USER) {
      return Math.max(0, reservation.feeCents - reservation.refundCents);
    }

    if (
      reservation.status === ReservationStatus.PENDING_VENUE_CONFIRMATION ||
      reservation.status === ReservationStatus.REQUESTED
    ) {
      return 0;
    }

    if (
      reservation.customerCheckedInAt ||
      reservation.status === ReservationStatus.CHECK_IN_PENDING
    ) {
      return reservation.feeCents;
    }

    if (this.isSameLocalCalendarDay(now, reservation.timeSlotStart)) {
      return Math.floor(reservation.feeCents * 0.5);
    }

    return 0;
  }

  private isSameLocalCalendarDay(left: Date, right: Date) {
    const leftParts = this.zagrebDateParts(left);
    const rightParts = this.zagrebDateParts(right);
    return (
      leftParts.year === rightParts.year &&
      leftParts.month === rightParts.month &&
      leftParts.day === rightParts.day
    );
  }

  private startOfLocalCalendarDay(value: Date) {
    const parts = this.zagrebDateParts(value);
    return this.zagrebDateTimeToUtc(parts.year, parts.month, parts.day, 0, 0);
  }

  private startOfLocalWeek(value: Date) {
    const parts = this.zagrebDateParts(value);
    const dayOfWeek = new Date(
      Date.UTC(parts.year, parts.month - 1, parts.day),
    ).getUTCDay();
    const isoDayOfWeek = dayOfWeek === 0 ? 7 : dayOfWeek;
    return this.zagrebDateTimeToUtc(
      parts.year,
      parts.month,
      parts.day - isoDayOfWeek + 1,
      0,
      0,
    );
  }

  private nextLocalWeekStart(value: Date) {
    const weekStart = this.startOfLocalWeek(value);
    const parts = this.zagrebDateParts(weekStart);
    return this.zagrebDateTimeToUtc(
      parts.year,
      parts.month,
      parts.day + 7,
      0,
      0,
    );
  }

  private formatZagrebResetDate(value: Date) {
    return new Intl.DateTimeFormat("hr-HR", {
      timeZone: ZAGREB_TIME_ZONE,
      weekday: "long",
      day: "2-digit",
      month: "2-digit",
    }).format(value);
  }

  private zagrebMinutesOfDay(value: Date) {
    const parts = this.zagrebDateParts(value);
    return parts.hour * 60 + parts.minute;
  }

  private zagrebDateKey(value: Date) {
    const parts = this.zagrebDateParts(value);
    return `${parts.year}-${parts.month.toString().padStart(2, "0")}-${parts.day
      .toString()
      .padStart(2, "0")}`;
  }

  private isPremiumLiveBusinessDay(value: Date) {
    const parts = this.zagrebDateParts(value);
    const dayOfWeek = new Date(
      Date.UTC(parts.year, parts.month - 1, parts.day),
    ).getUTCDay();
    return dayOfWeek === 3 || dayOfWeek === 5 || dayOfWeek === 6;
  }

  private zagrebDateParts(value: Date) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: ZAGREB_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(value);
    const part = (type: string) =>
      Number(parts.find((item) => item.type === type)?.value ?? 0);

    return {
      year: part("year"),
      month: part("month"),
      day: part("day"),
      hour: part("hour"),
      minute: part("minute"),
    };
  }

  private parseLocalDateKey(value: string) {
    const [year, month, day] = value.split("-").map(Number);
    if (!year || !month || !day) {
      throw new BadRequestException("Invalid reservation date.");
    }
    return { year, month, day };
  }

  private zagrebDateTimeToUtc(
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
  ) {
    const utcGuess = new Date(Date.UTC(year, month - 1, day, hour, minute));
    const zonedParts = this.zagrebDateParts(utcGuess);
    const zonedAsUtc = Date.UTC(
      zonedParts.year,
      zonedParts.month - 1,
      zonedParts.day,
      zonedParts.hour,
      zonedParts.minute,
    );
    const desiredAsUtc = Date.UTC(year, month - 1, day, hour, minute);
    return new Date(utcGuess.getTime() + desiredAsUtc - zonedAsUtc);
  }

  private distanceMeters(
    venueLatitude: number,
    venueLongitude: number,
    userLatitude: number,
    userLongitude: number,
  ) {
    const earthRadiusMeters = 6371000;
    const venueLatRad = this.degreesToRadians(venueLatitude);
    const userLatRad = this.degreesToRadians(userLatitude);
    const deltaLat = this.degreesToRadians(userLatitude - venueLatitude);
    const deltaLon = this.degreesToRadians(userLongitude - venueLongitude);
    const a =
      Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
      Math.cos(venueLatRad) *
        Math.cos(userLatRad) *
        Math.sin(deltaLon / 2) *
        Math.sin(deltaLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return earthRadiusMeters * c;
  }

  private degreesToRadians(value: number) {
    return (value * Math.PI) / 180;
  }

  private monthKey(value: Date) {
    const month = `${value.getUTCMonth() + 1}`.padStart(2, "0");
    return `${value.getUTCFullYear()}-${month}`;
  }

  private numberFrom(value: unknown, fallback: number) {
    return typeof value === "number" && Number.isFinite(value)
      ? value
      : fallback;
  }

  private asJsonObject(value: Prisma.JsonValue | null | undefined) {
    if (typeof value !== "object" || !value || Array.isArray(value)) {
      return null;
    }

    return value as Record<string, unknown>;
  }

  private jsonStringArray(value: Prisma.JsonValue | null | undefined) {
    if (!Array.isArray(value)) {
      return [];
    }

    return this.uniqueNonEmptyStrings(value.map((item) => item?.toString()));
  }

  private uniqueNonEmptyStrings(values: Array<string | undefined | null>) {
    return Array.from(
      new Set(
        values
          .map((value) => value?.trim())
          .filter((value): value is string => Boolean(value)),
      ),
    );
  }

  private async notifyCustomer(
    reservation: {
      id: string;
      customerId: string | null;
      customerEmail?: string | null;
      tableLabel: string | null;
      type?: ReservationType | string | null;
      venue: { id: string; name: string };
    },
    notification: { title: string; body: string; type: string },
  ) {
    let customerId = reservation.customerId;
    let customerLanguageCode: string | null = null;
    if (!customerId && reservation.customerEmail) {
      const customer = await this.prisma.user.findUnique({
        where: { email: reservation.customerEmail.trim().toLowerCase() },
        select: { id: true, languageCode: true },
      });
      customerId = customer?.id ?? null;
      customerLanguageCode = customer?.languageCode ?? null;
    } else if (customerId) {
      const customer = await this.prisma.user.findUnique({
        where: { id: customerId },
        select: { languageCode: true },
      });
      customerLanguageCode = customer?.languageCode ?? null;
    }

    if (!customerId) {
      this.logger.warn(
        `Reservation ${reservation.id} customer notification skipped: no customer id.`,
      );
      return;
    }

    try {
      const localizedNotification = this.localizedCustomerNotification(
        notification,
        reservation,
        customerLanguageCode,
      );
      this.logger.log(
        `[push][customer] sending reservationId=${reservation.id} customerId=${customerId} venueId=${reservation.venue.id} type=${notification.type} title=${localizedNotification.title}`,
      );
      const result = await this.deviceTokensService.sendToUser({
        userId: customerId,
        app: DevicePushApp.CUSTOMER,
        title: localizedNotification.title,
        body: localizedNotification.body,
        data: {
          type: notification.type,
          reservationId: reservation.id,
          venueId: reservation.venue.id,
          reservationType: reservation.type?.toString() ?? "",
          checkInFocus:
            notification.type === "reservation_check_in_reminder" ||
            (notification.type === "reservation_confirmed" &&
              reservation.type === ReservationType.ADVANCE)
              ? "true"
              : "false",
        },
      });
      this.logger.log(
        `[push][customer] result reservationId=${reservation.id} customerId=${customerId} type=${notification.type} result=${JSON.stringify(result)}`,
      );
    } catch (error) {
      this.logger.warn(
        `Reservation ${reservation.id} customer notification failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private localizedCustomerNotification(
    notification: { title: string; body: string; type: string },
    reservation: {
      tableLabel: string | null;
      venue: { name: string };
    },
    languageCode?: string | null,
  ) {
    if (!isEnglishCustomer(languageCode)) {
      return notification;
    }

    const table = this.customerPushTableLabel(reservation.tableLabel, true);
    const venue = reservation.venue.name || "Venue";

    switch (notification.type) {
      case "reservation_confirmed":
        return {
          title: "Reservation confirmed",
          body: `${venue} confirmed your reservation for ${table}.`,
        };
      case "reservation_declined":
      case "reservation_declined_table_taken":
        return {
          title: "Reservation declined",
          body:
            notification.type === "reservation_declined_table_taken"
              ? `${venue} could not confirm ${table} because the table was taken in the meantime.`
              : `${venue} declined the reservation. Try another table.`,
        };
      case "reservation_cancelled":
      case "reservation_cancelled_by_admin":
      case "reservation_cancelled_by_venue":
        return {
          title: "Reservation cancelled",
          body: `${venue} cancelled the reservation for ${table}.`,
        };
      case "reservation_check_in_confirmed":
      case "venue_check_in_confirmed":
        return {
          title: "Arrival confirmed",
          body: `${venue} confirmed that you are at the venue.`,
        };
      case "reservation_check_in_reminder":
        return {
          title: "Confirm arrival",
          body: "Confirm your arrival in the app.",
        };
      case "reservation_check_in_final_reminder":
        return {
          title: "10 minutes left to confirm arrival",
          body: "Confirm your arrival in the app. After the window expires, the reservation is cancelled and 50% of the fee is kept.",
        };
      case "reservation_time_change_accepted":
        return {
          title: "New time accepted",
          body: `${venue} accepted the new reservation time for ${table}.`,
        };
      case "reservation_time_change_declined":
        return {
          title: "Time change was not accepted",
          body: `${venue} cannot accept the new time. The reservation stays at the original time.`,
        };
      default:
        return notification;
    }
  }

  private customerPushTableLabel(value?: string | null, english = false) {
    const fallback = english ? "Chin-Chin table" : "Chin-Chin stol";
    const label = value?.trim() || fallback;
    return english
      ? label.replace(/^stol\s+/i, "Table ").replace(/^table\s+/i, "Table ")
      : customerFacingTableLabel(label);
  }

  private async notifyCustomerReservationConfirmedByEmail(reservation: {
    id: string;
    customerEmail: string | null;
    tableLabel: string | null;
    timeSlotStart: Date;
    checkInOpensAt: Date | null;
    checkInClosesAt: Date | null;
    createdAt: Date;
    venue: { name: string };
  }) {
    const customerEmail = reservation.customerEmail?.trim().toLowerCase();
    if (!customerEmail) {
      return;
    }

    try {
      const languageCode =
        await this.customerLanguageCodeByEmail(customerEmail);
      await this.emailService.sendReservationConfirmedEmail({
        to: customerEmail,
        venueName: reservation.venue.name,
        tableLabel: reservation.tableLabel,
        startAt: reservation.timeSlotStart,
        checkInOpensAt: this.effectiveCustomerCheckInOpensAt(reservation),
        checkInClosesAt: this.effectiveCustomerCheckInClosesAt(reservation),
        languageCode,
      });
    } catch (error) {
      this.logger.warn(
        `Reservation ${reservation.id} confirmed email failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async notifyCustomerReservationRefundByEmail(
    reservation: {
      id: string;
      customerEmail: string | null;
      tableLabel: string | null;
      refundCents: number;
      currency: string;
      venue: { name: string };
    },
    cancellationContext: {
      status: ReservationStatus;
      timeSlotStart: Date;
      confirmedAt: Date | null;
      customerCheckedInAt: Date | null;
      checkedInAt: Date | null;
      seatedAt: Date | null;
    },
    cancelledAt: Date,
  ) {
    const customerEmail = reservation.customerEmail?.trim().toLowerCase();
    if (
      !customerEmail ||
      reservation.refundCents <= 0 ||
      !this.shouldSendVenueCancellationRefundEmail(
        cancellationContext,
        cancelledAt,
      )
    ) {
      return;
    }

    try {
      const languageCode =
        await this.customerLanguageCodeByEmail(customerEmail);
      await this.emailService.sendReservationRefundEmail({
        to: customerEmail,
        venueName: reservation.venue.name,
        tableLabel: reservation.tableLabel,
        amountCents: reservation.refundCents,
        currency: reservation.currency,
        languageCode,
      });
    } catch (error) {
      this.logger.warn(
        `Reservation ${reservation.id} refund email failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async notifyCustomerNoShowRefundByEmail(reservation: {
    id: string;
    customerEmail: string | null;
    tableLabel: string | null;
    refundCents: number;
    currency: string;
    venue: { name: string };
  }) {
    const customerEmail = reservation.customerEmail?.trim().toLowerCase();
    if (!customerEmail || reservation.refundCents <= 0) {
      return;
    }

    try {
      const languageCode =
        await this.customerLanguageCodeByEmail(customerEmail);
      await this.emailService.sendReservationRefundEmail({
        to: customerEmail,
        venueName: reservation.venue.name,
        tableLabel: reservation.tableLabel,
        amountCents: reservation.refundCents,
        currency: reservation.currency,
        languageCode,
      });
    } catch (error) {
      this.logger.warn(
        `Reservation ${reservation.id} no-show refund email failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private shouldSendVenueCancellationRefundEmail(
    reservation: {
      status: ReservationStatus;
      timeSlotStart: Date;
      confirmedAt: Date | null;
      customerCheckedInAt: Date | null;
      checkedInAt: Date | null;
      seatedAt: Date | null;
    },
    cancelledAt: Date,
  ) {
    const wasConfirmed =
      Boolean(reservation.confirmedAt) ||
      (
        [
          ReservationStatus.CONFIRMED,
          ReservationStatus.RESERVED,
          ReservationStatus.CHECK_IN_PENDING,
          ReservationStatus.CHECKED_IN,
          ReservationStatus.SEATED,
        ] as ReservationStatus[]
      ).includes(reservation.status);
    const hadAnyCheckIn = Boolean(
      reservation.customerCheckedInAt ||
      reservation.checkedInAt ||
      reservation.seatedAt,
    );
    const isCancellationOnReservationDay = this.isSameLocalCalendarDay(
      cancelledAt,
      reservation.timeSlotStart,
    );
    const tomorrow = new Date(
      cancelledAt.getFullYear(),
      cancelledAt.getMonth(),
      cancelledAt.getDate() + 1,
    );
    const isCancellationDayBeforeReservation = this.isSameLocalCalendarDay(
      tomorrow,
      reservation.timeSlotStart,
    );

    return (
      wasConfirmed ||
      hadAnyCheckIn ||
      isCancellationOnReservationDay ||
      isCancellationDayBeforeReservation
    );
  }

  private async customerLanguageCodeByEmail(email: string) {
    const customer = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
      select: { languageCode: true },
    });
    return customer?.languageCode ?? "hr";
  }

  private async notifyVenueOwner(
    reservation: {
      id: string;
      venueId: string;
      tableLabel: string | null;
      customerName: string | null;
      venue: { id: string; name: string; ownerId: string };
    },
    notification: { title: string; body: string; type: string },
  ) {
    try {
      this.logger.log(
        `[push][venue-owner] sending reservationId=${reservation.id} ownerId=${reservation.venue.ownerId} venueId=${reservation.venueId} type=${notification.type} title=${notification.title}`,
      );
      await this.deviceTokensService.sendToUser({
        userId: reservation.venue.ownerId,
        app: DevicePushApp.VENUE_OWNER,
        title: notification.title,
        body: notification.body,
        data: {
          type: notification.type,
          reservationId: reservation.id,
          venueId: reservation.venueId,
        },
      });
      this.logger.log(
        `[push][venue-owner] sent reservationId=${reservation.id} ownerId=${reservation.venue.ownerId} type=${notification.type}`,
      );
    } catch (error) {
      this.logger.warn(
        `Reservation ${reservation.id} venue notification failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private normalizeReservationPreferredDrinks(dto: CreateReservationDto) {
    const source = Array.isArray(dto.preferredDrinks)
      ? dto.preferredDrinks
      : [];
    const normalized = source
      .map((drink) => {
        const mixerParts = this.normalizeReservationDrinkMixerParts({
          mixerLabel: drink.mixerLabel,
          mixerName: drink.mixerName,
          mixerQuantity: drink.mixerQuantity,
        });
        return {
          name: drink.name?.toString().trim().slice(0, 120) ?? "",
          sizeLabel:
            drink.sizeLabel?.toString().trim().slice(0, 40) || undefined,
          priceLabel:
            drink.priceLabel?.toString().trim().slice(0, 40) || undefined,
          ...mixerParts,
        };
      })
      .filter((drink) => drink.name.length > 0);

    if (normalized.length) {
      return normalized;
    }

    const fallbackName = dto.preferredDrinkName?.trim().slice(0, 120);
    if (!fallbackName) {
      return [];
    }

    return [
      {
        name: fallbackName,
        sizeLabel:
          dto.preferredDrinkSizeLabel?.trim().slice(0, 40) || undefined,
        priceLabel:
          dto.preferredDrinkPriceLabel?.trim().slice(0, 40) || undefined,
        mixerLabel: undefined,
        mixerName: undefined,
        mixerQuantity: undefined,
      },
    ];
  }

  private normalizeReservationDrinkMixerParts(input: {
    mixerLabel?: unknown;
    mixerName?: unknown;
    mixerQuantity?: unknown;
  }): {
    mixerLabel?: string;
    mixerName?: string;
    mixerQuantity?: string;
  } {
    const rawLabel = input.mixerLabel?.toString().trim() || "";
    let mixerName = input.mixerName?.toString().trim().slice(0, 40) || "";
    let mixerQuantity =
      input.mixerQuantity?.toString().trim().slice(0, 20) || "";

    if (!mixerName && rawLabel) {
      const match = rawLabel.match(/^(\d+)\s*x\s+(.+)$/i);
      if (match) {
        mixerQuantity = mixerQuantity || match[1].trim();
        mixerName = match[2].trim().slice(0, 40);
      } else {
        mixerName = rawLabel.slice(0, 40);
      }
    }

    if (!mixerName) {
      return {};
    }

    return {
      mixerLabel: mixerQuantity
        ? `${mixerQuantity}x ${mixerName}`.slice(0, 40)
        : mixerName,
      mixerName,
      mixerQuantity: mixerQuantity || undefined,
    };
  }

  private serializePreferredReservationDrinks(
    value: Prisma.JsonValue | null,
    fallback: {
      name?: string | null;
      sizeLabel?: string | null;
      priceLabel?: string | null;
    },
  ) {
    if (Array.isArray(value)) {
      return value
        .map((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            return null;
          }
          const item = entry as Record<string, unknown>;
          const name = item.name?.toString().trim() ?? "";
          if (!name) {
            return null;
          }
          const mixerParts = this.normalizeReservationDrinkMixerParts({
            mixerLabel: item.mixerLabel,
            mixerName: item.mixerName,
            mixerQuantity: item.mixerQuantity,
          });
          return {
            name,
            sizeLabel: item.sizeLabel?.toString().trim() || null,
            priceLabel: item.priceLabel?.toString().trim() || null,
            mixerLabel: mixerParts.mixerLabel ?? null,
            mixerName: mixerParts.mixerName ?? null,
            mixerQuantity: mixerParts.mixerQuantity ?? null,
          };
        })
        .filter(
          (
            drink,
          ): drink is {
            name: string;
            sizeLabel: string | null;
            priceLabel: string | null;
            mixerLabel: string | null;
            mixerName: string | null;
            mixerQuantity: string | null;
          } => drink !== null,
        );
    }

    const fallbackName = fallback.name?.trim();
    if (!fallbackName) {
      return [];
    }

    return [
      {
        name: fallbackName,
        sizeLabel: fallback.sizeLabel?.trim() || null,
        priceLabel: fallback.priceLabel?.trim() || null,
        mixerLabel: null,
        mixerName: null,
        mixerQuantity: null,
      },
    ];
  }

  private serializeReservation(reservation: {
    id: string;
    venueId: string;
    customerId: string | null;
    tableId: string;
    tableLabel: string | null;
    roomLabel: string | null;
    type: ReservationType;
    status: ReservationStatus;
    partySize: number;
    timeSlotStart: Date;
    timeSlotEnd: Date;
    checkInOpensAt: Date | null;
    checkInClosesAt: Date | null;
    checkInReminderSentAt?: Date | null;
    arrivalDeadlineAt: Date | null;
    confirmationExpiresAt: Date | null;
    confirmedAt: Date | null;
    declinedAt: Date | null;
    customerCheckedInAt: Date | null;
    checkedInAt: Date | null;
    seatedAt: Date | null;
    cancelledAt: Date | null;
    releasedAt: Date | null;
    feeCents: number;
    refundCents: number;
    currency: string;
    userLatitude: number | null;
    userLongitude: number | null;
    distanceMeters: number | null;
    customerName: string | null;
    customerEmail: string | null;
    customerPhone: string | null;
    preferredDrinkName: string | null;
    preferredDrinkSizeLabel: string | null;
    preferredDrinkPriceLabel: string | null;
    preferredDrinks: Prisma.JsonValue | null;
    notes: string | null;
    source: string;
    createdAt: Date;
    updatedAt: Date;
    venue: {
      id: string;
      name: string;
      slug: string;
    };
    timeChangeRequests?: ReservationTimeChangeRequestSummary[];
  }) {
    const lockedUntil = this.lockedUntilForReservation(reservation);
    const customerCancellationChargeCents =
      this.customerCancellationChargeCents(reservation, new Date());
    const statusReason =
      reservation.notes === AUTO_DECLINE_TABLE_TAKEN_NOTE
        ? "TABLE_TAKEN"
        : null;

    return {
      id: reservation.id,
      venueId: reservation.venueId,
      venue: reservation.venue,
      tableId: reservation.tableId,
      tableLabel: reservation.tableLabel,
      roomLabel: reservation.roomLabel,
      type: reservation.type,
      status: reservation.status,
      partySize: reservation.partySize,
      startAt: reservation.timeSlotStart,
      endAt: reservation.timeSlotEnd,
      checkInOpensAt: this.effectiveCustomerCheckInWindow(reservation).opensAt,
      checkInClosesAt:
        this.effectiveCustomerCheckInWindow(reservation).closesAt,
      checkInReminderSentAt: reservation.checkInReminderSentAt ?? null,
      arrivalDeadlineAt: reservation.arrivalDeadlineAt,
      confirmationExpiresAt: reservation.confirmationExpiresAt,
      confirmedAt: reservation.confirmedAt,
      declinedAt: reservation.declinedAt,
      customerCheckedInAt: reservation.customerCheckedInAt,
      checkedInAt: reservation.checkedInAt,
      seatedAt: reservation.seatedAt,
      cancelledAt: reservation.cancelledAt,
      releasedAt: reservation.releasedAt,
      lockedUntil,
      isNightLocked: this.isNightLocked(reservation),
      feeCents: reservation.feeCents,
      refundCents: reservation.refundCents,
      customerCancellationChargeCents,
      customerCancellationRefundCents: Math.max(
        0,
        reservation.feeCents - customerCancellationChargeCents,
      ),
      currency: reservation.currency,
      userLatitude: reservation.userLatitude,
      userLongitude: reservation.userLongitude,
      distanceMeters: reservation.distanceMeters,
      customerName: reservation.customerName,
      customerEmail: reservation.customerEmail,
      customerPhone: reservation.customerPhone,
      preferredDrinkName: reservation.preferredDrinkName,
      preferredDrinkSizeLabel: reservation.preferredDrinkSizeLabel,
      preferredDrinkPriceLabel: reservation.preferredDrinkPriceLabel,
      preferredDrinks: this.serializePreferredReservationDrinks(
        reservation.preferredDrinks,
        {
          name: reservation.preferredDrinkName,
          sizeLabel: reservation.preferredDrinkSizeLabel,
          priceLabel: reservation.preferredDrinkPriceLabel,
        },
      ),
      notes: statusReason ? null : reservation.notes,
      statusReason,
      pendingTimeChangeRequest: reservation.timeChangeRequests?.[0]
        ? this.serializeReservationTimeChangeRequest(
            reservation.timeChangeRequests[0],
          )
        : null,
      source: reservation.source,
      createdAt: reservation.createdAt,
      updatedAt: reservation.updatedAt,
    };
  }

  private serializeReservationTimeChangeRequest(
    request: ReservationTimeChangeRequestSummary,
  ) {
    return {
      id: request.id,
      status: request.status,
      requestedStartAt: request.requestedStartAt,
      requestedEndAt: request.requestedEndAt,
      requestedCheckInOpensAt: request.requestedCheckInOpensAt,
      requestedCheckInClosesAt: request.requestedCheckInClosesAt,
      requestedArrivalDeadlineAt: request.requestedArrivalDeadlineAt,
      acceptedAt: request.acceptedAt,
      declinedAt: request.declinedAt,
      cancelledAt: request.cancelledAt,
      createdAt: request.createdAt,
      updatedAt: request.updatedAt,
    };
  }

  private serializeCustomerReservation(
    reservation: ReservationWithVenueRefundRequests,
  ) {
    const customerInvoice = reservation.customerInvoices?.[0] ?? null;
    return {
      ...this.serializeReservation(reservation),
      customerInvoice: this.serializeCustomerInvoiceSummary(customerInvoice),
      chinChinSupportRefund:
        reservation.refundRequests?.[0] &&
        reservation.refundRequests[0].status ===
          VenueRefundRequestStatus.REFUNDED_BY_CHIN_CHIN
          ? {
              id: reservation.refundRequests[0].id,
              status: reservation.refundRequests[0].status,
              amountCents:
                reservation.refundRequests[0].resolutionAmountCents ?? 0,
              currency:
                reservation.refundRequests[0].resolutionCurrency ??
                reservation.currency,
              resolvedAt: reservation.refundRequests[0].resolvedAt,
            }
          : null,
      customerProblemReport: reservation.customerProblemReports?.[0]
        ? {
            id: reservation.customerProblemReports[0].id,
            status: reservation.customerProblemReports[0].status,
            amountCents:
              reservation.customerProblemReports[0].resolutionAmountCents ?? 0,
            currency:
              reservation.customerProblemReports[0].resolutionCurrency ??
              reservation.currency,
            resolvedAt: reservation.customerProblemReports[0].resolvedAt,
          }
        : null,
    };
  }

  private serializeCustomerInvoiceSummary(
    customerInvoice: CustomerInvoiceSummary | null,
  ) {
    return customerInvoice
      ? {
          id: customerInvoice.id,
          invoiceNumber: customerInvoice.invoiceNumber,
          status: customerInvoice.status,
          documentTitle: customerInvoice.documentTitle,
          amountCents: customerInvoice.amountCents,
          refundedCents: customerInvoice.refundedCents,
          currency: customerInvoice.currency,
          pdfUrl: customerInvoice.pdfUrl,
          issuedAt: customerInvoice.issuedAt,
          emailedAt: customerInvoice.emailedAt,
          refundedAt: customerInvoice.refundedAt,
        }
      : null;
  }

  private customerAdminBlockExpiresAt(blockedAt?: Date | null): Date | null {
    if (!blockedAt) {
      return null;
    }

    return new Date(
      blockedAt.getTime() +
        CUSTOMER_ADMIN_BLOCK_DURATION_HOURS * 60 * 60 * 1000,
    );
  }

  private isCustomerAdminBlockActive(
    blockedAt?: Date | null,
    now = new Date(),
  ): boolean {
    const expiresAt = this.customerAdminBlockExpiresAt(blockedAt);
    return Boolean(expiresAt && expiresAt > now);
  }

  private buildCustomerTrustSummary(input: {
    isBlocked: boolean;
    confirmedReservationCount: number;
    cancellationsLast7Days: number;
    reservationAttemptsToday: number;
    requestWithdrawalsToday: number;
  }): CustomerTrustSummary {
    const reasons: string[] = [];

    if (input.isBlocked) {
      reasons.push("korisnik je ručno blokiran");
    }
    if (
      input.cancellationsLast7Days >= CUSTOMER_RISKY_WEEKLY_CANCELLATION_COUNT
    ) {
      reasons.push(`${input.cancellationsLast7Days} otkazivanja u 7 dana`);
    }
    if (
      input.reservationAttemptsToday >= CUSTOMER_MAX_DAILY_RESERVATION_ATTEMPTS
    ) {
      reasons.push(
        `${input.reservationAttemptsToday} pokušaja rezervacije danas`,
      );
    }
    if (
      input.requestWithdrawalsToday >= CUSTOMER_MAX_DAILY_REQUEST_WITHDRAWALS
    ) {
      reasons.push(`${input.requestWithdrawalsToday} opoziva zahtjeva danas`);
    }

    if (reasons.length > 0) {
      return {
        status: "RISKY",
        label: "Rizičan",
        reasons,
        confirmedReservationCount: input.confirmedReservationCount,
        cancellationsLast7Days: input.cancellationsLast7Days,
        reservationAttemptsToday: input.reservationAttemptsToday,
        requestWithdrawalsToday: input.requestWithdrawalsToday,
      };
    }

    if (
      input.confirmedReservationCount >=
      CUSTOMER_RELIABLE_CONFIRMED_RESERVATION_COUNT
    ) {
      return {
        status: "RELIABLE",
        label: "Pouzdan",
        reasons: [`${input.confirmedReservationCount} potvrđene rezervacije`],
        confirmedReservationCount: input.confirmedReservationCount,
        cancellationsLast7Days: input.cancellationsLast7Days,
        reservationAttemptsToday: input.reservationAttemptsToday,
        requestWithdrawalsToday: input.requestWithdrawalsToday,
      };
    }

    return {
      status: "NEW",
      label: "Novi",
      reasons: [
        `manje od ${CUSTOMER_RELIABLE_CONFIRMED_RESERVATION_COUNT} potvrđene rezervacije`,
      ],
      confirmedReservationCount: input.confirmedReservationCount,
      cancellationsLast7Days: input.cancellationsLast7Days,
      reservationAttemptsToday: input.reservationAttemptsToday,
      requestWithdrawalsToday: input.requestWithdrawalsToday,
    };
  }

  private async serializeVenueReservationRequest(reservation: {
    id: string;
    venueId: string;
    customerId: string | null;
    tableId: string;
    tableLabel: string | null;
    roomLabel: string | null;
    type: ReservationType;
    status: ReservationStatus;
    partySize: number;
    timeSlotStart: Date;
    timeSlotEnd: Date;
    checkInOpensAt: Date | null;
    checkInClosesAt: Date | null;
    arrivalDeadlineAt: Date | null;
    confirmationExpiresAt: Date | null;
    confirmedAt: Date | null;
    declinedAt: Date | null;
    customerCheckedInAt: Date | null;
    checkedInAt: Date | null;
    seatedAt: Date | null;
    cancelledAt: Date | null;
    releasedAt: Date | null;
    feeCents: number;
    refundCents: number;
    currency: string;
    userLatitude: number | null;
    userLongitude: number | null;
    distanceMeters: number | null;
    customerName: string | null;
    customerEmail: string | null;
    customerPhone: string | null;
    preferredDrinkName: string | null;
    preferredDrinkSizeLabel: string | null;
    preferredDrinkPriceLabel: string | null;
    preferredDrinks: Prisma.JsonValue | null;
    notes: string | null;
    source: string;
    createdAt: Date;
    updatedAt: Date;
    venue: {
      id: string;
      name: string;
      slug: string;
    };
    timeChangeRequests?: ReservationTimeChangeRequestSummary[];
    refundRequests?: {
      id: string;
      status: VenueRefundRequestStatus;
      resolutionAmountCents: number | null;
      resolutionCurrency: string | null;
      resolvedAt: Date | null;
    }[];
    customerProblemReports?: {
      id: string;
      status: CustomerProblemReportStatus;
      resolutionAmountCents: number | null;
      resolutionCurrency: string | null;
      resolvedAt: Date | null;
      updatedAt: Date;
    }[];
  }) {
    const allocation = await this.paymentsService.previewReservationAllocation({
      id: reservation.id,
      venueId: reservation.venueId,
      customerId: reservation.customerId,
      customerEmail: reservation.customerEmail,
      customerPhone: reservation.customerPhone,
      feeCents: reservation.feeCents,
    });

    return {
      ...this.serializeReservation(reservation),
      customerName: this.customerVenueDisplayName(reservation.customerName),
      chinChinFeeCents: allocation.chinChinFeeCents,
      venueShareCents: allocation.venueShareCents,
      commissionBps: allocation.commissionBps,
      isNewCustomerReservation: allocation.isNewCustomerReservation,
      chinChinSupportRefund:
        reservation.refundRequests?.[0] &&
        reservation.refundRequests[0].status ===
          VenueRefundRequestStatus.REFUNDED_BY_CHIN_CHIN
          ? {
              id: reservation.refundRequests[0].id,
              status: reservation.refundRequests[0].status,
              amountCents:
                reservation.refundRequests[0].resolutionAmountCents ?? 0,
              currency:
                reservation.refundRequests[0].resolutionCurrency ??
                reservation.currency,
              resolvedAt: reservation.refundRequests[0].resolvedAt,
            }
          : null,
      customerProblemReport: reservation.customerProblemReports?.[0]
        ? {
            id: reservation.customerProblemReports[0].id,
            status: reservation.customerProblemReports[0].status,
            amountCents:
              reservation.customerProblemReports[0].resolutionAmountCents ?? 0,
            currency:
              reservation.customerProblemReports[0].resolutionCurrency ??
              reservation.currency,
            resolvedAt: reservation.customerProblemReports[0].resolvedAt,
          }
        : null,
    };
  }

  private customerVenueDisplayName(customerName: string | null) {
    const normalized = customerName?.trim().replace(/\s+/g, " ");
    if (!normalized) {
      return "Chin-Chin gost";
    }

    const [firstName, ...lastNameParts] = normalized.split(" ");
    const lastName = lastNameParts.join(" ").trim();
    const lastInitial = lastName.charAt(0).toUpperCase();
    return lastInitial ? `${firstName}.${lastInitial}` : firstName;
  }
}
