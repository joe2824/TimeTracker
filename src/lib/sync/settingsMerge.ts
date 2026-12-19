// Die Einstellungen feldweise - siehe fieldMerge.ts. Besonderheiten: ein
// fehlendes Feld ist die Voreinstellung, und was nur wächst, wird vereinigt.
import { defaultSettings, type Settings, type SyncMeta } from "../types";
import { lostLocalField, mergeFields, type FieldRules } from "./fieldMerge";

/** Einstellungen samt Abgleich-Spuren, wie sie auf der Platte und beim Server liegen. */
export type StampedSettings = Settings & SyncMeta;

/**
 * Ein fehlendes Feld ist die Voreinstellung. Auf einem frischen Gerät zählt
 * damit nur, was davon abweicht - sonst schöbe es seine Voreinstellungen über
 * das, was das Konto längst eingestellt hat.
 */
export const SETTINGS_FIELDS: FieldRules = { defaults: defaultSettings };

const union = (a: string[] | undefined, b: string[] | undefined): string[] =>
	[...new Set([...(a ?? []), ...(b ?? [])])].sort();

/**
 * Zwei Stände feldweise zusammenführen. Gesendet-Vermerke, abgelehnte
 * Zusammenführungen und Stichwort-Zuordnungen wachsen nur: was ein Gerät
 * dazugelernt hat, darf das andere nicht verdrängen. Bei einem Stichwort, das
 * beide kennen, gilt die jüngere Zuordnung.
 */
export function mergeSettings(local: StampedSettings, remote: StampedSettings): StampedSettings {
	const merged = mergeFields(local, remote, SETTINGS_FIELDS);
	return {
		...merged,
		reportSentMonths: union(local.reportSentMonths, remote.reportSentMonths),
		teamMergeDeclined: union(local.teamMergeDeclined, remote.teamMergeDeclined),
		calendarKeywordMap: {
			...local.calendarKeywordMap,
			...remote.calendarKeywordMap,
			...merged.calendarKeywordMap
		}
	};
}

const missesAny = (own: string[] | undefined, merged: string[] | undefined): boolean =>
	(own ?? []).some((item) => !(merged ?? []).includes(item));

/**
 * Ob beim Zusammenführen eine eigene Einstellung unterlegen ist. Was nur
 * wächst, weicht nach dem Vereinigen fast immer vom eigenen Stand ab, ohne
 * dass etwas fehlt - dort zählt nur, was von hier wirklich weg oder anders ist.
 */
export function lostLocalSetting(local: StampedSettings, merged: StampedSettings): boolean {
	const plain = (s: StampedSettings) => {
		const { reportSentMonths: _r, teamMergeDeclined: _t, calendarKeywordMap: _c, ...rest } = s;
		return rest;
	};
	if (lostLocalField(plain(local), plain(merged), SETTINGS_FIELDS)) return true;
	if (missesAny(local.reportSentMonths, merged.reportSentMonths)) return true;
	if (missesAny(local.teamMergeDeclined, merged.teamMergeDeclined)) return true;

	const own = local.calendarKeywordMap ?? {};
	const now = merged.calendarKeywordMap ?? {};
	const keywords = Object.keys(own);
	if (keywords.some((k) => !Object.hasOwn(now, k))) return true;
	// Auf die eigenen Stichwörter beschränkt, entscheidet der Feldstempel wie bei
	// jedem anderen Feld, ob eine abweichende Zuordnung eine eigene Änderung trifft.
	const { updatedAt, fieldUpdatedAt } = local;
	return lostLocalField(
		{ updatedAt, fieldUpdatedAt, calendarKeywordMap: own },
		{ calendarKeywordMap: Object.fromEntries(keywords.map((k) => [k, now[k]])) },
		SETTINGS_FIELDS
	);
}
