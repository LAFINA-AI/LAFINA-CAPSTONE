/**
 * Reads "move it to 7 PM", "call me back at 8", "reschedule this reminder to
 * tomorrow" said during a ringing reminder call as a change to THAT reminder.
 *
 * In a reminder call, "it", "this" and "the reminder" mean the reminder that
 * is ringing. The general parser cannot know that: it read "move it to 7 PM"
 * as "update a task called It" (nothing found), and "push it to 8 PM" or
 * "call me back at 8" as new tasks named "Push It" and "Call Me Back".
 *
 * Pure: no storage, no clock other than `now`.
 */
import {formatLocalDate, parseDateAndTime} from './fastPathParser';

export type RingingReminderChange =
  /** Ring again in this many minutes (1–120): the call ends, like a snooze. */
  | {kind: 'snooze'; minutes: number}
  /** Move the reminder; shown as a review card first. `time` null keeps its time. */
  | {kind: 'reschedule'; date: string; time: string | null}
  /** Clearly about moving this reminder, but no usable time yet: ask for it. */
  | {kind: 'ask_time'};

/** Longest call-back that is a snooze rather than a moved reminder. */
export const MAX_CALLBACK_SNOOZE_MINUTES = 120;

const LEAD_IN =
  /^(?:(?:hey|hi|okay|ok|um+|uh+|so|well|actually|yes|yeah|no|please|lafina)[,.!\s]+)*/i;

/** "call me back at 8", "remind me again at 9", "ring me later tonight", "remind me in half an hour". */
const CALLBACK_RE =
  /\b(?:call|ring|remind)\s+me\s+(?:back|again|later)\b|\b(?:call|ring)\s+(?:back|again)\b|\bremind\s+me\s+(?:(?:in|after|for)\s+(?:\d{1,3}|a|an|half\s+an?|couple(?:\s+of)?|few|one|two|three|four|five|ten|fifteen|twenty|thirty|forty|fifty|sixty)\b|at\s+\d)/i;

/**
 * True when "remind me ..." introduces a brand-new subject ("remind me in 20 minutes to call mom"),
 * rather than snoozing or moving this ringing reminder.
 */
const NEW_REMINDER_SUBJECT_RE =
  /\bremind\s+me\b[^.!?\n]*\b(?:to\s+(?!(?:call\s+me|ring\s+me|remind\s+me|check\s+in|be\s+back)\b)[a-z]{2,}|about\s+(?!(?:this|it|that|the\s+reminder)\b)[a-z0-9]{2,})/i;

const MOVE_VERB =
  /\b(?:move|moving|reschedule|postpone|push|shift|delay|bump|change|set|put|make)\b/i;

/** This reminder (or the call itself), not some other item. */
const THIS_REMINDER =
  /\b(?:it|this|that|(?:the|this|my|that)\s+(?:reminder|call|alarm))\b/i;

/** Names another kind of item: that is a planner request, not this reminder. */
const OTHER_ITEM =
  /\b(?:task|todo|to-?do|event|class|block|study\s+block|note|meeting|exam|quiz|assignment)s?\b/i;

/** Creating something new is never a change to the ringing reminder. */
const CREATE_RE =
  /\b(?:add|create|new|make\s+(?:a|an)|schedule\s+(?:a|an)|another)\b/i;

/** Verbs that only mean moving something; enough to ask for a missing time. */
const STRONG_MOVE =
  /\b(?:move|reschedule|postpone|push|shift|delay|bump)\b(?!\s+on\b)/i;

const RELATIVE_LATER = /\b(?:later|from\s+now|after|back|for)\b/i;

/** Exact relative minute/hour offset, avoiding ceiling inflation from parseDateAndTime. */
const EXPLICIT_RELATIVE_RE =
  /\b(?:in|for|back|by)\s+(\d{1,3}|a|an|half\s+an?)\s+(minutes?|mins?|hours?|hrs?)\b|\b(\d{1,3}|a|an)\s+(minutes?|mins?|hours?|hrs?)\s+(?:later|from\s+now)\b/i;

const parseExplicitRelativeMinutes = (text: string): number | null => {
  const m = EXPLICIT_RELATIVE_RE.exec(text);
  if (!m) return null;
  const rawQty = (m[1] || m[3] || '').toLowerCase().trim();
  const unit = (m[2] || m[4] || '').toLowerCase();
  let qty: number;
  if (/^half/.test(rawQty)) qty = 0.5;
  else if (rawQty === 'a' || rawQty === 'an') qty = 1;
  else qty = Number(rawQty);
  if (!Number.isFinite(qty) || qty <= 0) return null;
  const mins = Math.round(qty * (unit.startsWith('h') ? 60 : 1));
  return mins >= 1 && mins <= 24 * 60 ? mins : null;
};

/** Supports bare hour after "to" ("Move it to 7", "Push it to 8"). */
const BARE_TO_HOUR_RE = /\bto\s+(\d{1,2})(?:\s*(?:o'?clock))?(?=\s|$|[.,!])/i;

const minutesUntil = (target: Date, now: Date): number =>
  Math.round((target.getTime() - now.getTime()) / 60000);

const atLocal = (date: string, time: string): Date | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match || !timeMatch) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const hh = Number(timeMatch[1]);
  const mm = Number(timeMatch[2]);
  if (m < 1 || m > 12 || d < 1 || d > 31 || hh > 23 || mm > 59) return null;
  const dt = new Date(y, m - 1, d, hh, mm, 0, 0);
  // Reject impossible calendar dates like "2026-11-31" instead of rolling over.
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    return null;
  }
  return dt;
};

const isValidLocalDate = (date: string): boolean =>
  atLocal(date, '00:00') !== null;

export const parseRingingReminderChange = (
  text: string,
  now: Date = new Date(),
): RingingReminderChange | null => {
  const t = text.trim().replace(LEAD_IN, '').trim();
  if (!t) return null;
  // A question about it ("can I move it?") stays talk; "can you move it…" is a request.
  if (
    /\?$/.test(t) &&
    !/^(?:can|could|would|will)\s+you\b/i.test(t) &&
    !/^(?:can|could)\s+(?:we|i)\s+(?:move|push|reschedule|change)\b/i.test(t)
  )
    return null;
  if (
    /\b(?:don'?t|do\s+not|never)\s+(?:move|reschedule|postpone|push|shift|delay|bump|change|call|remind)\b/i.test(
      t,
    )
  )
    return null;

  if (NEW_REMINDER_SUBJECT_RE.test(t) && !/\b(?:this|that)\s+reminder\b/i.test(t))
    return null;

  const callback = CALLBACK_RE.test(t);
  const mentionsReminder = /\breminder\b/i.test(t);
  const move =
    ((MOVE_VERB.test(t) && THIS_REMINDER.test(t)) ||
      (STRONG_MOVE.test(t) && !OTHER_ITEM.test(t) && !CREATE_RE.test(t))) &&
    !/\bmove\s+on\b/i.test(t);
  if (!callback && !move) return null;
  if (!mentionsReminder && (OTHER_ITEM.test(t) || CREATE_RE.test(t)))
    return null;

  // Handle exact relative offsets first ("call me back in 10 minutes",
  // "push it back 2 hours") so ceiling rounding never adds +1 minute.
  const exactRelativeMinutes = parseExplicitRelativeMinutes(t);
  if (exactRelativeMinutes !== null) {
    if (callback && exactRelativeMinutes <= MAX_CALLBACK_SNOOZE_MINUTES) {
      return {kind: 'snooze', minutes: exactRelativeMinutes};
    }
    const relTarget = new Date(now.getTime() + exactRelativeMinutes * 60000);
    return {
      kind: 'reschedule',
      date: formatLocalDate(relTarget),
      time: `${String(relTarget.getHours()).padStart(2, '0')}:${String(
        relTarget.getMinutes(),
      ).padStart(2, '0')}`,
    };
  }

  const parsed = parseDateAndTime(t, now);
  const today = formatLocalDate(now);

  let target: Date | null = null;
  let date: string | null = parsed.date;
  let time: string | null = parsed.time;
  if (!time) {
    const bareTo = BARE_TO_HOUR_RE.exec(t);
    if (bareTo) {
      const rawHour = Number(bareTo[1]);
      if (rawHour >= 1 && rawHour <= 12) {
        // Choose next plausible upcoming occurrence of that hour (or PM for 1..7 if afternoon).
        const candidateAm = atLocal(
          date ?? today,
          `${String(rawHour === 12 ? 0 : rawHour).padStart(2, '0')}:00`,
        );
        const candidatePm = atLocal(
          date ?? today,
          `${String(rawHour === 12 ? 12 : rawHour + 12).padStart(2, '0')}:00`,
        );
        const chosen =
          !date && candidateAm && candidateAm.getTime() > now.getTime()
            ? candidateAm
            : !date && candidatePm && candidatePm.getTime() > now.getTime()
            ? candidatePm
            : rawHour <= 7 && candidatePm
            ? candidatePm
            : candidateAm;
        if (chosen) {
          time = `${String(chosen.getHours()).padStart(2, '0')}:00`;
        }
      }
    }
  }
  if (date && !isValidLocalDate(date)) {
    return {kind: 'ask_time'};
  }
  if (time) {
    target = atLocal(date ?? today, time);
    if (!target) return {kind: 'ask_time'};
    // "Move it to 7" said at 8 PM means tomorrow at 7, not a time already past.
    if (!date && target.getTime() <= now.getTime()) {
      const next = new Date(target);
      next.setDate(next.getDate() + 1);
      target = next;
    }
    date = formatLocalDate(target);
  } else if (parsed.durationMinutes && RELATIVE_LATER.test(t)) {
    target = new Date(now.getTime() + parsed.durationMinutes * 60000);
    date = formatLocalDate(target);
    time = `${String(target.getHours()).padStart(2, '0')}:${String(
      target.getMinutes(),
    ).padStart(2, '0')}`;
  } else if (date) {
    // A day without a time keeps the reminder's own time; reject today or past days.
    return date <= today
      ? {kind: 'ask_time'}
      : {kind: 'reschedule', date, time: null};
  } else {
    // "Call me back later" is a plain snooze (handled before this); "move it" needs a time.
    return move && STRONG_MOVE.test(t) ? {kind: 'ask_time'} : null;
  }

  if (!target || target.getTime() <= now.getTime()) return {kind: 'ask_time'};
  const minutes = minutesUntil(target, now);
  if (callback && minutes >= 1 && minutes <= MAX_CALLBACK_SNOOZE_MINUTES)
    return {kind: 'snooze', minutes};
  return {kind: 'reschedule', date: date as string, time};
};
