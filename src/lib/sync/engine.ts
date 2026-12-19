// Wann abgeglichen wird - und in welcher Reihenfolge.
//
// Der Ablauf ist immer derselbe:
//   1. Hochladen, was offen ist (aus der Outbox)
//   2. Herunterladen, was seit dem letzten Mal dazukam
//   3. Zusammenführen und lokal anwenden
//   4. Bei Konflikten: zurück zu 1, jetzt auf dem neuen Serverstand
//
// Die Herkunftsspuren bleiben aus dem Chiffrat draussen: der Server braucht sie im
// Klartext für die Reihenfolge.
import type { Entry, Activity, Settings, SyncMeta } from "../types";
import type { StoredTimeReport, TeamRecord } from "../store";
import { Api, ApiError, type PushRecord, type ServerRecord } from "./api";
import {
	clearChanges,
	monthOfTimeReportId,
	noteChanges,
	pendingChanges,
	rebaseChanges,
	refreshPending,
	relocateChanges,
	SETTINGS_ID,
	type PendingChange,
	type RecordKind
} from "./outbox";
import { adoptRev, isAutoEnd, mergeRecord, realEndWinner, resolveOpenEntries, type MergeResult } from "./merge";
import { contentOf } from "./stamp";
import { ACTIVITY_FIELDS, ENTRY_FIELDS, sameFields, stampFields } from "./fieldMerge";
import { lostLocalSetting, mergeSettings, type StampedSettings } from "./settingsMerge";
import { bucketFor, openRecord, sealRecord, type VaultKey } from "../crypto/vault";
import { logError, logInfo, logWarn } from "../log";
import { createSerialQueue } from "../utils";
import { monthKey, prevMonthKey, shiftMonthKey, startOfNextDay } from "../time/time";

/** Wie oft nach einem Konflikt neu versucht wird, bevor aufgegeben wird. */
const MAX_ROUNDS = 5;
/** Datensätze je Anfrage - der Server nimmt höchstens 500. */
const BATCH = 200;
/**
 * Seiten Historie je Durchgang, solange der Backfill läuft.
 *
 * Der Deckel ist kein Geiz: ohne ihn hängt eine Zeiterfassung, die während
 * eines minutenlangen Backfills gestartet wird, hinter `#running` fest, weil
 * der nächste Durchgang erst danach pusht.
 */
const BACKLOG_PAGES = 5;

/** Ob der Server den Datensatz als gelöscht führt. */
function isTombstone(r: ServerRecord): boolean {
	return r.deletedAt !== null && r.deletedAt !== undefined;
}

/** Der entschlüsselte Inhalt mit den Stempeln des Servers. */
function fromServer<T extends object>(
	r: ServerRecord,
	content: T
): T & { id: string; updatedAt: number; rev: number; deviceId: string | undefined } {
	return { ...content, id: r.id, updatedAt: r.updatedAt, rev: r.rev, deviceId: r.deviceId ?? undefined };
}

/** Die Löschmarke für `mergeRecord`: ein gelöschter Stand trägt `deletedAt`. */
function withTombstone<T extends object>(r: ServerRecord, value: T): T & { deletedAt?: number } {
	return isTombstone(r) ? { ...value, deletedAt: r.updatedAt } : value;
}

const carriesTombstone = (v: object): boolean =>
	(v as { deletedAt?: number }).deletedAt !== undefined;

/** Die Ablage, wie der Abgleich sie braucht: Schreiben am Haken vorbei (remoteStore). */
export interface LocalStore {
	entriesOfMonth(month: string): Promise<Entry[]>;
	/**
	 * `base`: der gelesene Stand, `closeIfOpen`: nur geschlossen, solange noch
	 * offen - siehe saveEntries/mergeOntoDisk in store.ts.
	 */
	saveEntries(
		month: string,
		entries: Entry[],
		base?: Entry[],
		closeIfOpen?: ReadonlySet<string>
	): Promise<void>;
	activities(): Promise<Activity[]>;
	saveActivities(list: Activity[]): Promise<void>;
	settings(): Promise<Settings>;
	saveSettings(s: Settings): Promise<void>;
	timeReport(month: string): Promise<StoredTimeReport | null>;
	saveTimeReport(report: StoredTimeReport): Promise<void>;
	deleteTimeReport(month: string): Promise<void>;
	team(): Promise<TeamRecord | null>;
	saveTeam(record: TeamRecord): Promise<void>;
	deleteTeam(): Promise<void>;
}

/**
 * Der vorgezogene Teil des Abgleichs.
 *
 * Damit kommen aktueller Monat, Vormonat, Aktivitäten und Einstellungen sofort,
 * statt hinter Jahren alter Einträge zu warten: `seq` läuft aufsteigend, die
 * ältesten Datensätze kämen also zuerst.
 */
export interface SyncPriority {
	/** Gemeinsamer Stand über die vorgezogene Menge. */
	seq: number;
	/** Welche Monate vorgezogen werden. */
	months: string[];
	/**
	 * Die Historie liegt hier bereits auf der Platte - der Nachlauf holt sie nur
	 * noch einmal. Dann fehlt lokal nichts, und die Sicherung darf laufen.
	 */
	historyLocal?: boolean;
}

export interface SyncState {
	/** Bis zu welchem Serverstand dieses Gerät alles kennt. */
	seq: number;
	/** Nur vorhanden, solange die Historie noch fehlt. */
	priority?: SyncPriority;
}

/**
 * Ein Fall, in dem eine Mitternachts-Teilung durch ein echtes Ende von
 * anderswo ueberholt wurde: `endedEntry` traegt schon die echte, kuerzere
 * Endzeit, `continuationEntry` ist die unangetastet gebliebene Fortsetzung
 * ab der Teilung - siehe #applyEntries.
 */
export interface StaleTimerSplitInfo {
	endedEntry: Entry;
	continuationEntry: Entry;
}

export interface SyncOutcome {
	pushed: number;
	pulled: number;
	/** Wie oft eine eigene, noch nicht hochgeladene Änderung unterlegen ist. */
	lostEdits: number;
	/** Siehe StaleTimerSplitInfo. */
	staleTimerSplits: StaleTimerSplitInfo[];
	seq: number;
	/** Ob noch ältere Monate fehlen. */
	backfilling: boolean;
}

export interface SyncProgress {
	phase: "idle" | "pulling" | "pushing";
	pulled: number;
	pushed: number;
	/**
	 * Läuft im Hintergrund: die Historie, während die vorgezogenen Monate schon
	 * dastehen. Dafür gibt es das Hinweisband - kein Modal, das die App zusperrt.
	 */
	background?: boolean;
}

export class SyncEngine {
	#api: Api;
	#key: VaultKey;
	#store: LocalStore;
	#deviceId: string;
	#state: SyncState;
	#saveState: (s: SyncState) => Promise<void>;
	#onProgress?: (p: SyncProgress) => void;
	/** Läuft gerade ein Durchgang? Zwei gleichzeitig würden sich ins Gehege kommen. */
	#running = false;
	/** Kam während eines Durchgangs eine Anforderung? Dann gleich noch einmal. */
	#again = false;
	/** Abgemeldet: nichts mehr einspielen, nichts mehr anfangen. Siehe `stop`. */
	#stopped = false;
	/** Datensätze, die der Server nachweislich nicht kennt. */
	#unknownToServer = new Set<string>();

	constructor(opts: {
		api: Api;
		key: VaultKey;
		store: LocalStore;
		deviceId: string;
		state: SyncState;
		saveState: (s: SyncState) => Promise<void>;
		onProgress?: (p: SyncProgress) => void;
	}) {
		this.#api = opts.api;
		this.#key = opts.key;
		this.#store = opts.store;
		this.#deviceId = opts.deviceId;
		this.#state = opts.state;
		this.#saveState = opts.saveState;
		this.#onProgress = opts.onProgress;
	}

	get seq(): number {
		return this.#state.seq;
	}

	/** Ob noch ältere Monate nachkommen. */
	get backfilling(): boolean {
		return this.#state.priority !== undefined;
	}

	/**
	 * Ob lokal wirklich Monate FEHLEN.
	 *
	 * Nicht dasselbe wie `backfilling`: ein Gerät, das nach einem Nachlauf alles
	 * noch einmal holt, hat den Bestand längst - eine Sicherung wäre da
	 * vollständig.
	 */
	get historyIncomplete(): boolean {
		const priority = this.#state.priority;
		return priority !== undefined && priority.historyLocal !== true;
	}

	/**
	 * Abrufe laufen nacheinander in den Bestand.
	 *
	 * Die Anfragen selbst dürfen sich überholen - ein vorgezogener Monat soll
	 * nicht hinter dem Backfill warten. Das Einspielen nicht: zwei Seiten, die
	 * dieselbe Monatsdatei lesen, ändern und zurückschreiben, verlören sonst
	 * die Änderung der jeweils anderen.
	 */
	#serial = createSerialQueue();

	/** Der gerade laufende Durchgang, damit ein zweiter Aufruf mitwarten kann. */
	#current: Promise<SyncOutcome> | null = null;

	/**
	 * Einen Durchgang anstossen.
	 *
	 * Läuft schon einer, hängt sich der Aufruf an ihn an statt ins Leere zu
	 * greifen: `#again` sorgt dafür, dass danach noch eine Runde kommt, und wer
	 * `sync()` abwartet, will wissen, dass wirklich abgeglichen wurde.
	 */
	sync(): Promise<SyncOutcome | null> {
		if (this.#stopped) return Promise.resolve(null);
		if (this.#running) {
			this.#again = true;
			return this.#current ?? Promise.resolve(null);
		}
		this.#running = true;
		this.#current = this.#rounds();
		return this.#current;
	}

	/**
	 * Endgültig anhalten - beim Abmelden.
	 *
	 * Einen laufenden Durchgang holt das nicht zurück: seine Anfragen sind
	 * unterwegs. Was danach ankommt, gehört einem Konto, das dieses Gerät nicht
	 * mehr hat, und der lokale Bestand ist inzwischen gelöscht. Ohne stop()
	 * schreibt die Runde ihn Datensatz für Datensatz wieder hin.
	 */
	stop(): void {
		this.#stopped = true;
	}

	async #rounds(): Promise<SyncOutcome> {
		try {
			let outcome = await this.#round();
			while (this.#again) {
				this.#again = false;
				const more = await this.#round();
				outcome = {
					pushed: outcome.pushed + more.pushed,
					pulled: outcome.pulled + more.pulled,
					lostEdits: outcome.lostEdits + more.lostEdits,
					staleTimerSplits: [...outcome.staleTimerSplits, ...more.staleTimerSplits],
					seq: more.seq,
					backfilling: more.backfilling
				};
			}
			return outcome;
		} finally {
			this.#running = false;
			this.#again = false;
			this.#current = null;
			this.#onProgress?.({ phase: "idle", pulled: 0, pushed: 0 });
		}
	}

	async #round(): Promise<SyncOutcome> {
		// Die Monatsliste gilt je Durchgang - siehe #knownMonths.
		this.#months = null;
		this.#allMonthsIndexed = false;
		const up = await this.#pushAll();
		const down = this.#state.priority
			? await this.#pullStaged(up.pushed)
			: await this.#pullBacklog(up.pushed, Infinity);
		return {
			pushed: up.pushed,
			pulled: up.pulled + down.pulled,
			lostEdits: up.lostEdits + down.lostEdits,
			staleTimerSplits: [...up.staleTimerSplits, ...down.staleTimerSplits],
			seq: this.#state.seq,
			backfilling: this.backfilling
		};
	}

	/**
	 * Erst das Vorgezogene, dann ein Stück Historie.
	 *
	 * Solange der Backfill läuft, geht jede Runde zuerst über die vorgezogenen
	 * Monate: neue Zeiten von anderen Geräten sollen ankommen, auch wenn die
	 * alten Jahre noch tagelang tropfen.
	 */
	async #pullStaged(
		pushed: number
	): Promise<{ pulled: number; lostEdits: number; staleTimerSplits: StaleTimerSplitInfo[] }> {
		await this.#followCalendar();
		const first = await this.#pullPriority(pushed);
		// Was jemand gleich sehen will, schlägt Historie: läuft gerade ein Monat
		// auf Zuruf, setzt die Historie diese Runde aus. Nur aussetzen, nicht
		// warten - warten hiesse, dass sich beide gegenseitig aufhalten.
		const budget = this.#monthFetches.size > 0 ? 0 : BACKLOG_PAGES;
		const rest = await this.#pullBacklog(pushed + first.pulled, budget, true);
		// Die Historie ist durch: ab jetzt reicht der eine Stand wieder für alles.
		if (rest.done && this.#state.priority) {
			this.#state = { seq: this.#state.seq };
			await this.#saveState(this.#state);
			logInfo("Ältere Monate vollständig geladen");
		}
		return {
			pulled: first.pulled + rest.pulled,
			lostEdits: first.lostEdits + rest.lostEdits,
			staleTimerSplits: [...first.staleTimerSplits, ...rest.staleTimerSplits]
		};
	}

	// ---------- Hochladen ----------

	async #pushAll(): Promise<{
		pushed: number;
		pulled: number;
		lostEdits: number;
		staleTimerSplits: StaleTimerSplitInfo[];
	}> {
		let total = 0;
		let pulled = 0;
		let lostEdits = 0;
		let staleTimerSplits: StaleTimerSplitInfo[] = [];
		// Auch das Tray-Fenster merkt in outbox.json vor.
		await refreshPending();
		this.#missingEntries.clear();
		for (let round = 0; round < MAX_ROUNDS; round++) {
			const open = pendingChanges();
			if (open.length === 0) break;

			const batch = open.slice(0, BATCH);
			const records = await this.#toOutgoing(batch);
			if (records.length === 0) {
				// Nichts Verwertbares dabei - etwa lauter Änderungen an Datensätzen,
				// die es lokal nicht mehr gibt. Abhaken, sonst dreht sich die Schleife
				// bis MAX_ROUNDS um nichts.
				await clearChanges(batch);
				continue;
			}

			this.#onProgress?.({ phase: "pushing", pulled, pushed: total });
			const answer = await this.#api.push(records);
			total += answer.accepted.length;
			this.#onProgress?.({ phase: "pushing", pulled, pushed: total });

			// Nur das Angenommene abhaken. Was im Konflikt steckt, bleibt offen und
			// geht in die nächste Runde - dann auf dem inzwischen bekannten Stand.
			const acked = new Set(answer.accepted.map((a) => a.id));
			await clearChanges(batch.filter((c) => acked.has(c.id)));
			// Angekommen heisst: die Fassung stimmt wieder. Bliebe die Merkliste
			// stehen, würde später fälschlich mit 0 geschrieben und ein echter
			// Konflikt ginge dabei unbemerkt verloren.
			for (const id of acked) this.#unknownToServer.delete(id);

			if (answer.conflicts.length > 0) {
				const byId = new Map(batch.map((c) => [c.id, c]));
				const obsolete: PendingChange[] = [];
				const rebased: (Pick<PendingChange, "kind" | "id"> & { rev: number })[] = [];
				for (const k of answer.conflicts) {
					// Fassung 0 heisst: der Server hat diesen Datensatz gar nicht. Dann
					// hilft kein Zusammenführen - es gibt nichts, womit. Die nächste
					// Runde schreibt ihn als neu an.
					if (k.current.rev === 0) {
						this.#unknownToServer.add(k.id);
						continue;
					}
					this.#unknownToServer.delete(k.id);
					// Ein Datensatz, der lokal noch liegt, nimmt die Fassung des Servers
					// beim Zusammenführen mit und kommt damit in der nächsten Runde
					// durch. Eine Löschung hat dafür nichts mehr: ohne die beiden Zweige
					// hier schickt dieses Gerät dieselbe abgelehnte Löschung endlos
					// weiter, Runde für Runde.
					const change = byId.get(k.id);
					if (!change?.deleted) continue;
					// Weg ist weg: hat der Server selbst einen Löschmarker, ist die
					// Löschung von hier erledigt. Und wurde dort nach ihr noch etwas
					// geändert, gilt dieser jüngere Stand.
					//
					// Eine Mitgliedschaft wird gar nicht über einen neueren Stand hinweg
					// gelöscht: die Löschung galt dem Token, den dieses Gerät kannte -
					// nicht dem Beitritt, den ein anderes Gerät inzwischen geschrieben hat.
					if (isTombstone(k.current) || k.current.updatedAt > change.at || change.kind === "team") {
						obsolete.push(change);
					} else {
						rebased.push({ kind: change.kind, id: change.id, rev: k.current.rev });
					}
				}
				if (obsolete.length > 0) await clearChanges(obsolete);
				await rebaseChanges(rebased);
				// Nur die Datensätze aus der Konfliktantwort anwenden, KEIN
				// Backlog-Abruf: der holte auf einem Konto mit Jahren an Daten die
				// ganze Historie in einem Zug und riss das Budget von #pullStaged ein.
				//
				// Der Cursor bleibt dabei stehen. Nach der Invariante ist ein zu alter
				// Cursor nur redundant, nie lückenhaft, und mergeRecord ist idempotent.
				const current = answer.conflicts.map((k) => k.current);
				pulled += current.length;
				const applied = await this.#apply(current);
				lostEdits += applied.lostEdits;
				staleTimerSplits = [...staleTimerSplits, ...applied.staleTimerSplits];
				continue;
			}
			if (batch.length === open.length) break;
		}
		return { pushed: total, pulled, lostEdits, staleTimerSplits };
	}

	async #toOutgoing(changes: PendingChange[]): Promise<PushRecord[]> {
		const out: PushRecord[] = [];
		// Die Monatsdateien einmal lesen statt je Änderung: ein Tag mit zwanzig
		// Einträgen läge sonst zwanzigmal auf dem Tisch.
		const months = new Map<string, Entry[]>();
		const monthOf = async (m: string) => {
			if (!months.has(m)) months.set(m, await this.#store.entriesOfMonth(m));
			return months.get(m)!;
		};
		let activities: Activity[] | null = null;

		for (const c of changes) {
			try {
				if (c.kind === "entry") {
					const entry = await this.#pendingEntry(c, monthOf);
					out.push(await this.#record(c, entry, entry ? monthKey(entry.startTs) : c.month));
				} else if (c.kind === "activity") {
					activities ??= await this.#store.activities();
					out.push(await this.#record(c, activities.find((a) => a.id === c.id)));
				} else if (c.kind === "timereport") {
					const month = monthOfTimeReportId(c.id);
					const report = month ? await this.#store.timeReport(month) : null;
					out.push(await this.#record(c, report ? { ...report, id: c.id } : undefined));
				} else if (c.kind === "team") {
					const team = await this.#store.team();
					// Fehlt sie ohne vorgemerkte Löschung, ist die Datei nur nicht lesbar -
					// als Löschung hochgeladen nähme das allen Geräten die Mitgliedschaft.
					if (!team && !c.deleted) continue;
					out.push(await this.#record(c, team ? { ...team, id: c.id } : undefined));
				} else {
					out.push(await this.#record(c, { ...(await this.#store.settings()), id: SETTINGS_ID }));
				}
			} catch (e) {
				// Ein einzelner Datensatz, der sich nicht verpacken lässt, darf den
				// ganzen Abgleich nicht anhalten.
				logWarn(`Datensatz ${c.kind}/${c.id} konnte nicht vorbereitet werden`, e);
			}
		}
		return out;
	}

	/**
	 * Der Eintrag zu einer vorgemerkten Änderung. Nach einem Zonenwechsel kann er
	 * einen Monat daneben liegen; ohne diese Suche ginge er als Löschung hoch.
	 * Liegt er auch dort nicht, wird der ganze Bestand durchgesehen: der vermerkte
	 * Monat kann veraltet sein, und die Änderung bliebe sonst für immer offen.
	 */
	/** Je Hochladen nur einmal den ganzen Bestand nach demselben Eintrag durchsehen. */
	#missingEntries = new Set<string>();

	async #pendingEntry(
		change: PendingChange,
		monthOf: (m: string) => Promise<Entry[]>
	): Promise<Entry | undefined> {
		const month = change.month ?? "";
		const months =
			change.deleted || !month
				? [month]
				: [month, shiftMonthKey(month, -1), shiftMonthKey(month, 1)];
		for (const m of months) {
			const hit = (await monthOf(m)).find((e) => e.id === change.id);
			if (hit) return hit;
		}
		if (change.deleted || this.#missingEntries.has(change.id)) return undefined;
		for (const m of await this.#knownMonths()) {
			if (months.includes(m)) continue;
			const hit = (await monthOf(m)).find((e) => e.id === change.id);
			if (hit) return hit;
		}
		this.#missingEntries.add(change.id);
		return undefined;
	}

	async #record(
		change: PendingChange,
		item: ({ id: string } & { updatedAt?: number; rev?: number; deviceId?: string }) | undefined,
		month?: string
	): Promise<PushRecord> {
		const bucket = month ? await bucketFor(this.#key, month) : null;
		// Ob gelöscht wurde, sagt die Outbox - nicht das Fehlen des Datensatzes.
		if (change.deleted || !item) {
			return {
				id: change.id,
				kind: change.kind,
				bucket,
				// Die Fassung aus der Outbox; nur wenn auch die fehlt, fällt es auf
				// "gab es beim Server noch nie" zurück.
				baseRev: this.#unknownToServer.has(change.id) ? 0 : (change.rev ?? item?.rev ?? 0),
				updatedAt: change.at,
				deletedAt: change.at
			};
		}
		// Kennt der Server den Datensatz nicht, wird er als neu geschrieben - und
		// zwar HIER, vor dem Versiegeln. Die Bindung des Chiffrats zeigt auf die
		// Fassung, die daraus wird; nachträglich am fertigen Datensatz zu drehen
		// würde sie falsch machen und das Öffnen scheitern lassen.
		const rev = this.#unknownToServer.has(item.id) ? 0 : (item.rev ?? 0);
		const payload = await sealRecord(this.#key, contentOf(item), {
			id: item.id,
			kind: change.kind,
			// Gebunden wird an die Fassung, die daraus WIRD - der Server zählt beim
			// Annehmen hoch. Andernfalls passte die Bindung nach dem Ablegen nicht mehr.
			rev: rev + 1
		});
		return {
			id: item.id,
			kind: change.kind,
			bucket,
			baseRev: rev,
			updatedAt: item.updatedAt ?? Date.now(),
			payload
		};
	}

	// ---------- Herunterladen ----------

	/**
	 * Die Historie, seitenweise ab dem allgemeinen Stand.
	 *
	 * `maxPages` deckelt, wie viel davon in einem Durchgang kommt. `done` heisst:
	 * der Server hat nichts mehr, dieses Gerät kennt alles.
	 */
	async #pullBacklog(
		pushed: number,
		maxPages: number,
		background = false
	): Promise<{
		pulled: number;
		lostEdits: number;
		staleTimerSplits: StaleTimerSplitInfo[];
		done: boolean;
	}> {
		let pulled = 0;
		let lostEdits = 0;
		let staleTimerSplits: StaleTimerSplitInfo[] = [];
		let done = false;
		this.#onProgress?.({ phase: "pulling", pulled, pushed, background });
		for (let i = 0; i < maxPages; i++) {
			const page = await this.#api.pull(this.#state.seq, { limit: BATCH });
			if (page.records.length > 0) {
				pulled += page.records.length;
				this.#onProgress?.({ phase: "pulling", pulled, pushed, background });
				const r = await this.#apply(page.records);
				lostEdits += r.lostEdits;
				staleTimerSplits = [...staleTimerSplits, ...r.staleTimerSplits];
			}
			this.#state = { ...this.#state, seq: page.nextSeq };
			await this.#saveState(this.#state);
			if (!page.hasMore) {
				done = true;
				break;
			}
		}
		return { pulled, lostEdits, staleTimerSplits, done };
	}

	/** Die vorgezogene Menge: die genannten Monate plus Aktivitäten und Einstellungen. */
	async #pullPriority(
		pushed: number
	): Promise<{ pulled: number; lostEdits: number; staleTimerSplits: StaleTimerSplitInfo[] }> {
		let pulled = 0;
		let lostEdits = 0;
		let staleTimerSplits: StaleTimerSplitInfo[] = [];
		if (!this.#state.priority) return { pulled, lostEdits, staleTimerSplits };
		// Einmal rechnen, nicht je Seite: kommt währenddessen ein Monat dazu, holt
		// ihn die nächste Runde. Ein zu alter Stand liefert doppelt, nie zu wenig.
		const buckets = await Promise.all(
			this.#state.priority.months.map((m) => bucketFor(this.#key, m))
		);
		this.#onProgress?.({ phase: "pulling", pulled, pushed });
		for (;;) {
			const before = this.#state.priority;
			if (!before) break;
			const page = await this.#api.pull(before.seq, {
				limit: BATCH,
				buckets,
				// Ohne die hätte die Oberfläche weder Namen noch Rundung noch
				// Sollstunden - die hängen an Datensätzen ohne Zeitraum.
				unbucketed: true
			});
			if (page.records.length > 0) {
				pulled += page.records.length;
				this.#onProgress?.({ phase: "pulling", pulled, pushed });
				const r = await this.#apply(page.records);
				lostEdits += r.lostEdits;
				staleTimerSplits = [...staleTimerSplits, ...r.staleTimerSplits];
			}
			// Frisch aus dem Zustand: während des Abrufs kann ein Monat dazugekommen sein.
			const current = this.#state.priority;
			if (!current) break;
			this.#state = { ...this.#state, priority: { ...current, seq: page.nextSeq } };
			await this.#saveState(this.#state);
			if (!page.hasMore) break;
		}
		return { pulled, lostEdits, staleTimerSplits };
	}

	/** Über Mitternacht hinweg: nach einem Monatswechsel gehört der neue mit vorn hin. */
	async #followCalendar(): Promise<void> {
		const now = Date.now();
		await this.ensureMonthSynced(monthKey(now));
		await this.ensureMonthSynced(prevMonthKey(now));
	}

	/** Laufende Nachladungen, damit zweimal Hovern nicht zweimal lädt. */
	#monthFetches = new Map<string, Promise<void>>();

	/** Läuft für diesen Monat gerade ein Abruf? Die Auswahl zeigt dazu einen Spinner. */
	isFetchingMonth(month: string): boolean {
		return this.#monthFetches.has(month);
	}

	/**
	 * Einen Monat holen, den der Backfill noch nicht erreicht hat.
	 *
	 * Ist die Historie durch, liegt ohnehin alles vor und der Aufruf kostet nichts.
	 */
	ensureMonthSynced(month: string): Promise<void> {
		const priority = this.#state.priority;
		if (!priority || priority.months.includes(month)) return Promise.resolve();
		let running = this.#monthFetches.get(month);
		if (!running) {
			running = this.#fetchMonth(month).finally(() => this.#monthFetches.delete(month));
			this.#monthFetches.set(month, running);
		}
		return running;
	}

	async #fetchMonth(month: string): Promise<void> {
		const bucket = await bucketFor(this.#key, month);
		let since = 0;
		for (;;) {
			const page = await this.#api.pull(since, { limit: BATCH, buckets: [bucket] });
			if (page.records.length > 0) await this.#apply(page.records);
			since = page.nextSeq;
			if (!page.hasMore) break;
		}

		// Aufnehmen, aber den gemeinsamen Stand NICHT nachziehen: er darf hinterher
		// sein - dann kommt dieser Monat später noch einmal, was nichts kostet.
		// Vorziehen würde überspringen, was die anderen Monate noch nicht kennen.
		const current = this.#state.priority;
		if (!current || current.months.includes(month)) return;
		this.#state = { ...this.#state, priority: { ...current, months: [...current.months, month] } };
		await this.#saveState(this.#state);
		logInfo(`Monat ${month} nachgeladen`);
	}

	/**
	 * Serverdaten einspielen. Am Haken vorbei schreibt `LocalStore` (remoteStore):
	 * sonst nähme er sie als eigene Änderung.
	 */
	async #apply(
		records: ServerRecord[]
	): Promise<{ lostEdits: number; staleTimerSplits: StaleTimerSplitInfo[] }> {
		if (this.#stopped) return { lostEdits: 0, staleTimerSplits: [] };
		return this.#serial(() => this.#applyInner(records));
	}

	async #applyInner(
		records: ServerRecord[]
	): Promise<{ lostEdits: number; staleTimerSplits: StaleTimerSplitInfo[] }> {
		// Frisch: auch das Tray merkt vor, und was offen ist, entscheidet unten,
		// ob der Server gewinnt.
		await refreshPending();
		const open = new Set(pendingChanges().map((c) => `${c.kind}:${c.id}`));
		let lostEdits = 0;

		// Nach Art trennen: Einträge gehen monatsweise, alles andere in einem Zug.
		const entries = records.filter((r) => r.kind === "entry");
		const activities = records.filter((r) => r.kind === "activity");
		const settings = records.filter((r) => r.kind === "settings");
		const reports = records.filter((r) => r.kind === "timereport");
		const teams = records.filter((r) => r.kind === "team");

		const entryResult = await this.#applyEntries(entries, open);
		lostEdits += entryResult.lost;
		if (activities.length > 0) lostEdits += await this.#applyActivities(activities, open);
		if (settings.length > 0) lostEdits += await this.#applySettings(settings[settings.length - 1], open);
		for (const r of reports) lostEdits += await this.#applyTimeReport(r, open);
		if (teams.length > 0) lostEdits += await this.#applyTeam(teams[teams.length - 1], open);
		return { lostEdits, staleTimerSplits: entryResult.staleTimerSplits };
	}

	async #applyEntries(
		records: ServerRecord[],
		open: Set<string>
	): Promise<{ lost: number; staleTimerSplits: StaleTimerSplitInfo[] }> {
		if (records.length === 0) return { lost: 0, staleTimerSplits: [] };
		let lost = 0;
		const staleTimerSplits: StaleTimerSplitInfo[] = [];

		// Die angefassten Monate, je Monat eine Karte nach Id. Einmal von der Platte,
		// danach nur noch im Speicher - denn ein Eintrag kann beim Zusammenführen
		// den Monat WECHSELN, und dann sind zwei Monatsdateien gleichzeitig in Arbeit.
		const loaded = new Map<string, Map<string, Entry>>();
		// Wie gelesen: zwischen Lesen und Schreiben kann die Oberfläche denselben
		// Monat speichern (Timer-Stopp), und das darf das Schreiben nicht überrollen.
		const asRead = new Map<string, Entry[]>();
		const touched = new Set<string>();
		const monthOf = async (m: string) => {
			let monthMap = loaded.get(m);
			if (!monthMap) {
				const list = await this.#store.entriesOfMonth(m);
				asRead.set(m, list);
				monthMap = new Map(list.map((e) => [e.id, e]));
				loaded.set(m, monthMap);
			}
			return monthMap;
		};

		const decrypted = await Promise.all(
			records.map(async (r) => {
				const content = await this.#open<Entry>(r);
				return { r, content };
			})
		);

		const now = Date.now();
		// Entscheidungen dieses Stapels, die der Server erfahren muss - geschrieben
		// wird am Schreib-Haken vorbei.
		const noted: PendingChange[] = [];
		// Umgehängte Einträge mit offener Änderung: die Outbox sucht sie sonst
		// weiter im alten Monat.
		const moved = new Map<string, string>();
		// Offene Änderungen, die sich durch das Einspielen erledigt haben.
		const settled: Pick<PendingChange, "kind" | "id">[] = [];
		// Hier verworfene Fortsetzungen: kommt ihr Datensatz im selben Stapel noch
		// einmal, bleibt er draussen.
		const dropped = new Set<string>();
		const drop = async (id: string, month: string, rev: number | undefined) => {
			(await monthOf(month)).delete(id);
			touched.add(month);
			dropped.add(id);
			noted.push({ kind: "entry", id, month, deleted: true, rev, at: now });
		};

		for (const { r, content } of decrypted) {
			if (content === undefined || dropped.has(r.id)) continue;
			const entry: Entry = fromServer(r, content);
			const deleted = isTombstone(r);

			// Zwei verschiedene Monate, und sie auseinanderzuhalten ist der Punkt:
			// `oldMonth` ist, wo der Eintrag HEUTE lokal liegt, `targetMonth`, wo er nach
			// dieser Änderung hingehört. Wer einen Eintrag über eine Monatsgrenze
			// schiebt, hatte ihn sonst auf dem anderen Gerät zweimal - neu im Zielmonat,
			// alt im Ausgangsmonat, und dort räumte ihn nie jemand weg.
			const targetMonth = deleted ? null : monthKey(entry.startTs);
			// Der Normalfall ist "liegt schon dort, wo er hingehört" - dann kostet die
			// Frage nichts. Erst wenn er da nicht steht, wird der Bestand durchgesehen.
			const oldMonth =
				targetMonth && (await monthOf(targetMonth)).has(r.id)
					? targetMonth
					: await this.#findMonth(r.id, loaded, monthOf);

			// Kennen wir den Eintrag gar nicht, ist eine Löschung gegenstandslos.
			const writeMonth = targetMonth ?? oldMonth;
			if (!writeMonth) continue;

			// Verglichen wird mit dem lokalen Stand, wo immer er liegt. Gegen den
			// leeren Zielmonat zu vergleichen hiesse: "kennen wir nicht, nimm den
			// Serverstand" - und eine eigene, jüngere Änderung fiele lautlos weg.
			const localEntry = oldMonth ? (await monthOf(oldMonth)).get(r.id) : undefined;
			let localPending = open.has(`entry:${r.id}`);
			// Lokal weg, aber vorgemerkt: eine Löschung, die noch hoch muss. Der
			// Serverstand aus einem Konflikt legte den Eintrag sonst wieder an, und
			// nach dem Hochladen der Löschung käme das eigene Echo nie zurück.
			if (!localEntry && localPending) continue;

			// Eine Fortsetzung, deren Lauf hier schon vor Mitternacht beendet ist:
			// geraten, auf einem Gerät mit altem Stand. Offen wird sie verworfen,
			// bewusst beendet ist sie eine zweite Aussage - dann fragt der Dialog.
			let endedHere: Entry | undefined;
			if (!deleted && entry.autoContinued === true && (localEntry?.endTs ?? null) === null) {
				endedHere = await this.#runEndedBefore(entry, monthOf);
				if (endedHere && entry.endTs === null) {
					await drop(r.id, oldMonth ?? writeMonth, r.rev);
					continue;
				}
			}

			const realEnd = localEntry ? realEndWinner(localEntry, deleted ? null : entry) : null;
			let result: MergeResult<Entry>;
			// Hängt am lokalen Ende eine Fortsetzung, die mit dem Lauf fällt?
			let continuation: Entry[] = [];
			let legacyContinuation: Entry | undefined;
			if (realEnd === "remote") {
				// Das automatische Ende war keine Handlung des Menschen: kein Verlust.
				result = { value: deleted ? null : entry, changed: true, lostLocalEdit: false };
				continuation = await this.#continuationOf(localEntry!, monthOf);
			} else if (realEnd === "local") {
				result = adoptRev(localEntry!, entry);
				// Der Server hält das automatische Ende - er muss das echte zurückbekommen.
				if (!localPending) noted.push({ kind: "entry", id: r.id, month: oldMonth!, deleted: false, at: now });
			} else {
				// Teilungen aus Fassungen ohne `autoEnded`: dort verrät nur eine
				// unversendete, noch offene Fortsetzung, dass das Ende an Mitternacht
				// keine eigene Entscheidung war. Ein über Mitternacht bearbeiteter
				// Eintrag hat eine geschlossene Fortsetzung und behält seinen Stempel.
				if (
					localEntry &&
					localEntry.autoEnded !== true &&
					localEntry.endTs !== null &&
					localEntry.endTs === startOfNextDay(localEntry.startTs)
				) {
					const contMonth = await monthOf(monthKey(localEntry.endTs));
					legacyContinuation = [...contMonth.values()].find(
						(e) =>
							e.activityId === localEntry.activityId &&
							e.startTs === localEntry.endTs &&
							e.endTs === null &&
							e.autoContinued !== true &&
							e.rev === undefined
					);
				}
				// Nur wenn der Lauf dort wirklich beendet (oder gelöscht) wurde. Ist er
				// noch offen (z.B. nur die Notiz geändert), wusste das andere Gerät nichts
				// von Mitternacht - dann bleibt es beim normalen Stempelvergleich.
				const remoteClosed = deleted || entry.endTs !== null;
				if (!remoteClosed) legacyContinuation = undefined;
				if (localPending && legacyContinuation) localPending = false;
				// Eine alte Teilung an Mitternacht verliert gegen das echte Ende,
				// gleich wie jung ihr Stempel ist - dort bleibt es beim Datensatz als Ganzes.
				result = mergeRecord(
					{
						local: localEntry,
						remote: withTombstone(r, entry),
						localPending
					},
					carriesTombstone,
					legacyContinuation ? undefined : ENTRY_FIELDS
				);
			}
			if (result.lostLocalEdit) lost++;
			// Gegen eine Löschung unterlegen: es gibt nichts mehr hochzuladen, und
			// offen gelassen ginge die Änderung bei jedem Abgleich erneut in den Konflikt.
			if (result.lostLocalEdit && result.value === null) settled.push({ kind: "entry", id: r.id });

			if (continuation.length > 0) {
				const last = continuation[continuation.length - 1];
				const untouched = continuation.every((c) => c.note === localEntry!.note);
				if (last.endTs === null && untouched) {
					for (const c of continuation) await drop(c.id, monthKey(c.startTs), c.rev);
				} else if (result.value) {
					staleTimerSplits.push({ endedEntry: result.value, continuationEntry: continuation[0] });
				}
			}
			if (endedHere && result.changed && result.value && result.value.endTs !== null) {
				staleTimerSplits.push({ endedEntry: endedHere, continuationEntry: result.value });
			}
			// Ohne Marke ist nicht zu erkennen, ob die Fortsetzung geraten war: sie
			// bleibt stehen, und ein Mensch prüft den Tag. Nur wenn sich die Endzeit
			// tatsächlich geändert hat - ein Echo gibt ihm nichts zu prüfen.
			if (
				legacyContinuation &&
				result.changed &&
				result.value &&
				result.value.endTs !== localEntry?.endTs
			) {
				staleTimerSplits.push({ endedEntry: result.value, continuationEntry: legacyContinuation });
			}
			// Feldweise kann der eigene Beginn gewonnen haben - dann gehört der
			// Eintrag in dessen Monat, nicht in den des Serverstands.
			const finalMonth = result.value ? monthKey(result.value.startTs) : writeMonth;
			if (result.needsPush && !localPending) {
				noted.push({ kind: "entry", id: r.id, month: finalMonth, deleted: false, at: now });
			}
			if (!result.changed) continue;

			if (oldMonth && oldMonth !== finalMonth) {
				(await monthOf(oldMonth)).delete(r.id);
				touched.add(oldMonth);
				if (result.value && open.has(`entry:${r.id}`)) moved.set(r.id, finalMonth);
			}
			const monthMap = await monthOf(finalMonth);
			if (result.value === null) monthMap.delete(r.id);
			else monthMap.set(r.id, result.value);
			touched.add(finalMonth);
		}

		if (touched.size === 0) {
			await noteChanges(noted);
			return { lost, staleTimerSplits };
		}
		const closedHere = await this.#closeSurplusOpen(loaded, touched, monthOf);

		for (const month of touched) {
			const list = [...loaded.get(month)!.values()].sort((a, b) => a.startTs - b.startTs);
			await this.#store.saveEntries(month, list, asRead.get(month), closedHere);
			// Ein Monat, den wir gerade selbst angelegt haben, steht in keiner
			// Verzeichnisliste, die vor diesem Durchgang gezogen wurde.
			this.#rememberMonth(month);
		}
		await relocateChanges(moved);
		if (settled.length > 0) await clearChanges(settled);
		await noteChanges(noted);
		return { lost, staleTimerSplits };
	}

	/**
	 * Die Stücke, die die Mitternachts-Teilung an `ended` angehängt hat: erst
	 * ganze Zwischentage, zuletzt das Stück, das weiterlief.
	 */
	async #continuationOf(
		ended: Entry,
		monthOf: (m: string) => Promise<Map<string, Entry>>
	): Promise<Entry[]> {
		const pieces: Entry[] = [];
		let cur = ended;
		while (cur.endTs !== null && pieces.length < 366) {
			const end = cur.endTs;
			const next = [...(await monthOf(monthKey(end))).values()].find(
				(e) =>
					e.id !== cur.id &&
					e.activityId === ended.activityId &&
					e.startTs === end &&
					e.autoContinued === true
			);
			if (!next) break;
			pieces.push(next);
			if (!isAutoEnd(next)) break;
			cur = next;
		}
		return pieces;
	}

	/**
	 * Der Lauf, den `continuation` fortsetzt - sofern er hier schon vor
	 * Mitternacht endet. Das ist das jüngste Stück derselben Aktivität am Vortag;
	 * ein früheres, längst beendetes Stück sagt über den Lauf nichts.
	 */
	async #runEndedBefore(
		continuation: Entry,
		monthOf: (m: string) => Promise<Map<string, Entry>>
	): Promise<Entry | undefined> {
		const dayBefore = [...(await monthOf(monthKey(continuation.startTs - 1))).values()].filter(
			(e) =>
				e.id !== continuation.id &&
				e.activityId === continuation.activityId &&
				startOfNextDay(e.startTs) === continuation.startTs
		);
		if (dayBefore.length === 0) return undefined;
		const run = dayBefore.reduce((a, b) => (b.startTs > a.startTs ? b : a));
		return run.endTs !== null && run.endTs < continuation.startTs ? run : undefined;
	}

	/**
	 * Die eine Regel, die der Abgleich neu einführt: höchstens EIN offener
	 * Eintrag - und zwar über alle Monate hinweg.
	 *
	 * Liefert die geschlossenen Ids: gemessen wurde am Stand vor dem Schreiben,
	 * und hat der Mensch den Timer inzwischen selbst gestoppt, gilt sein Ende.
	 */
	async #closeSurplusOpen(
		loaded: Map<string, Map<string, Entry>>,
		touched: Set<string>,
		monthOf: (m: string) => Promise<Map<string, Entry>>
	): Promise<Set<string>> {
		const closedHere = new Set<string>();
		const openAmong = [...touched].some((m) =>
			[...loaded.get(m)!.values()].some((e) => e.endTs === null)
		);
		if (!openAmong) return closedHere;

		for (const month of await this.#knownMonths()) await monthOf(month);

		const all: Entry[] = [];
		for (const monthMap of loaded.values()) all.push(...monthMap.values());
		const toClose = resolveOpenEntries(all);
		if (toClose.length === 0) return closedHere;

		const now = Date.now();
		const noted: PendingChange[] = [];
		for (const e of toClose) {
			// Gestempelt wie eine eigene Änderung, weil es eine ist: die Regel gilt
			// über alle Geräte, entschieden hat sie dieses.
			for (const [month, monthMap] of loaded) {
				const before = monthMap.get(e.id);
				if (!before) continue;
				const closed: Entry = {
					...stampFields(before, e, now, ENTRY_FIELDS),
					updatedAt: now,
					deviceId: this.#deviceId
				};
				monthMap.set(e.id, closed);
				closedHere.add(e.id);
				touched.add(month);
				noted.push({ kind: "entry", id: e.id, month, deleted: false, at: now });
			}
		}
		// Ohne Vormerkung bliebe der Schluss hier liegen: das Einspielen schreibt
		// am Schreib-Haken vorbei (LocalStore). Das andere Gerät
		// liesse seinen Timer weiterlaufen, und beide Stände gingen still
		// auseinander - der Server sähe nie, was hier entschieden wurde.
		await noteChanges(noted);
		logInfo("Mehrere laufende Timer zusammengeführt", { closed: toClose.length });
		return closedHere;
	}

	async #applyActivities(records: ServerRecord[], open: Set<string>): Promise<number> {
		const local = await this.#store.activities();
		const byId = new Map(local.map((a) => [a.id, a]));
		let lost = 0;
		let changed = false;
		const noted: PendingChange[] = [];

		for (const r of records) {
			const content = await this.#open<Activity>(r);
			if (content === undefined) continue;
			const remote: Activity & { deletedAt?: number } = withTombstone(r, fromServer(r, content));
			const localPending = open.has(`activity:${r.id}`);
			const result = mergeRecord(
				{ local: byId.get(r.id), remote, localPending },
				carriesTombstone,
				ACTIVITY_FIELDS
			);
			if (result.lostLocalEdit) lost++;
			if (result.needsPush && !localPending) {
				noted.push({ kind: "activity", id: r.id, deleted: false, at: Date.now() });
			}
			if (!result.changed) continue;
			changed = true;
			if (result.value === null) byId.delete(r.id);
			else byId.set(r.id, result.value);
		}

		if (changed) {
			await this.#store.saveActivities([...byId.values()].sort((a, b) => a.sortOrder - b.sortOrder));
		}
		await noteChanges(noted);
		return lost;
	}

	async #applySettings(record: ServerRecord, open: Set<string>): Promise<number> {
		const content = await this.#open<StampedSettings & { id?: string }>(record);
		if (content === undefined) return 0;
		const { id: _id, ...rest } = fromServer(record, content);
		const remote = rest as StampedSettings;
		const local = (await this.#store.settings()) as StampedSettings;
		const merged = mergeSettings(local, remote);
		const pending = open.has(`settings:${SETTINGS_ID}`);
		if (!sameFields(merged, local) || merged.rev !== local.rev) await this.#store.saveSettings(merged);
		if (sameFields(merged, remote)) {
			// Der Server hat schon alles: ein offener Stand von hier ist erledigt.
			// Bliebe er stehen, zeigte die App dauerhaft "1 Änderung ausstehend".
			if (pending) await clearChanges([{ kind: "settings", id: SETTINGS_ID }]);
		} else if (!pending) {
			// Hier steht ein jüngeres Feld, das der Server nicht hat - hinauf damit.
			await noteChanges([{ kind: "settings", id: SETTINGS_ID, deleted: false, at: Date.now() }]);
		}
		return pending && lostLocalSetting(local, merged) ? 1 : 0;
	}

	/**
	 * Einen Datensatz einspielen, den es nur als Ganzes gibt (der Report eines
	 * Monats, die Team-Mitgliedschaft). Anders als bei den Einträgen ist hier
	 * nichts feldweise zusammenzuführen: es gilt der eine Stand oder der andere.
	 */
	async #applyWhole<T extends SyncMeta>(
		record: ServerRecord,
		open: Set<string>,
		slot: {
			local: T | null;
			remote: T;
			save(value: T): Promise<void>;
			remove(): Promise<void>;
		}
	): Promise<number> {
		const result = mergeRecord<T & { id: string; deletedAt?: number }>(
			{
				local: slot.local ? { ...slot.local, id: record.id } : undefined,
				remote: withTombstone(record, fromServer(record, slot.remote)),
				localPending: open.has(`${record.kind}:${record.id}`)
			},
			carriesTombstone
		);
		if (!result.changed) return result.lostLocalEdit ? 1 : 0;
		if (result.value === null) await slot.remove();
		else {
			const { id: _id, deletedAt: _deletedAt, ...rest } = result.value;
			await slot.save(rest as unknown as T);
		}
		// Der offene Stand von hier ist unterlegen - nicht noch einmal hochladen.
		if (result.lostLocalEdit) await clearChanges([{ kind: record.kind as RecordKind, id: record.id }]);
		return result.lostLocalEdit ? 1 : 0;
	}

	async #applyTimeReport(record: ServerRecord, open: Set<string>): Promise<number> {
		const month = monthOfTimeReportId(record.id);
		// Eine Id ohne erkennbaren Monat gehört zu einer Fassung, die wir nicht
		// kennen - dann lieber nichts tun als in die falsche Datei schreiben.
		if (!month) return 0;
		const content = await this.#open<StoredTimeReport>(record);
		if (content === undefined) return 0;
		return this.#applyWhole<StoredTimeReport>(record, open, {
			local: await this.#store.timeReport(month),
			remote: { ...content, month },
			save: (report) => this.#store.saveTimeReport(report),
			remove: () => this.#store.deleteTimeReport(month)
		});
	}

	/** Ein Löschmarker heisst: irgendwo ausgetreten, dann ist auch dieses Gerät draussen. */
	async #applyTeam(record: ServerRecord, open: Set<string>): Promise<number> {
		const content = await this.#open<TeamRecord>(record);
		if (content === undefined) return 0;
		return this.#applyWhole<TeamRecord>(record, open, {
			local: await this.#store.team(),
			remote: content,
			save: (team) => this.#store.saveTeam(team),
			remove: () => this.#store.deleteTeam()
		});
	}

	/** Einen Datensatz öffnen. */
	async #open<T>(r: ServerRecord): Promise<T | undefined> {
		if (!r.payload) return isTombstone(r) ? ({} as T) : undefined;
		try {
			return await openRecord<T>(this.#key, r.payload, {
				id: r.id,
				kind: r.kind,
				rev: r.rev
			});
		} catch (e) {
			logError(`Datensatz ${r.kind}/${r.id} ließ sich nicht entschlüsseln`, e);
			return undefined;
		}
	}

	#allMonthsIndexed = false;

	/** In welchem Monat liegt ein Eintrag, den wir nur über seine Id kennen? */
	async #findMonth(
		id: string,
		loaded: Map<string, Map<string, Entry>>,
		monthOf: (m: string) => Promise<Map<string, Entry>>
	): Promise<string | null> {
		// Zuerst, was schon auf dem Tisch liegt: ein Monat, den dieser Stapel selbst
		// angelegt hat, steht in keiner Verzeichnisliste.
		for (const [month, monthMap] of loaded) if (monthMap.has(id)) return month;
		// Noch nicht alle Monate geladen? Einmalig durchsehen und im Speicher behalten.
		if (!this.#allMonthsIndexed) {
			for (const month of await this.#knownMonths()) {
				if (!loaded.has(month)) {
					const monthMap = await monthOf(month);
					if (monthMap.has(id)) return month;
				}
			}
			this.#allMonthsIndexed = true;
		}
		return null;
	}

	#months: string[] | null = null;

	/** Die Monate mit Einträgen - gepuffert je Durchgang, nicht auf Lebenszeit. */
	async #knownMonths(): Promise<string[]> {
		this.#months ??= await this.#monthLister();
		return this.#months;
	}

	/** Einen gerade selbst geschriebenen Monat in die Liste dieses Durchgangs nehmen. */
	#rememberMonth(month: string): void {
		if (this.#months && !this.#months.includes(month)) this.#months.push(month);
	}

	#monthLister: () => Promise<string[]> = async () => [];
	setMonthLister(fn: () => Promise<string[]>): void {
		this.#monthLister = fn;
		this.#months = null;
	}
}

export { ApiError };
