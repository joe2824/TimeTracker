import type { Entry } from "../types";
import { fmtDate } from "./time";

export type DayConflict = "full-day-absence" | "project-time" | "absence-taken" | null;

/**
 * Tagesregel: Eine Ganztags-Abwesenheit und Projektzeit schließen sich am selben
 * (lokalen) Tag aus; ein halber Urlaubstag darf neben Projektzeit liegen. Mehr
 * als einen Tag Abwesenheit hat kein Tag.
 *
 * @returns "full-day-absence" wenn ein Projekteintrag an einem Ganztags-Abwesenheitstag liegt,
 *          "project-time" wenn eine Ganztags-Abwesenheit an einem Tag mit Projektzeit liegt,
 *          "absence-taken" wenn die Abwesenheit mit den vorhandenen über einen Tag käme
 *          (beim Bearbeiten nur, wenn der Anteil dabei wächst),
 *          sonst null.
 */
export function dayConflict(
	entries: Entry[],
	candidate: { activityId: string; startTs: number; dayFraction?: number },
	absenceId: string | undefined,
	opts: { excludeId?: string } = {}
): DayConflict {
	const key = fmtDate(candidate.startTs);
	const isAbs = candidate.activityId === absenceId;
	const fullDayAbs = isAbs && (candidate.dayFraction ?? 1) >= 1;

	const sameDay = entries.filter(
		(e) => e.id !== opts.excludeId && fmtDate(e.startTs) === key
	);

	if (
		!isAbs &&
		sameDay.some((e) => e.activityId === absenceId && (e.dayFraction ?? 1) >= 1)
	) {
		return "full-day-absence";
	}
	if (fullDayAbs && sameDay.some((e) => e.activityId !== absenceId)) {
		return "project-time";
	}
	if (isAbs) {
		const taken = sameDay
			.filter((e) => e.activityId === absenceId)
			.reduce((sum, e) => sum + (e.dayFraction ?? 1), 0);
		const fraction = candidate.dayFraction ?? 1;
		// Bestände kennen Tage mit mehr als einem Tag Abwesenheit. Solche Einträge
		// müssen bearbeitbar bleiben, solange die Änderung die Summe nicht erhöht.
		const edited =
			opts.excludeId == null ? undefined : entries.find((e) => e.id === opts.excludeId);
		const sameDayAbsenceEdit =
			edited != null && edited.activityId === absenceId && fmtDate(edited.startTs) === key;
		const grows = !sameDayAbsenceEdit || fraction > (edited.dayFraction ?? 1) + 1e-9;
		if (grows && taken + fraction > 1 + 1e-9) return "absence-taken";
	}
	return null;
}

/**
 * Überschneidet sich die Zeitspanne mit einer bestehenden Projektzeit?
 * Man kann nicht gleichzeitig an zwei Dingen arbeiten.
 *
 * @returns der erste überschneidende Eintrag, sonst null
 */
export function overlapConflict(
	entries: Entry[],
	candidate: { activityId: string; startTs: number; endTs: number | null },
	absenceIds: Set<string>,
	opts: { excludeId?: string; now?: number } = {}
): Entry | null {
	// Ein laufender Timer hat noch kein Ende – erst beim Stoppen steht die Spanne fest.
	if (candidate.endTs == null) return null;
	if (absenceIds.has(candidate.activityId)) return null;

	const now = opts.now ?? Date.now();
	const aStart = candidate.startTs;
	const aEnd = candidate.endTs;

	for (const e of entries) {
		if (e.id === opts.excludeId) continue;
		if (absenceIds.has(e.activityId)) continue;
		const bEnd = e.endTs ?? now;
		if (aStart < bEnd && e.startTs < aEnd) return e;
	}
	return null;
}
