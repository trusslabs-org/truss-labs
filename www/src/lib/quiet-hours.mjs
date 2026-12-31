/**
 * Pure, zero-dependency TCPA quiet-hours evaluation for America/New_York.
 * Safe in both browser bundles and Node.js.
 */

export const QUIET_HOURS_TIME_ZONE = 'America/New_York';
export const BUSINESS_HOURS_START_ET = 9;
export const BUSINESS_HOURS_END_ET = 20;

const easternHourMinuteFormatter = new Intl.DateTimeFormat('en-US', {
	timeZone: QUIET_HOURS_TIME_ZONE,
	hour: 'numeric',
	minute: '2-digit',
	hourCycle: 'h23',
});

/**
 * Format 24-hour clock components into readable 12-hour Eastern Time (e.g. "8:59 AM").
 *
 * @param {number} hour24
 * @param {number} minute
 * @returns {string}
 */
function formatTwelveHourTime(hour24, minute) {
	const period = hour24 >= 12 ? 'PM' : 'AM';
	const hour12 = hour24 % 12 || 12;
	const paddedMinute = String(minute).padStart(2, '0');
	return `${hour12}:${paddedMinute} ${period}`;
}

/**
 * Extract 24-hour Eastern Time components for the supplied instant.
 * Uses `Intl.DateTimeFormat` with `America/New_York` so EST/EDT transitions are exact.
 *
 * @param {Date | number | string} [date]
 * @returns {{ hour: number; minute: number; currentTimeET: string }}
 */
export function getEasternTimeParts(date = new Date()) {
	const instant = date instanceof Date ? date : new Date(date);
	const parts = easternHourMinuteFormatter.formatToParts(instant);
	const rawHour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0');
	const rawMinute = Number(parts.find((part) => part.type === 'minute')?.value ?? '0');
	const hour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
	const minute = Number.isFinite(rawMinute) ? rawMinute : 0;
	return {
		hour,
		minute,
		currentTimeET: formatTwelveHourTime(hour, minute),
	};
}

/**
 * Evaluate whether the given instant falls inside TCPA business hours
 * (9:00 AM through 7:59 PM America/New_York) or quiet hours (8:00 PM to 9:00 AM ET).
 *
 * @param {Date | number | string} [date]
 * @returns {{
 *   isBusinessHours: boolean;
 *   state: 'open' | 'quiet';
 *   hourET: number;
 *   currentTimeET: string;
 *   nextSendLabel: string;
 * }}
 */
export function getQuietHoursStatus(date = new Date()) {
	const { hour, currentTimeET } = getEasternTimeParts(date);
	const isBusinessHours = hour >= BUSINESS_HOURS_START_ET && hour < BUSINESS_HOURS_END_ET;

	if (isBusinessHours) {
		return {
			isBusinessHours: true,
			state: 'open',
			hourET: hour,
			currentTimeET,
			nextSendLabel: 'right away',
		};
	}

	const nextSendLabel = hour < BUSINESS_HOURS_START_ET
		? 'today at 9:00 AM ET'
		: 'tomorrow at 9:00 AM ET';

	return {
		isBusinessHours: false,
		state: 'quiet',
		hourET: hour,
		currentTimeET,
		nextSendLabel,
	};
}
