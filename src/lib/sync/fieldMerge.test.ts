import { describe, expect, it } from "vitest";
import type { Entry, SyncMeta } from "../types";
import { ACTIVITY_FIELDS, ENTRY_FIELDS, lostLocalField, mergeFields, overlayTouched, stampFields } from "./fieldMerge";

const base: Entry = {
	id: "e1",
	activityId: "a1",
	startTs: 100,
	endTs: 200,
	note: "",
	source: "manual",
	updatedAt: 10,
	rev: 1,
	fieldUpdatedAt: {}
};

/** Ein Datensatz mit beliebigen Feldern - für Fälle, in denen Felder fehlen dürfen. */
type Loose = SyncMeta & Record<string, unknown>;

describe("Feldgruppen", () => {
	it("Beginn und Ende kommen immer vom selben Gerät", () => {
		// Handy verschiebt den Beginn, der Rechner danach das Ende: ein Lauf aus
		// dem Beginn des einen und dem Ende des anderen hätte niemand erfasst.
		const phone = stampFields(base, { ...base, startTs: 50 }, 20, ENTRY_FIELDS);
		const desktop = stampFields(base, { ...base, endTs: 300 }, 30, ENTRY_FIELDS);

		const merged = mergeFields(phone, { ...desktop, rev: 2 }, ENTRY_FIELDS);

		expect([merged.startTs, merged.endTs]).toEqual([100, 300]);
		expect(merged.fieldUpdatedAt).toEqual({ startTs: 30 });
	});

	it("andere Felder desselben Eintrags bleiben getrennt", () => {
		const phone = stampFields(base, { ...base, note: "Kundentermin" }, 20, ENTRY_FIELDS);
		const desktop = stampFields(base, { ...base, endTs: 300 }, 30, ENTRY_FIELDS);

		const merged = mergeFields(phone, { ...desktop, rev: 2 }, ENTRY_FIELDS);

		expect(merged).toMatchObject({ note: "Kundentermin", endTs: 300, rev: 2 });
	});

	it("ein Feld, das eine ältere Fassung entfernt hat, bleibt entfernt", () => {
		// Ohne Feldstempel ist ein fehlendes Feld bei Aktivitäten und Einträgen
		// eine Aussage (Farbe entfernt) - so alt wie der Datensatz, nicht uralt.
		const activity = { id: "a1", name: "Alpha", sortOrder: 0, archived: false, isAbsence: false };
		const local = { ...activity, color: "#f00", updatedAt: 10, rev: 1 };
		const remote = { ...activity, updatedAt: 20, rev: 2 };

		expect(mergeFields(local, remote, ACTIVITY_FIELDS)).not.toHaveProperty("color");
	});

	it("zwei Stände ohne Feldstempel bekommen keine - sonst ginge jeder Altbestand erneut hinauf", () => {
		const { fieldUpdatedAt: _, ...legacy } = base;
		const merged = mergeFields(legacy as Entry, { ...legacy, rev: 2 } as Entry, ENTRY_FIELDS);
		expect(merged.fieldUpdatedAt).toBeUndefined();
	});
});

describe("overlayTouched", () => {
	it("nimmt von der App nur die angefassten Felder, den Rest von der Platte", () => {
		const onDisk = { ...base, note: "vom Handy", updatedAt: 50, rev: 2, fieldUpdatedAt: { note: 50 } };
		const ours = { ...base, activityId: "a2" };

		const out = overlayTouched(base, ours, onDisk, ENTRY_FIELDS);

		expect(out).toMatchObject({ activityId: "a2", note: "vom Handy", rev: 2, updatedAt: 50 });
		expect(out.fieldUpdatedAt).toEqual({ note: 50 });
	});

	it("schreibt der Abgleich sein jüngeres Ergebnis, gelten dessen Fassung und Stempel", () => {
		const merged = { ...base, note: "neu", updatedAt: 80, rev: 3, fieldUpdatedAt: { note: 80 } };

		const out = overlayTouched(base, merged, base, ENTRY_FIELDS);

		expect(out).toMatchObject({ note: "neu", updatedAt: 80, rev: 3, fieldUpdatedAt: { note: 80 } });
	});
});

describe("entfernte Felder", () => {
	const v0: Loose = { id: "x", name: "A", color: "#f00", updatedAt: 10, deviceId: "a" };

	it("der Stempel eines entfernten Feldes übersteht spätere Schreibvorgänge", () => {
		const { color: _, ...uncolored } = v0;
		const v1: Loose = { ...stampFields(v0, uncolored, 200, ACTIVITY_FIELDS), updatedAt: 200 };
		const v2 = { ...stampFields(v1, { ...v1, name: "B" }, 300, ACTIVITY_FIELDS), updatedAt: 300, rev: 3 };

		expect(v2.fieldUpdatedAt).toEqual({ name: 300, color: 200 });
		// Ein Gerät mit altem Stand darf die Farbe nicht zurückbringen.
		expect(mergeFields(v0, v2, ACTIVITY_FIELDS)).not.toHaveProperty("color");
		expect(mergeFields(v2, { ...v0, rev: 4 }, ACTIVITY_FIELDS)).not.toHaveProperty("color");
	});

	it("auch das Zusammenführen behält den Stempel, wenn keine Seite das Feld mehr hat", () => {
		const { color: _, ...uncolored } = v0;
		const gone: Loose = { ...uncolored, updatedAt: 200, fieldUpdatedAt: { name: 10, color: 200 } };

		const merged = mergeFields(gone, { ...gone, rev: 2 }, ACTIVITY_FIELDS);

		expect(merged.fieldUpdatedAt).toEqual({ name: 10, color: 200 });
	});
});

describe("abweichende Uhren", () => {
	it("eine Änderung liegt immer über dem Stempel, den sie ersetzt", () => {
		// Die Uhr des anderen Geräts ging eine Stunde vor; die Änderung hier ist
		// trotzdem die jüngere.
		const T = 1_700_000_000_000;
		const ahead = {
			id: "x",
			name: "N",
			color: "X",
			updatedAt: T + 3_600_000,
			fieldUpdatedAt: { name: 1, color: T + 3_600_000 }
		};

		const here = stampFields(ahead, { ...ahead, color: "Y" }, T + 600_000, ACTIVITY_FIELDS);

		expect(here.fieldUpdatedAt).toEqual({ name: 1, color: T + 3_600_001 });
		expect(mergeFields(ahead, { ...here, updatedAt: T + 600_000 }, ACTIVITY_FIELDS).color).toBe("Y");
		expect(mergeFields({ ...here, updatedAt: T + 600_000 }, ahead, ACTIVITY_FIELDS).color).toBe("Y");
	});
});

describe("Feldstempel, die eine ältere App-Version nicht gepflegt hat", () => {
	// Die ältere Version ändert ein Feld und die Zeit des Datensatzes, lässt die
	// Feldstempel aber stehen: `updatedAt` liegt dann über jedem von ihnen.
	const current: Loose = { id: "x", name: "vonA", updatedAt: 120, deviceId: "a", rev: 2, fieldUpdatedAt: { name: 120 } };
	const outdated: Loose = { id: "x", name: "vonB", updatedAt: 200, deviceId: "b", rev: 3, fieldUpdatedAt: { name: 50 } };

	it("die jüngere Änderung gewinnt und reist mit berichtigtem Stempel weiter", () => {
		for (const merged of [
			mergeFields(current, outdated, ACTIVITY_FIELDS),
			mergeFields(outdated, current, ACTIVITY_FIELDS)
		]) {
			expect(merged.name).toBe("vonB");
			expect(merged.fieldUpdatedAt).toEqual({ name: 200 });
			expect(merged.updatedAt).toBe(200);
		}
	});

	it("Felder mit gleichem Wert behalten ihren Stempel", () => {
		const a = { ...current, color: "#f00", fieldUpdatedAt: { name: 120, color: 30 } };
		const b = { ...outdated, color: "#f00", fieldUpdatedAt: { name: 50, color: 30 } };

		expect(mergeFields(a, b, ACTIVITY_FIELDS).fieldUpdatedAt).toEqual({ name: 200, color: 30 });
	});

	it("ein Feld, das die ältere Version neu gesetzt hat, zählt ebenfalls", () => {
		const a = { ...current, name: "N", color: "#0f0", fieldUpdatedAt: { name: 50, color: 120 } };
		const b = { ...outdated, name: "N", color: "#00f", fieldUpdatedAt: { name: 50 } };

		const merged = mergeFields(a, b, ACTIVITY_FIELDS);

		expect(merged.color).toBe("#00f");
		expect(merged.fieldUpdatedAt).toEqual({ name: 50, color: 200 });
	});

	it("ist der Datensatz als Ganzes älter, bleibt es bei den Feldstempeln", () => {
		// Sonst verdrängte ein nur scheinbar ungepflegter Stand Felder, die das
		// andere Gerät später geändert hat.
		const newer = { ...current, name: "vonA", updatedAt: 300, fieldUpdatedAt: { name: 120, color: 300 } };

		const merged = mergeFields(newer, outdated, ACTIVITY_FIELDS);

		expect(merged.name).toBe("vonA");
		expect(merged.fieldUpdatedAt).toEqual({ name: 120, color: 300 });
	});

	it("ein Feld, das der ungepflegte Stand nie hatte, bleibt dem anderen", () => {
		const a = { ...current, name: "vonB", color: "#0f0", fieldUpdatedAt: { name: 50, color: 120 } };

		expect(mergeFields(a, outdated, ACTIVITY_FIELDS).color).toBe("#0f0");
	});

	it("ein Stand ganz ohne Stempel-Einträge zählt nicht als ungepflegt", () => {
		// Ein nie abgeglichener Bestand trägt eine leere Liste und die Zeit des
		// ersten Hochladens - er darf den Stand des Kontos nicht verdrängen.
		const unsynced = { id: "x", name: "lokal", updatedAt: 500, deviceId: "b", rev: 3, fieldUpdatedAt: {} };

		expect(mergeFields(current, unsynced, ACTIVITY_FIELDS).name).toBe("vonA");
	});

	it("wo Voreinstellungen gelten, bleibt ein Feld ohne Stempel älter als jede Änderung", () => {
		const rules = { defaults: { theme: "system", weekStart: 1 } };
		const account: Loose = { theme: "dark", weekStart: 1, updatedAt: 100, deviceId: "a", fieldUpdatedAt: { theme: 100 } };
		const device: Loose = { theme: "system", weekStart: 0, updatedAt: 300, deviceId: "b", fieldUpdatedAt: { weekStart: 90 } };

		const merged = mergeFields(account, device, rules);

		expect(merged).toMatchObject({ theme: "dark", weekStart: 0 });
		expect(merged.fieldUpdatedAt).toEqual({ theme: 100, weekStart: 90 });
	});
});

describe("lostLocalField", () => {
	it("erkennt die eigene Änderung auch, wenn ihr Stempel über der Zeit des Datensatzes liegt", () => {
		// Nach einer vorgehenden fremden Uhr liegt der Stempel der eigenen Änderung
		// über `updatedAt` - unterliegt sie später doch, ist das trotzdem ein Verlust.
		const local: Loose = { id: "x", note: "hier", updatedAt: 600, deviceId: "b", fieldUpdatedAt: { note: 3601 } };
		const merged: Loose = { ...local, note: "dort", fieldUpdatedAt: { note: 4800 } };

		expect(lostLocalField(local, merged, ACTIVITY_FIELDS)).toBe(true);
	});
});
