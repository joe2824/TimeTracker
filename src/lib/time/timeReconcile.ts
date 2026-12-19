// Abgleich: LOGA-Tagesstunden gegen die hier erfassten Projektzeiten.
import type { Entry } from "../types";
import type { TimeReportDay } from "../report/timeReport";
import { breakHours, grossHours, hasStamps, isOpenDay, withEstimatedHours } from "../report/timeReport";
import { deductBreakFromHours, grossForNet } from "./breaks";
import {
	clockToMin,
	entryHours,
	fmtDate,
	mergeIntervals,
	openEntryUntil,
	roundToMinute,
	startOfNextDay
} from "./time";
import { dayWorkHours } from "../report/stats";
import { zonedParts } from "./tz";

/** Zeitspanne innerhalb eines Tages, in Minuten ab Mitternacht. */
export interface Interval {
	start: number;
	end: number;
}

export type ReconcileStatus =
	/** Stunden stimmen im Rahmen der Toleranz */
	| "ok"
	/** LOGA kennt Stunden, hier ist nichts erfasst */
	| "missing"
	/** hier ist weniger erfasst als LOGA kennt */
	| "partial"
	/** hier ist mehr erfasst als LOGA kennt */
	| "over"
	/** LOGA kennt keine Stunden (Wochenende/frei) und hier ist auch nichts erfasst */
	| "free"
	/** in LOGA fehlt „Kommen“ oder „Gehen“ – der Tag ist dort noch nicht fertig */
	| "open";

export interface ReconcileDay {
	/** "YYYY-MM-DD" */
	date: string;
	report: TimeReportDay;
	/** Erfasste Stunden dieses Tages (Projektzeit + Abwesenheit), nach Pausenabzug */
	tracked: number;
	/** Erfasste Projektzeit dieses Tages VOR dem Pausenabzug, ohne Abwesenheiten */
	workedGross: number;
	/** LOGA minus erfasst; positiv = es fehlt etwas */
	diff: number;
	status: ReconcileStatus;
	/**
	 * Keine Stempel, aber Stunden in Höhe eines halben oder ganzen Arbeitstags –
	 * in LOGA sieht Urlaub, Feiertag und Gleittag genau so aus. Solche Tage
	 * gehören in „Abwesenheiten“, nicht auf ein Projekt.
	 */
	looksLikeAbsence: boolean;
	/** Tagesanteil für die Abwesenheit (1 oder 0,5), nur wenn looksLikeAbsence */
	absenceFraction: number;
	/** An diesem Tag steht eine Ganztags-Abwesenheit – Projektzeit ist dort gesperrt. */
	blockedByAbsence: boolean;
	/** Irgendeine Abwesenheit (auch ein halber Tag) ist an diesem Tag gebucht. */
	hasAbsence: boolean;
	/** Aus einem Report wurde hier schon einmal nachgetragen. */
	alreadyFilled: boolean;
}

export interface ReconcileOptions {
	/** Stunden eines vollen Arbeitstags (settings.hoursPerDay) */
	hoursPerDay: number;
	/** Ab welcher Abweichung ein Tag auffällt, in Stunden */
	tolerance: number;
	absenceIds: Set<string>;
	now?: number;
	/** Pause automatisch abziehen (settings.breakDeduction). */
	deductBreaks?: boolean;
}

export interface ReconcileSummary {
	days: ReconcileDay[];
	ok: number;
	missing: number;
	partial: number;
	over: number;
	/** Summe der fehlenden Stunden über alle Tage mit „missing“/„partial“ */
	missingHours: number;
}

/** Ab welcher Abweichung ein Tag auffällt, in Stunden: 15 Minuten. */
export const RECONCILE_TOLERANCE = 0.25;

/**
 * `reconcile` mit den Optionen, die sich aus den Einstellungen ergeben – so
 * rechnen Tagesliste und Abgleich garantiert gleich.
 */
export function reconcileWithSettings(
	days: TimeReportDay[],
	entries: Entry[],
	settings: { hoursPerDay: number; breakDeduction: boolean },
	absenceIds: Set<string>,
	now?: number
): ReconcileSummary {
	return reconcile(days, entries, {
		hoursPerDay: settings.hoursPerDay,
		tolerance: RECONCILE_TOLERANCE,
		absenceIds,
		now,
		deductBreaks: settings.breakDeduction
	});
}

/** Den Report eines Monats gegen die erfassten Einträge stellen. */
export function reconcile(
	days: TimeReportDay[],
	entries: Entry[],
	opts: ReconcileOptions
): ReconcileSummary {
	const now = opts.now ?? Date.now();
	const { hoursPerDay, tolerance, absenceIds } = opts;

	// Erfasste Stunden je Tag; Abwesenheiten mit ihrem Tagesanteil.
	// Projektzeit und Abwesenheit getrennt sammeln: die Pause wird nur von der
	// gearbeiteten Zeit abgezogen, nie von einem Urlaubstag.
	const work = dayWorkHours(entries, absenceIds, now);
	const absence = new Map<string, number>();
	const timeOff = new Map<string, number>();
	const fullDayAbsence = new Set<string>();
	const anyAbsence = new Set<string>();
	const filled = new Set<string>();
	for (const e of entries) {
		const day = fmtDate(e.startTs);
		if (absenceIds.has(e.activityId)) {
			const h = entryHours(e, true, hoursPerDay);
			// Der Zeitausgleich zählt NICHT als erfasste Zeit: an einem abgefeierten
			// Tag stempelt niemand, LOGA meldet dort 0 Stunden. Würde er hier
			// mitzählen, stünde an JEDEM solchen Tag ein "zu viel erfasst".
			// Belegt bleibt der Tag trotzdem - der Nachtrag soll nichts hineinschreiben.
			if (e.timeOff !== true) absence.set(day, (absence.get(day) ?? 0) + h);
			else timeOff.set(day, (timeOff.get(day) ?? 0) + h);
			anyAbsence.add(day);
			if ((e.dayFraction ?? 1) >= 1) fullDayAbsence.add(day);
		}
		if (e.source === "loga") filled.add(day);
	}

	const tracked = new Map<string, number>();
	for (const day of new Set([...work.keys(), ...absence.keys()])) {
		const worked = work.get(day) ?? 0;
		const net = opts.deductBreaks ? deductBreakFromHours(worked) : worked;
		tracked.set(day, net + (absence.get(day) ?? 0));
	}

	const out: ReconcileDay[] = [];
	const summary = { ok: 0, missing: 0, partial: 0, over: 0, missingHours: 0 };

	for (const rawReport of days) {
		// Einziger Ort, an dem ein gestempelter, aber noch nicht verrechneter Tag
		// (LOGA meldet 0 h) auf die geschätzten Stunden aufgelöst wird – wirkt
		// dadurch bei jedem Aufruf, nicht erst nach einem erneuten Einlesen.
		const report = withEstimatedHours(rawReport);
		const reportHours = roundToMinute(report.hours);
		// Führt LOGA den abgefeierten Tag doch mit Stunden (dem Tagessoll), deckt
		// der Zeitausgleich die Lücke – aber nie mehr, sonst wäre er wieder Überhang.
		const plain = tracked.get(report.date) ?? 0;
		const covered = Math.min(timeOff.get(report.date) ?? 0, Math.max(0, reportHours - plain));
		const trackedHours = roundToMinute(plain + covered);
		const diff = roundToMinute(reportHours - trackedHours);

		let status: ReconcileStatus;
		if (reportHours <= 0) {
			// Wochenende/frei. Nur auffällig, wenn hier trotzdem Zeit steht.
			status = trackedHours > tolerance ? "over" : "free";
		} else if (diff > tolerance) {
			status = trackedHours <= tolerance ? "missing" : "partial";
		} else if (diff < -tolerance) {
			status = "over";
		} else {
			status = "ok";
		}

		// Nur eine Seite gestempelt: LOGA ist mit dem Tag noch nicht durch. Die
		// Stunden dort sind bis dahin das Tagessoll und keine gemessene Zeit –
		// „zu viel“ wäre ebenso eine Falschmeldung wie „fehlt“, und ein Nachtrag
		// schriebe Projektzeit in den Rest des laufenden Tages.
		if (status !== "ok" && isOpenDay(report)) status = "open";

		// Kein Stempel, aber Stunden: Urlaub, Feiertag oder Gleittag. LOGA
		// unterscheidet das nicht – hier ist alles drei „Abwesenheit“.
		const fullDay = hoursPerDay > 0 && Math.abs(reportHours - hoursPerDay) <= tolerance;
		const halfDay = hoursPerDay > 0 && Math.abs(reportHours - hoursPerDay / 2) <= tolerance;
		// Schon EIN Stempel schliesst das aus: am laufenden Tag fehlt nur das Gehen,
		// und LOGA führt ihn bis dahin mit dem Tagessoll.
		const unstamped = !report.firstIn && !report.lastOut;
		const looksLikeAbsence = unstamped && reportHours > 0 && (fullDay || halfDay);
		const absenceFraction = fullDay ? 1 : 0.5;

		out.push({
			date: report.date,
			report,
			tracked: trackedHours,
			workedGross: roundToMinute(work.get(report.date) ?? 0),
			diff,
			status,
			looksLikeAbsence,
			absenceFraction,
			blockedByAbsence: fullDayAbsence.has(report.date),
			hasAbsence: anyAbsence.has(report.date),
			alreadyFilled: filled.has(report.date)
		});

		if (status === "ok") summary.ok++;
		else if (status === "missing") summary.missing++;
		else if (status === "partial") summary.partial++;
		else if (status === "over") summary.over++;
		if (status === "missing" || status === "partial") summary.missingHours += diff;
	}

	return { days: out, ...summary, missingHours: roundToMinute(summary.missingHours) };
}

// ---------- Nachtrag planen ----------

/** "HH:MM" -> Minuten ab Mitternacht; 0 bei unlesbarer Angabe. */
function clockMinOr0(t: string): number {
	return clockToMin(t) ?? 0;
}

/**
 * Minuten seit lokaler Mitternacht – aus der WANDUHR, nicht aus der Differenz
 * zum Tagesbeginn.
 */
function minutesOfDay(ts: number): number {
	const p = zonedParts(ts);
	return p.hour * 60 + p.minute;
}

/**
 * Wie `minutesOfDay`, aber auf die naechste Minute aufgerundet. Fuer das ENDE
 * einer belegten Spanne: ein per Timer gestoppter Eintrag endet selten exakt
 * auf der Minute, und auf die Minute abgeschnitten gaelten seine letzten
 * Sekunden faelschlich als frei. Ein Nachtrag, der dort ansetzt, wuerde sich
 * beim Speichern (sekundengenaue Ueberschneidungspruefung) dann doch stossen.
 */
function ceilMinutesOfDay(ts: number): number {
	const p = zonedParts(ts);
	const min = p.hour * 60 + p.minute;
	return p.second > 0 ? min + 1 : min;
}

/** Die von vorhandenen Einträgen belegten Spannen eines Tages, zusammengefasst. */
export function occupiedIntervals(entries: Entry[], date: string, now: number): Interval[] {
	const raw: Interval[] = [];
	for (const e of entries) {
		if (fmtDate(e.startTs) !== date) continue;
		const end = e.endTs ?? openEntryUntil(e, now);
		// Abwesenheiten sind tagesgenau (start == end) und belegen keine Uhrzeit.
		if (end <= e.startTs) continue;
		// Über Mitternacht: an der Tagesgrenze kappen. Genau dort wäre die
		// Wanduhrzeit wieder 00:00 – gemeint ist aber das Tagesende.
		const dayEnd = startOfNextDay(e.startTs);
		const stop = Math.min(end, dayEnd);
		raw.push({
			start: minutesOfDay(e.startTs),
			end: stop >= dayEnd ? 1440 : ceilMinutesOfDay(stop)
		});
	}
	return mergeIntervals(raw);
}

/** `window` ohne die belegten Spannen. */
export function freeIntervals(window: Interval, occupied: Interval[]): Interval[] {
	const out: Interval[] = [];
	let cursor = window.start;
	for (const iv of occupied) {
		if (iv.end <= cursor) continue;
		if (iv.start >= window.end) break;
		if (iv.start > cursor) out.push({ start: cursor, end: Math.min(iv.start, window.end) });
		cursor = Math.max(cursor, iv.end);
		if (cursor >= window.end) break;
	}
	if (cursor < window.end) out.push({ start: cursor, end: window.end });
	return out.filter((iv) => iv.end > iv.start);
}

/**
 * Aus den freien Spannen abwechselnd nehmen und überspringen.
 * `steps` wird der Reihe nach abgearbeitet, jede Angabe in Minuten.
 */
function carve(free: Interval[], steps: { take: boolean; min: number }[]): Interval[] {
	const out: Interval[] = [];
	let idx = 0;
	let pos = free[0]?.start ?? 0;

	for (const step of steps) {
		let left = step.min;
		while (left > 0 && idx < free.length) {
			const iv = free[idx];
			if (pos < iv.start) pos = iv.start;
			const use = Math.min(iv.end - pos, left);
			if (use > 0) {
				if (step.take) {
					const last = out[out.length - 1];
					// Zwei Stücke, die exakt aneinander stossen, sind eines.
					if (last && last.end === pos) last.end = pos + use;
					else out.push({ start: pos, end: pos + use });
				}
				pos += use;
				left -= use;
			}
			if (pos >= iv.end) {
				idx++;
				pos = free[idx]?.start ?? 0;
			}
		}
	}
	return out;
}

export interface FillPlan {
	/** "absence" = Abwesenheitstag buchen, "time" = Zeitblöcke anlegen */
	kind: "absence" | "time";
	/** nur bei kind === "absence" */
	fraction: number;
	/** Blöcke INNERHALB der Stempelzeiten; Minuten ab Mitternacht */
	blocks: Interval[];
	/** Summe von `blocks` bzw. der Abwesenheit in Stunden */
	hours: number;
	/** Blöcke JENSEITS der Stempelzeiten. */
	extraBlocks: Interval[];
	/** Summe von `extraBlocks` in Stunden */
	extraHours: number;
}

export interface FillOptions {
	/** Beginn des Ersatzfensters, wenn keine Stempel vorliegen ("HH:MM") */
	defaultStart: string;
	/** Uhrzeit, an der die Pause bevorzugt liegt ("HH:MM") */
	lunchAt: string;
	now?: number;
	/** Zieht die App die Pause selbst ab (settings.breakDeduction)? */
	deductBreaks?: boolean;
}

export const DEFAULT_FILL_OPTIONS: FillOptions = { defaultStart: "09:00", lunchAt: "12:00" };

/**
 * Wie die fehlende Zeit eines Tages nachgetragen wird.
 *
 * @returns null, wenn nichts nachzutragen ist oder kein Platz bleibt
 */
export function planFill(
	day: ReconcileDay,
	entries: Entry[],
	opts: FillOptions = DEFAULT_FILL_OPTIONS
): FillPlan | null {
	// An `status` hängen, nicht am blossen Vorzeichen von `diff`: das fängt auch
	// Differenzen im Rundungsbereich ab, die als „stimmt“ durchgehen.
	if (day.status !== "missing" && day.status !== "partial") return null;
	if (day.diff <= 0) return null;

	const now = opts.now ?? Date.now();
	const occupied = occupiedIntervals(entries, day.date, now);

	if (day.looksLikeAbsence) {
		// Schon eine Abwesenheit am Tag -> nichts zu tun. Auch ein HALBER Tag
		// zählt: ein zweiter Eintrag daneben würde nicht abgewiesen, sondern
		// stillschweigend doppelt gebucht (7,5 h + 3,75 h = 11,25 h).
		if (day.hasAbsence) return null;
		// Eine GANZTAGS-Abwesenheit und Projektzeit am selben Tag schliessen sich
		// aus (App-Regel); ein halber Tag darf daneben liegen. Ohne diese Wache
		// stünde hier ein Vorschlag, den addEntry beim Übernehmen abweist – bei
		// einer Sammelübernahme für jeden solchen Tag mit eigener Fehlermeldung.
		if (day.absenceFraction >= 1 && occupied.length > 0) return null;
		return {
			kind: "absence",
			fraction: day.absenceFraction,
			blocks: [],
			hours: day.diff,
			extraBlocks: [],
			extraHours: 0
		};
	}

	// An einem Ganztags-Abwesenheitstag gibt es keine Projektzeit (App-Regel).
	if (day.blockedByAbsence) return null;

	// Zieht die App die Pause selbst ab, ist die Zielgrösse die ANWESENHEIT:
	// LOGA-Stunden sind netto, eins zu eins eingetragen bekämen sie den Abzug
	// ein zweites Mal und der Tag bliebe dauerhaft zu niedrig.
	const missing = opts.deductBreaks
		? Math.max(0, grossForNet(day.report.hours) - day.workedGross)
		: day.diff;
	const missingMin = Math.round(missing * 60);
	if (missingMin <= 0) return null;

	const pauseMin = Math.round(breakHours(day.report) * 60);

	// Fenster: die Anwesenheit laut Stempeln, sonst ein Ersatzfenster ab
	// defaultStart, das die fehlende Zeit samt Pause fasst.
	let window: Interval;
	// true = das Stempelfenster reicht nicht, es wurde verlängert.
	let stretched = false;
	// Ende der Stempelzeiten – die Grenze, ab der Nachtrag als „nicht gestempelt“
	// gilt. Ohne Verlängerung gibt es diese Grenze nicht.
	let stampEnd = Infinity;
	if (hasStamps(day.report)) {
		window = { start: clockMinOr0(day.report.firstIn!), end: clockMinOr0(day.report.lastOut!) };
		if (window.end <= window.start) window.end = 1440; // über Mitternacht gestempelt
		// Der Report kann MEHR Stunden melden, als zwischen Kommen und Gehen
		// liegen (nachgebuchte Zeit, Dienstreise, Korrektur) – ohne Verlängerung
		// liesse sich so ein Tag nie vollständig nachtragen.
		if (day.report.hours > grossHours(day.report)) {
			stampEnd = window.end;
			window.end = 1440;
			stretched = true;
		}
	} else {
		const start = clockMinOr0(opts.defaultStart);
		window = { start, end: Math.min(1440, start + missingMin + pauseMin) };
	}

	const free = freeIntervals(window, occupied);
	const freeMin = free.reduce((s, iv) => s + (iv.end - iv.start), 0);
	if (freeMin <= 0) return null;

	const takeMin = Math.min(missingMin, freeMin);
	const slack = freeMin - takeMin;

	let blocks: Interval[];
	// Keine Lücke aussparen, wenn der Abzug sie ohnehin erledigt oder das
	// Fenster ohnehin schon über die Stempelzeiten hinaus verlängert wurde –
	// dort ist von der ursprünglichen Tagesform nichts mehr übrig.
	if (slack <= 0 || opts.deductBreaks || stretched) {
		blocks = carve(free, [{ take: true, min: takeMin }]);
	} else {
		// Arbeit vor der Mittagspause: so viel freie Zeit, wie vor `lunchAt` liegt.
		const lunch = clockMinOr0(opts.lunchAt);
		const beforeLunch = free.reduce(
			(s, iv) => s + Math.max(0, Math.min(iv.end, lunch) - iv.start),
			0
		);
		const first = Math.min(beforeLunch, takeMin);
		blocks = carve(free, [
			{ take: true, min: first },
			{ take: false, min: slack },
			{ take: true, min: takeMin - first }
		]);
	}

	blocks = blocks.filter((b) => b.end > b.start);
	if (blocks.length === 0) return null;

	// An der Stempelgrenze auftrennen: was dahinter liegt, wurde in LOGA gebucht,
	// aber nicht gestempelt – und gehört damit meist auf eine andere Aktivität.
	const inside: Interval[] = [];
	const extra: Interval[] = [];
	for (const b of blocks) {
		if (b.end <= stampEnd) inside.push(b);
		else if (b.start >= stampEnd) extra.push(b);
		else {
			inside.push({ start: b.start, end: stampEnd });
			extra.push({ start: stampEnd, end: b.end });
		}
	}
	const sum = (list: Interval[]) => list.reduce((acc, b) => acc + (b.end - b.start), 0) / 60;
	return {
		kind: "time",
		fraction: 1,
		blocks: inside,
		hours: sum(inside),
		extraBlocks: extra,
		extraHours: sum(extra)
	};
}

/**
 * Auf wie viele Stunden EIN Eintrag gesetzt werden muss, damit sein Tag auf die
 * von LOGA gemeldete Zeit kommt.
 *
 * @param reportHours "Arbeitszeit täglich" des Tages (netto)
 * @param othersWorked Projektzeit der UEBRIGEN Einträge des Tages, vor Abzug
 * @param othersAbsent Abwesenheitsstunden des Tages
 * @returns Stunden; 0 oder negativ heisst „über diesen Eintrag nicht zu regeln“
 */
export function targetEntryHours(
	reportHours: number,
	othersWorked: number,
	othersAbsent: number,
	deductBreaks = false
): number {
	const net = reportHours - othersAbsent;
	const gross = deductBreaks ? grossForNet(net) : net;
	return gross - othersWorked;
}

// ---------------------------------------------------------------- Verteilen

/** Ein Projekt mit seinem Anteil an der Gesamtzeit (0..1). */
export interface Share {
	id: string;
	/** Anteil als Bruchteil, nicht als Prozent. */
	share: number;
}

/**
 * Einen Regler auf `value` setzen und die übrigen so nachziehen, dass die Summe
 * 100 bleibt – im Verhältnis ihrer bisherigen Werte.
 *
 * @param pcts aktuelle Anteile in Prozent
 * @param index der Regler, an dem gezogen wurde
 * @param value sein neuer Wert (0..100)
 */
export function rebalanceShares(pcts: number[], index: number, value: number): number[] {
	const out = [...pcts];
	if (out.length === 0) return out;
	const val = Math.max(0, Math.min(100, Math.round(value)));
	out[index] = val;
	if (out.length === 1) {
		out[index] = 100;
		return out;
	}

	const rest = 100 - val;
	const others = out.map((p, i) => ({ p, i })).filter((o) => o.i !== index);
	const sum = others.reduce((s, o) => s + o.p, 0);
	let left = rest;
	others.forEach((o, k) => {
		const last = k === others.length - 1;
		// Alles auf null: dann gleichmäßig, sonst bliebe der Rest liegen.
		const want = sum === 0 ? Math.round(rest / others.length) : Math.round((o.p / sum) * rest);
		out[o.i] = last ? left : Math.max(0, Math.min(left, want));
		left -= out[o.i];
	});
	return out;
}

/** Wie die Anteile auf die Tage kommen. */
export type SplitMode = "days" | "within";

/**
 * Die Zeit EINES Tages der Reihe nach auf mehrere Projekte schneiden.
 *
 * @param blocks zusammenhängende Zeitblöcke des Tages (Minuten ab Mitternacht)
 * @param shares Projekte mit Anteilen; müssen sich nicht auf 1 summieren
 */
export function splitBlocks(blocks: Interval[], shares: Share[]): { id: string; blocks: Interval[] }[] {
	const active = shares.filter((s) => s.id && s.share > 0);
	if (active.length === 0 || blocks.length === 0) return [];
	if (active.length === 1) return [{ id: active[0].id, blocks: [...blocks] }];

	const total = blocks.reduce((acc, b) => acc + (b.end - b.start), 0);
	const weight = active.reduce((acc, s) => acc + s.share, 0);
	// Minuten je Projekt; das letzte bekommt, was die Rundung übrig lässt.
	const quota = active.map((s) => Math.round((total * s.share) / weight));
	quota[quota.length - 1] = total - quota.slice(0, -1).reduce((a, b) => a + b, 0);

	const out: { id: string; blocks: Interval[] }[] = [];
	let idx = 0;
	let pos = blocks[0].start;
	for (let i = 0; i < active.length; i++) {
		let left = quota[i];
		const mine: Interval[] = [];
		while (left > 0 && idx < blocks.length) {
			const room = blocks[idx].end - pos;
			const take = Math.min(room, left);
			if (take > 0) mine.push({ start: pos, end: pos + take });
			pos += take;
			left -= take;
			if (pos >= blocks[idx].end) {
				idx++;
				pos = blocks[idx]?.start ?? pos;
			}
		}
		if (mine.length > 0) out.push({ id: active[i].id, blocks: mine });
	}
	return out;
}

/**
 * GANZE Tage auf mehrere Projekte verteilen, so dass die Anteile über den
 * Zeitraum möglichst genau hinkommen.
 *
 * @param days Tage in der Reihenfolge, in der sie vergeben werden (Datum + Stunden)
 * @returns Zuordnung Datum -> Projekt; leer, wenn nichts zu verteilen ist
 */
export function distributeDays(
	days: { date: string; hours: number }[],
	shares: Share[]
): Record<string, string> {
	const active = shares.filter((s) => s.id && s.share > 0);
	const out: Record<string, string> = {};
	if (active.length === 0 || days.length === 0) return out;
	if (active.length === 1) {
		for (const d of days) out[d.date] = active[0].id;
		return out;
	}

	const weight = active.reduce((acc, s) => acc + s.share, 0);
	const totalHours = days.reduce((acc, d) => acc + d.hours, 0);
	const target = active.map((s) => (totalHours * s.share) / weight);
	const got = active.map(() => 0);

	for (const day of days) {
		let best = 0;
		let bestGap = -Infinity;
		for (let i = 0; i < active.length; i++) {
			const gap = target[i] - got[i];
			if (gap > bestGap) {
				bestGap = gap;
				best = i;
			}
		}
		out[day.date] = active[best].id;
		got[best] += day.hours;
	}
	return out;
}
