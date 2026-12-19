import { describe, expect, it } from "vitest";
import { defaultSettings } from "../types";
import { stampFields as stampWith } from "./fieldMerge";
import { lostLocalSetting, mergeSettings, SETTINGS_FIELDS, type StampedSettings } from "./settingsMerge";

const stampFields = (before: StampedSettings | null, after: StampedSettings, now: number) =>
	stampWith(before, after, now, SETTINGS_FIELDS);

const T1 = 1_000;
const T2 = 2_000;
const NOW = 9_000;

const settings = (over: Partial<StampedSettings> = {}): StampedSettings => ({ ...defaultSettings, ...over });

describe("stampFields", () => {
	it("stempelt nur, was sich geändert hat", () => {
		const before = settings({ updatedAt: T1, fieldUpdatedAt: { bossEmail: T1 } });
		const after = { ...before, senderName: "Anna Meier" };

		const stamps = stampFields(before, after, NOW).fieldUpdatedAt!;

		expect(stamps.senderName).toBe(NOW);
		expect(stamps.bossEmail).toBe(T1);
		expect(stamps.usageLastDay).toBeUndefined();
	});

	it("ein Stand ohne Feldstempel gibt jedem Feld die Zeit seines Datensatzes", () => {
		// Stand einer älteren Fassung: seine Felder sind so alt wie er, nicht neu.
		const before = settings({ updatedAt: T1, bossEmail: "anna.meier@firma.de" });
		const after = { ...before, usageLastDay: "2026-10-05" };

		const stamps = stampFields(before, after, NOW).fieldUpdatedAt!;

		expect(stamps.bossEmail).toBe(T1);
		expect(stamps.usageLastDay).toBe(NOW);
	});

	it("ein Feld, das eine neue Fassung mit Voreinstellung nachträgt, gilt nicht als geändert", () => {
		// Sonst schöbe jedes Gerät nach einem Update die Voreinstellung über
		// das, was auf einem anderen Gerät schon eingestellt wurde.
		const { bossMode: _, ...older } = settings({ updatedAt: T1, fieldUpdatedAt: {} });
		const after = settings({ updatedAt: T1, fieldUpdatedAt: {} });

		expect(stampFields(older as StampedSettings, after, NOW).fieldUpdatedAt!.bossMode).toBeUndefined();
	});

	it("auf einem frischen Gerät zählt nur, was von der Voreinstellung abweicht", () => {
		const stamps = stampFields(null, settings({ usageLastDay: "2026-10-05" }), NOW).fieldUpdatedAt!;
		expect(stamps).toEqual({ usageLastDay: NOW });
	});

	it("behält einen mitgebrachten jüngeren Stempel", () => {
		// Der Abgleich legt Zusammengeführtes mit den Stempeln des anderen Geräts ab.
		const before = settings({ updatedAt: T1, fieldUpdatedAt: { bossEmail: T1 } });
		const after = settings({ bossEmail: "anna.meier@firma.de", fieldUpdatedAt: { bossEmail: T2 } });

		expect(stampFields(before, after, NOW).fieldUpdatedAt!.bossEmail).toBe(T2);
	});
});

describe("mergeSettings", () => {
	it("nimmt je Feld die jüngere Änderung", () => {
		const local = settings({
			updatedAt: T2,
			bossEmail: "",
			usageLastDay: "2026-10-05",
			fieldUpdatedAt: { usageLastDay: T2 }
		});
		const remote = settings({
			updatedAt: T1,
			rev: 4,
			bossEmail: "anna.meier@firma.de",
			usageLastDay: "2026-10-01",
			fieldUpdatedAt: { bossEmail: T1, usageLastDay: T1 - 1 }
		});

		const merged = mergeSettings(local, remote);

		expect(merged.bossEmail).toBe("anna.meier@firma.de");
		expect(merged.usageLastDay).toBe("2026-10-05");
		expect(merged.fieldUpdatedAt).toEqual({ bossEmail: T1, usageLastDay: T2 });
		expect(merged.rev).toBe(4);
		expect(merged.updatedAt).toBe(T2);
	});

	it("ein wochenalter Browser-Stand, der vor dem Abholen schreibt, leert keine Felder", () => {
		// Der Browser öffnet mit einem Stand aus einer älteren Fassung, in dem
		// Name und Adresse noch fehlen, und meldet sich als aktiv, bevor der
		// Abgleich den Stand des Rechners geholt hat.
		const stale = settings({ updatedAt: T1, bossEmail: "", senderName: "" });
		const written = stampFields(stale, { ...stale, usageLastDay: "2026-10-08" }, NOW);
		const fromDesktop = settings({
			updatedAt: T2,
			bossEmail: "anna.meier@firma.de",
			senderName: "Anna Meier",
			fieldUpdatedAt: { bossEmail: T2, senderName: T2 }
		});

		const merged = mergeSettings({ ...written, updatedAt: NOW }, fromDesktop);

		expect(merged.bossEmail).toBe("anna.meier@firma.de");
		expect(merged.senderName).toBe("Anna Meier");
		expect(merged.usageLastDay).toBe("2026-10-08");
	});

	it("zwei Stände ohne Feldstempel entscheidet der Datensatz als Ganzes", () => {
		const local = settings({ updatedAt: T1, bossEmail: "alt@firma.de" });
		const remote = settings({ updatedAt: T2, bossEmail: "neu@firma.de" });

		expect(mergeSettings(local, remote).bossEmail).toBe("neu@firma.de");
		expect(mergeSettings(remote, local).bossEmail).toBe("neu@firma.de");
	});

	it("vereinigt die Gesendet-Vermerke, gleich wer gewinnt", () => {
		const local = settings({ updatedAt: T1, reportSentMonths: ["2026-08"], fieldUpdatedAt: { reportSentMonths: T1 } });
		const remote = settings({ updatedAt: T2, reportSentMonths: ["2026-09"], fieldUpdatedAt: { reportSentMonths: T2 } });

		expect(mergeSettings(local, remote).reportSentMonths).toEqual(["2026-08", "2026-09"]);
	});

	it("vereinigt Stichwort-Zuordnungen und abgelehnte Zusammenführungen zweier Geräte", () => {
		// Beide wachsen nur: was ein Gerät dazulernt, darf das andere nicht verdrängen.
		const local = settings({
			updatedAt: T1,
			calendarKeywordMap: { standup: "a1", review: "a2" },
			teamMergeDeclined: ["x"],
			fieldUpdatedAt: { calendarKeywordMap: T1, teamMergeDeclined: T1 }
		});
		const remote = settings({
			updatedAt: T2,
			calendarKeywordMap: { review: "a3", planung: "a4" },
			teamMergeDeclined: ["y"],
			fieldUpdatedAt: { calendarKeywordMap: T2, teamMergeDeclined: T2 }
		});

		const merged = mergeSettings(local, remote);

		expect(merged.calendarKeywordMap).toEqual({ standup: "a1", review: "a3", planung: "a4" });
		expect(merged.teamMergeDeclined).toEqual(["x", "y"]);
	});
});

describe("lostLocalSetting", () => {
	const base = settings({ reportSentMonths: [], updatedAt: 10, deviceId: "a", rev: 1 });
	/** Ein Schreibvorgang auf `from`, gestempelt wie vom Schreib-Haken. */
	const written = (from: StampedSettings, over: Partial<StampedSettings>, at: number): StampedSettings => ({
		...stampFields(from, { ...from, ...over }, at),
		updatedAt: at
	});

	it("meldet keinen Verlust, wenn zwei Geräte je einen Gesendet-Vermerk beisteuern", () => {
		const local = written(base, { reportSentMonths: ["2026-08"] }, 100);
		const remote = { ...written(base, { reportSentMonths: ["2026-09"] }, 90), deviceId: "b", rev: 2 };

		const merged = mergeSettings(local, remote);

		expect(merged.reportSentMonths).toEqual(["2026-08", "2026-09"]);
		expect(lostLocalSetting(local, merged)).toBe(false);
	});

	it("meldet keinen Verlust, wenn beide Geräte ein Stichwort und eine Ablehnung dazulernen", () => {
		const local = written(base, { calendarKeywordMap: { standup: "a1" }, teamMergeDeclined: ["x"] }, 100);
		const remote = {
			...written(base, { calendarKeywordMap: { planung: "a4" }, teamMergeDeclined: ["y"] }, 200),
			deviceId: "b",
			rev: 2
		};

		const merged = mergeSettings(local, remote);

		expect(merged.calendarKeywordMap).toEqual({ standup: "a1", planung: "a4" });
		expect(lostLocalSetting(local, merged)).toBe(false);
	});

	it("meldet ein gewöhnliches Feld, das einer jüngeren Änderung unterliegt", () => {
		const local = written(base, { bossEmail: "anna.meier@firma.de" }, 100);
		const remote = { ...written(base, { bossEmail: "chefin@firma.de" }, 200), deviceId: "b", rev: 2 };

		expect(lostLocalSetting(local, mergeSettings(local, remote))).toBe(true);
	});

	it("meldet ein gerade umgehängtes Stichwort, das drüben jünger anders zugeordnet wurde", () => {
		const start = written(base, { calendarKeywordMap: { review: "a2" } }, 20);
		const local = written(start, { calendarKeywordMap: { review: "a1" } }, 100);
		const remote = { ...written(start, { calendarKeywordMap: { review: "a3" } }, 200), deviceId: "b", rev: 2 };

		const merged = mergeSettings(local, remote);

		expect(merged.calendarKeywordMap).toEqual({ review: "a3" });
		expect(lostLocalSetting(local, merged)).toBe(true);
	});

	it("meldet eine abweichende Zuordnung nicht, wenn der letzte Schreibvorgang sie nicht angefasst hat", () => {
		const start = written(base, { calendarKeywordMap: { review: "a2" } }, 20);
		const remapped = written(start, { calendarKeywordMap: { review: "a1" } }, 50);
		const local = written(remapped, { usageLastDay: "2026-10-05" }, 100);
		const remote = { ...written(start, { calendarKeywordMap: { review: "a3" } }, 200), deviceId: "b", rev: 2 };

		const merged = mergeSettings(local, remote);

		expect(merged.usageLastDay).toBe("2026-10-05");
		expect(lostLocalSetting(local, merged)).toBe(false);
	});

	it("meldet einen Vermerk, eine Ablehnung oder ein Stichwort, das im Ergebnis fehlt", () => {
		const local = written(
			base,
			{ reportSentMonths: ["2026-08"], teamMergeDeclined: ["x"], calendarKeywordMap: { standup: "a1" } },
			50
		);
		const later = written(local, { usageLastDay: "2026-10-05" }, 100);

		expect(lostLocalSetting(later, { ...later, reportSentMonths: [] })).toBe(true);
		expect(lostLocalSetting(later, { ...later, teamMergeDeclined: [] })).toBe(true);
		expect(lostLocalSetting(later, { ...later, calendarKeywordMap: {} })).toBe(true);
		expect(lostLocalSetting(later, later)).toBe(false);
	});
});
