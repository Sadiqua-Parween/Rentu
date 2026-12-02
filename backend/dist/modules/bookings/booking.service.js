"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.BookingService = exports.BookingServiceError = void 0;
exports.sanitizeTzOffset = sanitizeTzOffset;
exports.parseToUtcTimestamp = parseToUtcTimestamp;
exports.findBookingOverlap = findBookingOverlap;
exports.redactBookingCodes = redactBookingCodes;
exports.acceptBooking = acceptBooking;
exports.updateBookingDecision = updateBookingDecision;
exports.checkAndAutoCancelExpiredBookings = checkAndAutoCancelExpiredBookings;
const crypto_1 = __importDefault(require("crypto"));
const db_1 = require("../../config/db");
const notifications_service_1 = require("../notifications/notifications.service");
class BookingServiceError extends Error {
    code;
    statusCode;
    constructor(code, message, statusCode = 400) {
        super(message);
        this.name = 'BookingServiceError';
        this.code = code;
        this.statusCode = statusCode;
    }
}
exports.BookingServiceError = BookingServiceError;
/**
 * Sanitize timezone offset to valid UTC bounds (-14h to +12h: -840 to 720 minutes).
 * Defaults to IST (-330).
 */
function sanitizeTzOffset(tzOffsetMinutes) {
    if (typeof tzOffsetMinutes === 'number' &&
        !isNaN(tzOffsetMinutes) &&
        tzOffsetMinutes >= -840 &&
        tzOffsetMinutes <= 720) {
        return tzOffsetMinutes;
    }
    return -330;
}
/**
 * Convert a wall-clock YYYY-MM-DD + HH:MM string and client timezone offset into UTC epoch ms.
 */
function parseToUtcTimestamp(dateStr, timeStr, tzOffsetMinutes) {
    const [year, month, day] = dateStr.slice(0, 10).split('-').map(Number);
    const cleanTime = timeStr && timeStr.trim() && timeStr.slice(0, 5) !== '00:00'
        ? timeStr.slice(0, 5)
        : '10:00';
    const [hour, minute] = cleanTime.split(':').map(Number);
    const effectiveOffset = sanitizeTzOffset(tzOffsetMinutes);
    const localUtcMs = Date.UTC(year, (month || 1) - 1, day || 1, hour || 0, minute || 0, 0);
    return localUtcMs + effectiveOffset * 60000;
}
/**
 * Checks whether any ACCEPTED or HANDED_OVER booking overlaps the given [startDate, endDate] + time window.
 */
async function findBookingOverlap(executor, params) {
    const { itemId, startDate, endDate, startTime = '10:00', endTime = '18:00', tzOffsetMinutes, excludeBookingId, } = params;
    const sqlParams = [itemId, startDate, endDate];
    let excludeClause = '';
    if (excludeBookingId) {
        sqlParams.push(excludeBookingId);
        excludeClause = `AND id != $${sqlParams.length}`;
    }
    const conflictRes = await executor.query(`SELECT id,
            TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date,
            TO_CHAR(COALESCE(end_date, (start_date + ((GREATEST(duration_days, 1) - 1) || ' days')::interval)::date), 'YYYY-MM-DD') AS end_date,
            start_time,
            end_time
     FROM bookings
     WHERE item_id = $1
       ${excludeClause}
       AND status IN ('ACCEPTED', 'HANDED_OVER')
       AND (
         start_date <= $3::date
         AND COALESCE(end_date, (start_date + ((GREATEST(duration_days, 1) - 1) || ' days')::interval)::date) >= $2::date
       )`, sqlParams);
    const tzOffset = sanitizeTzOffset(tzOffsetMinutes);
    const reqStartTs = parseToUtcTimestamp(startDate, startTime, tzOffset);
    const reqEndTs = parseToUtcTimestamp(endDate, endTime, tzOffset);
    for (const c of conflictRes.rows) {
        const cStartTs = parseToUtcTimestamp(c.start_date, c.start_time || '10:00', tzOffset);
        const cEndTs = parseToUtcTimestamp(c.end_date || c.start_date, c.end_time || '18:00', tzOffset);
        if (reqStartTs < cEndTs && cStartTs < reqEndTs) {
            return c;
        }
    }
    return null;
}
function redactBookingCodes(bookingRow, viewerId, viewerIds) {
    const safe = { ...bookingRow };
    const ids = viewerIds && viewerIds.length > 0 ? viewerIds : [viewerId];
    const isBorrower = ids.includes(String(safe.borrower_id));
    const isLender = ids.includes(String(safe.lender_id));
    if (!isBorrower) {
        delete safe.pickup_code;
    }
    else if (safe.status === 'ACCEPTED' && safe.pickup_code) {
        const sDate = safe.start_date_str || safe.start_date;
        const sTime = safe.start_time && safe.start_time.trim() && safe.start_time.slice(0, 5) !== '00:00'
            ? safe.start_time.slice(0, 5)
            : '10:00';
        const startMs = parseToUtcTimestamp(String(sDate), sTime, -330);
        if (Date.now() < startMs - 5 * 60 * 1000) {
            delete safe.pickup_code;
        }
    }
    if (!isLender) {
        delete safe.return_code;
    }
    return safe;
}
/**
 * Atomically accepts a PENDING booking across both /bookings/:id/status and /messages/proposal/:messageId/accept.
 * Enforces canonical row lock ordering: items -> bookings -> messages to prevent deadlocks.
 */
async function acceptBooking(params) {
    const { bookingId, actorUserId, actorIds, isAdmin, tzOffsetMinutes, sourceMessageId, originalProposalData, systemMessageRecipientId, notificationRecipientId, fromChatProposal = false, } = params;
    const bookingRes = await (0, db_1.query)(`SELECT b.*,
            TO_CHAR(b.start_date, 'YYYY-MM-DD') AS start_date_str,
            TO_CHAR(COALESCE(b.end_date, (b.start_date + ((GREATEST(b.duration_days, 1) - 1) || ' days')::interval)::date), 'YYYY-MM-DD') AS end_date_str,
            COALESCE(i.title, 'Rented Gear') AS item_title,
            i.image_urls AS item_images,
            COALESCE(b.lender_id, i.owner_id) AS lender_id,
            i.owner_id AS item_owner_id,
            lender.name AS lender_name,
            borrower.name AS borrower_name
     FROM bookings b
     LEFT JOIN items i ON b.item_id = i.id
     LEFT JOIN users lender ON (
       b.lender_id = lender.id::text OR b.lender_id = lender.firebase_uid OR
       i.owner_id = lender.id::text OR i.owner_id = lender.firebase_uid
     )
     LEFT JOIN users borrower ON (b.borrower_id = borrower.id::text OR b.borrower_id = borrower.firebase_uid)
     WHERE b.id = $1`, [bookingId]);
    if (bookingRes.rows.length === 0) {
        throw new BookingServiceError('NOT_FOUND', 'Booking not found', 404);
    }
    const booking = bookingRes.rows[0];
    const isLender = actorIds.includes(String(booking.lender_id)) ||
        actorIds.includes(String(booking.item_owner_id));
    if (!isLender && !isAdmin) {
        throw new BookingServiceError('FORBIDDEN', fromChatProposal
            ? 'Only the booking lender can accept this rental request.'
            : 'Only the gear owner can accept or reject proposals', 403);
    }
    if (booking.status !== 'PENDING') {
        throw new BookingServiceError('BAD_REQUEST', `Cannot accept ${fromChatProposal ? 'request' : 'booking'}. Current status is ${booking.status}.`, 400);
    }
    const sDate = booking.start_date_str || booking.start_date;
    const eDate = booking.end_date_str || booking.end_date;
    const tzOffset = sanitizeTzOffset(tzOffsetMinutes);
    const startTimestamp = parseToUtcTimestamp(sDate, booking.start_time || '10:00', tzOffset);
    if (startTimestamp < Date.now()) {
        throw new BookingServiceError('BAD_REQUEST', fromChatProposal
            ? 'This booking request cannot be accepted because its scheduled pickup time has already passed.'
            : 'This booking request cannot be accepted because its scheduled pickup time has already passed. Please ask the renter to send a request for upcoming dates.', 400);
    }
    const client = await db_1.pool.connect();
    let updatedBooking;
    let updatedProposal;
    let conflictingPendingList = [];
    const itemTitle = booking.item_title || originalProposalData?.item_title || 'Item';
    try {
        await client.query('BEGIN');
        // Canonical Lock Hierarchy: 1) items -> 2) bookings -> 3) messages
        await client.query('SELECT id FROM items WHERE id = $1 FOR UPDATE', [booking.item_id]);
        const lockRes = await client.query('SELECT id, status FROM bookings WHERE id = $1 FOR UPDATE', [bookingId]);
        if (lockRes.rows.length === 0 || lockRes.rows[0].status !== 'PENDING') {
            await client.query('ROLLBACK');
            throw new BookingServiceError('CONFLICT', fromChatProposal
                ? 'This booking request is no longer pending or has already been updated.'
                : 'Booking has already been accepted, rejected, or cancelled.', 409);
        }
        if (sourceMessageId) {
            await client.query('SELECT id, proposal_data FROM messages WHERE id = $1 FOR UPDATE', [sourceMessageId]);
        }
        // Overlap check under atomic item lock
        const actualConflict = await findBookingOverlap(client, {
            itemId: booking.item_id,
            startDate: sDate,
            endDate: eDate,
            startTime: booking.start_time || '10:00',
            endTime: booking.end_time || '18:00',
            tzOffsetMinutes: tzOffset,
            excludeBookingId: bookingId,
        });
        if (actualConflict) {
            await client.query('ROLLBACK');
            throw new BookingServiceError('CONFLICT', `Cannot accept ${fromChatProposal ? 'proposal' : 'booking'}: This item is already booked from ${actualConflict.start_date} ${actualConflict.start_time || '10:00'} to ${actualConflict.end_date} ${actualConflict.end_time || '18:00'}.`, 409);
        }
        // Auto-cancel overlapping PENDING bookings for the same item & time slot
        const conflictingPendingRes = await client.query(`SELECT id, borrower_id,
              TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date,
              TO_CHAR(COALESCE(end_date, (start_date + ((GREATEST(duration_days, 1) - 1) || ' days')::interval)::date), 'YYYY-MM-DD') AS end_date,
              start_time, end_time
       FROM bookings
       WHERE item_id = $1
         AND id != $2
         AND status = 'PENDING'
         AND (
           start_date <= $4::date
           AND COALESCE(end_date, (start_date + ((GREATEST(duration_days, 1) - 1) || ' days')::interval)::date) >= $3::date
         )`, [booking.item_id, bookingId, sDate, eDate]);
        const reqStartTs = parseToUtcTimestamp(sDate, booking.start_time || '10:00', tzOffset);
        const reqEndTs = parseToUtcTimestamp(eDate, booking.end_time || '18:00', tzOffset);
        conflictingPendingList = conflictingPendingRes.rows.filter((cp) => {
            const cpStartTs = parseToUtcTimestamp(cp.start_date, cp.start_time || '10:00', tzOffset);
            const cpEndTs = parseToUtcTimestamp(cp.end_date || cp.start_date, cp.end_time || '18:00', tzOffset);
            return reqStartTs < cpEndTs && cpStartTs < reqEndTs;
        });
        for (const conflicting of conflictingPendingList) {
            await client.query(`UPDATE bookings SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [conflicting.id]);
            await client.query(`UPDATE messages
         SET proposal_data = jsonb_set(COALESCE(proposal_data, '{}'::jsonb), '{status}', '"CANCELLED"'::jsonb)
         WHERE booking_id = $1 OR (proposal_data->>'booking_id' = $1::text)`, [conflicting.id]).catch(() => { });
        }
        const pickupCode = booking.pickup_code || crypto_1.default.randomInt(100000, 1000000).toString();
        const updateRes = await client.query(`UPDATE bookings
       SET status = 'ACCEPTED',
           pickup_code = COALESCE(pickup_code, $1),
           return_code = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND status = 'PENDING'
       RETURNING *`, [pickupCode, bookingId]);
        if (updateRes.rows.length === 0) {
            await client.query('ROLLBACK');
            throw new BookingServiceError('CONFLICT', 'Booking has already been updated or processed.', 409);
        }
        updatedBooking = updateRes.rows[0];
        // Keep item AVAILABLE because rentals are date-specific
        await client.query(`UPDATE items SET status = 'AVAILABLE' WHERE id = $1 AND COALESCE(is_deleted, false) = false AND status != 'UNAVAILABLE'`, [booking.item_id]);
        if (sourceMessageId && originalProposalData) {
            updatedProposal = {
                ...originalProposalData,
                status: 'ACCEPTED',
                accepted_at: new Date().toISOString(),
            };
            await client.query(`UPDATE messages SET proposal_data = $1 WHERE id = $2`, [
                JSON.stringify(updatedProposal),
                sourceMessageId,
            ]);
        }
        // Sync any linked proposal cards in chat
        await client.query(`UPDATE messages
       SET proposal_data = jsonb_set(COALESCE(proposal_data, '{}'::jsonb), '{status}', '"ACCEPTED"'::jsonb)
       WHERE (booking_id = $1 OR (proposal_data->>'booking_id' = $1::text))
         ${sourceMessageId ? 'AND id != $2' : ''}`, sourceMessageId ? [bookingId, sourceMessageId] : [bookingId]).catch(() => { });
        const totalPrice = updatedBooking.total_price || originalProposalData?.total_price || 0;
        const priceDisplay = Number(totalPrice) === 0 ? 'Free' : `₹${totalPrice}`;
        const sysMsgContent = fromChatProposal
            ? `Request Accepted. Confirmed booking for "${itemTitle}" (${priceDisplay}). Handover is now live in Bookings.`
            : 'Proposal accepted. Meet at the designated place for pickup. Verify handoff with the 6-digit code.';
        await client.query(`INSERT INTO messages (booking_id, sender_id, receiver_id, content, message_type)
       VALUES ($1, $2, $3, $4, 'SYSTEM')`, [
            bookingId,
            fromChatProposal ? actorUserId : booking.lender_id,
            systemMessageRecipientId || booking.borrower_id,
            sysMsgContent,
        ]).catch(() => { });
        await client.query('COMMIT');
    }
    catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        throw err;
    }
    finally {
        client.release();
    }
    // Non-blocking async notifications after commit
    for (const conflicting of conflictingPendingList) {
        (0, notifications_service_1.createNotification)({
            userId: conflicting.borrower_id,
            bookingId: conflicting.id,
            referenceId: conflicting.id,
            referenceType: 'BOOKING',
            type: 'BOOKING_CANCELLED',
            title: 'Request Auto-Cancelled',
            body: `Your rental request for "${itemTitle}" was cancelled because the owner accepted another booking for those dates.`,
        }).catch(() => { });
    }
    (0, notifications_service_1.createNotification)({
        userId: notificationRecipientId || booking.borrower_id,
        senderId: fromChatProposal ? actorUserId : booking.lender_id,
        bookingId,
        referenceId: bookingId,
        referenceType: 'BOOKING',
        type: 'BOOKING_ACCEPTED',
        title: fromChatProposal ? 'Rental Request Accepted' : 'Rental Accepted',
        body: fromChatProposal
            ? `Your request for "${itemTitle}" was accepted. Handover is now active in Bookings.`
            : `${booking.lender_name} accepted your request for "${itemTitle}".`,
    }).catch(() => { });
    const safeBooking = redactBookingCodes(updatedBooking, actorUserId, actorIds);
    if (fromChatProposal) {
        delete safeBooking.pickup_code;
        delete safeBooking.return_code;
    }
    let safeProposal;
    if (updatedProposal) {
        safeProposal = { ...updatedProposal };
        delete safeProposal.pickup_code;
        delete safeProposal.return_code;
    }
    return { booking: updatedBooking, safeBooking, updatedProposal, safeProposal };
}
/**
 * Atomically rejects or cancels a booking and synchronizes linked chat proposals and notifications.
 */
async function updateBookingDecision(params) {
    const { bookingId, decision, actorUserId, actorIds, isAdmin, sourceMessageId, originalProposalData, messageSenderId, messageReceiverId, } = params;
    const bookingRes = await (0, db_1.query)(`SELECT b.*,
            TO_CHAR(b.start_date, 'YYYY-MM-DD') AS start_date_str,
            TO_CHAR(COALESCE(b.end_date, (b.start_date + ((GREATEST(b.duration_days, 1) - 1) || ' days')::interval)::date), 'YYYY-MM-DD') AS end_date_str,
            COALESCE(i.title, 'Rented Gear') AS item_title,
            COALESCE(b.lender_id, i.owner_id) AS lender_id,
            i.owner_id AS item_owner_id,
            lender.name AS lender_name,
            borrower.name AS borrower_name
     FROM bookings b
     LEFT JOIN items i ON b.item_id = i.id
     LEFT JOIN users lender ON (
       b.lender_id = lender.id::text OR b.lender_id = lender.firebase_uid OR
       i.owner_id = lender.id::text OR i.owner_id = lender.firebase_uid
     )
     LEFT JOIN users borrower ON (b.borrower_id = borrower.id::text OR b.borrower_id = borrower.firebase_uid)
     WHERE b.id = $1`, [bookingId]);
    if (bookingRes.rows.length === 0) {
        throw new BookingServiceError('NOT_FOUND', 'Booking not found', 404);
    }
    const booking = bookingRes.rows[0];
    const isLender = actorIds.includes(String(booking.lender_id)) ||
        actorIds.includes(String(booking.item_owner_id));
    const isBorrower = actorIds.includes(String(booking.borrower_id));
    if (!isLender && !isBorrower && !isAdmin) {
        throw new BookingServiceError('FORBIDDEN', 'Permission denied', 403);
    }
    if (decision === 'REJECTED') {
        if (!isLender && !isAdmin) {
            throw new BookingServiceError('FORBIDDEN', 'Only the gear owner can accept or reject proposals', 403);
        }
        if (booking.status !== 'PENDING') {
            throw new BookingServiceError('BAD_REQUEST', `Cannot reject booking. Current status is ${booking.status}.`, 400);
        }
    }
    else {
        if (booking.status === 'HANDED_OVER' || booking.status === 'COMPLETED') {
            throw new BookingServiceError('BAD_REQUEST', 'Cancellation is not allowed after pickup handover verification. The rental is actively in use from Stage 3 onwards.', 400);
        }
        if (booking.status !== 'PENDING' && booking.status !== 'ACCEPTED') {
            throw new BookingServiceError('BAD_REQUEST', `Cannot cancel booking with current status "${booking.status}". Cancellation is only allowed before handover.`, 400);
        }
    }
    const allowedStatuses = decision === 'REJECTED' ? ['PENDING'] : ['PENDING', 'ACCEPTED'];
    const updateRes = await (0, db_1.query)(`UPDATE bookings
     SET status = $1,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $2 AND status = ANY($3::booking_status[])
     RETURNING *`, [decision, bookingId, allowedStatuses]);
    if (updateRes.rows.length === 0) {
        throw new BookingServiceError('CONFLICT', decision === 'REJECTED'
            ? 'Booking has already been updated or processed.'
            : 'Booking cannot be cancelled because its status has already progressed.', 409);
    }
    const updatedBooking = updateRes.rows[0];
    await (0, db_1.query)(`UPDATE items SET status = 'AVAILABLE' WHERE id = $1 AND COALESCE(is_deleted, false) = false AND status != 'UNAVAILABLE'`, [booking.item_id]);
    const proposalStatus = decision === 'REJECTED' ? 'DECLINED' : 'CANCELLED';
    let updatedProposal;
    if (sourceMessageId && originalProposalData) {
        updatedProposal = { ...originalProposalData, status: proposalStatus };
        await (0, db_1.query)(`UPDATE messages SET proposal_data = $1 WHERE id = $2`, [
            JSON.stringify(updatedProposal),
            sourceMessageId,
        ]).catch(() => { });
    }
    await (0, db_1.query)(`UPDATE messages
     SET proposal_data = jsonb_set(COALESCE(proposal_data, '{}'::jsonb), '{status}', $2::jsonb)
     WHERE booking_id = $1 OR (proposal_data->>'booking_id' = $1::text)`, [bookingId, JSON.stringify(proposalStatus)]).catch(() => { });
    const itemTitle = booking.item_title || originalProposalData?.item_title || originalProposalData?.title || 'Item';
    if (sourceMessageId) {
        const notificationRecipientId = isLender
            ? messageSenderId || booking.borrower_id
            : messageReceiverId || booking.lender_id;
        const statusActionText = isLender ? 'was declined' : 'was cancelled by the sender';
        await (0, db_1.query)(`INSERT INTO messages (booking_id, sender_id, receiver_id, content, message_type)
       VALUES ($1, $2, $3, $4, 'SYSTEM')`, [bookingId, actorUserId, notificationRecipientId, `Rental request for "${itemTitle}" ${statusActionText}.`]).catch(() => { });
        (0, notifications_service_1.createNotification)({
            userId: notificationRecipientId,
            senderId: actorUserId,
            type: isLender ? 'BOOKING_REJECTED' : 'BOOKING_CANCELLED',
            title: isLender ? 'Rental Request Declined' : 'Rental Request Cancelled',
            body: `Your request for "${itemTitle}" ${statusActionText}.`,
            referenceId: bookingId,
            referenceType: 'BOOKING',
            bookingId,
        }).catch(() => { });
    }
    else if (decision === 'REJECTED') {
        (0, notifications_service_1.createNotification)({
            userId: booking.borrower_id,
            senderId: booking.lender_id,
            bookingId,
            referenceId: bookingId,
            referenceType: 'BOOKING',
            type: 'BOOKING_REJECTED',
            title: 'Rental Request Declined',
            body: `${booking.lender_name} declined your request for "${itemTitle}".`,
        }).catch(() => { });
    }
    else {
        const otherPartyId = isBorrower ? booking.lender_id : booking.borrower_id;
        const actorName = isBorrower ? booking.borrower_name || 'Borrower' : booking.lender_name || 'Owner';
        (0, notifications_service_1.createNotification)({
            userId: otherPartyId,
            senderId: actorUserId,
            bookingId,
            referenceId: bookingId,
            referenceType: 'BOOKING',
            type: 'BOOKING_CANCELLED',
            title: 'Rental Cancelled',
            body: `${actorName} cancelled the rental for "${itemTitle}".`,
        }).catch(() => { });
    }
    return {
        booking: updatedBooking,
        safeBooking: redactBookingCodes(updatedBooking, actorUserId, actorIds),
        updatedProposal,
    };
}
let lastBookingsExpirationRun = 0;
/**
 * Automatically checks and cancels expired PENDING proposals and ACCEPTED bookings whose pickup window lapsed.
 * Throttled to run at most once per 60 seconds unless forced by cron.
 */
async function checkAndAutoCancelExpiredBookings(force = false) {
    const now = Date.now();
    if (!force && now - lastBookingsExpirationRun < 60 * 1000)
        return;
    lastBookingsExpirationRun = now;
    try {
        const expiredRes = await (0, db_1.query)(`
      SELECT b.id, b.item_id, b.borrower_id, b.lender_id, b.status,
             TO_CHAR(b.start_date, 'YYYY-MM-DD') AS start_date_str,
             TO_CHAR(COALESCE(b.end_date, (b.start_date + ((GREATEST(b.duration_days, 1) - 1) || ' days')::interval)::date), 'YYYY-MM-DD') AS end_date_str,
             b.start_time, b.end_time, i.title AS item_title,
             lender.name AS lender_name, borrower.name AS borrower_name,
             (m.proposal_data->>'timezone_offset_minutes')::numeric AS tz_offset
      FROM bookings b
      LEFT JOIN items i ON b.item_id = i.id
      LEFT JOIN users lender ON (i.owner_id = lender.id::text OR i.owner_id = lender.firebase_uid)
      LEFT JOIN users borrower ON (b.borrower_id = borrower.id::text OR b.borrower_id = borrower.firebase_uid)
      LEFT JOIN messages m ON (m.booking_id = b.id AND m.message_type = 'PROPOSAL')
      WHERE (b.status = 'ACCEPTED' AND b.handed_over_at IS NULL)
         OR (b.status = 'PENDING')
    `);
        const currentTs = Date.now();
        for (const row of expiredRes.rows) {
            const sDate = row.start_date_str;
            if (!sDate)
                continue;
            const sTime = row.start_time && row.start_time.trim() && row.start_time.slice(0, 5) !== '00:00'
                ? row.start_time.slice(0, 5)
                : '10:00';
            const tz = row.tz_offset !== null && row.tz_offset !== undefined && !isNaN(Number(row.tz_offset))
                ? Number(row.tz_offset)
                : -330;
            const startTimestamp = parseToUtcTimestamp(sDate, sTime, tz);
            const eDate = row.end_date_str || sDate;
            const eTime = row.end_time && row.end_time.trim() && row.end_time.slice(0, 5) !== '00:00'
                ? row.end_time.slice(0, 5)
                : '18:00';
            const endTimestamp = parseToUtcTimestamp(eDate, eTime, tz);
            if (row.status === 'PENDING' && currentTs > endTimestamp) {
                await (0, db_1.query)(`UPDATE bookings SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'PENDING'`, [row.id]);
                await (0, db_1.query)(`UPDATE items SET status = 'AVAILABLE' WHERE id = $1 AND COALESCE(is_deleted, false) = false AND status != 'UNAVAILABLE'`, [row.item_id]);
                await (0, db_1.query)(`UPDATE messages
           SET proposal_data = jsonb_set(COALESCE(proposal_data, '{}'::jsonb), '{status}', '"CANCELLED"'::jsonb)
           WHERE booking_id = $1 OR (proposal_data->>'booking_id' = $1::text)`, [row.id]).catch(() => { });
                await (0, db_1.query)(`INSERT INTO messages (booking_id, sender_id, receiver_id, content, message_type)
           VALUES ($1, $2, $3, 'Rental request automatically cancelled because the scheduled rental period ended without being accepted.', 'SYSTEM')`, [row.id, row.lender_id, row.borrower_id]).catch(() => { });
                await (0, notifications_service_1.createNotification)({
                    userId: row.borrower_id,
                    bookingId: row.id,
                    referenceId: row.id,
                    referenceType: 'BOOKING',
                    type: 'BOOKING_CANCELLED',
                    title: 'Request Expired',
                    body: `Your rental request for "${row.item_title}" was closed because its rental period ended without confirmation.`,
                }).catch(() => { });
                await (0, notifications_service_1.createNotification)({
                    userId: row.lender_id,
                    bookingId: row.id,
                    referenceId: row.id,
                    referenceType: 'BOOKING',
                    type: 'BOOKING_CANCELLED',
                    title: 'Request Expired',
                    body: `Rental request for "${row.item_title}" expired because the rental period ended.`,
                }).catch(() => { });
                continue;
            }
            const pickupCutoff = Math.max(startTimestamp + 24 * 60 * 60 * 1000, endTimestamp);
            if (row.status === 'ACCEPTED' && currentTs > pickupCutoff) {
                await (0, db_1.query)(`UPDATE bookings SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'ACCEPTED' AND handed_over_at IS NULL`, [row.id]);
                await (0, db_1.query)(`UPDATE items SET status = 'AVAILABLE' WHERE id = $1 AND COALESCE(is_deleted, false) = false AND status != 'UNAVAILABLE'`, [row.item_id]);
                await (0, db_1.query)(`UPDATE messages
           SET proposal_data = jsonb_set(COALESCE(proposal_data, '{}'::jsonb), '{status}', '"CANCELLED"'::jsonb)
           WHERE booking_id = $1 OR (proposal_data->>'booking_id' = $1::text)`, [row.id]).catch(() => { });
                await (0, db_1.query)(`INSERT INTO messages (booking_id, sender_id, receiver_id, content, message_type)
           VALUES ($1, $2, $3, 'Rental request automatically cancelled because the pickup handover code was not verified within 1 hour of the scheduled start time.', 'SYSTEM')`, [row.id, row.lender_id, row.borrower_id]).catch(() => { });
                await (0, notifications_service_1.createNotification)({
                    userId: row.borrower_id,
                    bookingId: row.id,
                    referenceId: row.id,
                    referenceType: 'BOOKING',
                    type: 'BOOKING_CANCELLED',
                    title: 'Rental Auto-Cancelled',
                    body: `Rental for "${row.item_title}" was automatically cancelled because the pickup code was not verified within 1 hour of the pickup start time.`,
                }).catch(() => { });
                await (0, notifications_service_1.createNotification)({
                    userId: row.lender_id,
                    bookingId: row.id,
                    referenceId: row.id,
                    referenceType: 'BOOKING',
                    type: 'BOOKING_CANCELLED',
                    title: 'Rental Auto-Cancelled',
                    body: `Rental for "${row.item_title}" was automatically cancelled because the pickup code was not verified within 1 hour of the pickup start time.`,
                }).catch(() => { });
            }
        }
    }
    catch (err) {
        console.warn('checkAndAutoCancelExpiredBookings notice:', err);
    }
}
exports.BookingService = {
    acceptBooking,
    updateBookingDecision,
    checkAndAutoCancelExpiredBookings,
    findOverlap: findBookingOverlap,
    redactBookingCodes,
    parseToUtcTimestamp,
    sanitizeTzOffset,
};
