// Hintergrund-Wächter: Leerlauf-Erkennung, Auto-Stop-Warnung, Pomodoro-Pause,
// Live-Tray-Tooltip. Läuft per 1-Sekunden-Intervall, solange die App offen ist.
import { invoke } from "@tauri-apps/api/core";
import { app } from "../app.svelte";
import { account } from "../sync/account.svelte";
import type { Settings } from "../types";
import { fmtDate, fmtHMS } from "../time/time";
import { zonedParts } from "../time/tz";
import { notifyIfAllowed } from "./notifyIfAllowed";

/** Reaktiver Zustand für den Leerlauf-Dialog. */
class WatcherState {
	/** Gesetzt, wenn ein Leerlauf erkannt wurde und der Nutzer entscheiden soll. */
	idlePrompt = $state<{ idleStart: number; idleSeconds: number } | null>(null);
	/** Gesetzt, wenn ein Timer sehr lange (z.B. über Nacht) läuft und der Nutzer die
	 *  tatsächliche Endzeit direkt eingeben soll. */
	longTimerPrompt = $state<{ activityId: string; startTs: number; elapsedSec: number } | null>(
		null
	);
	/** Dev-Override: Berichts-Erinnerung erzwingen (nur zum Debuggen). */
	forceReportReminder = $state(false);
	/** Der Berichts-Erinnerungs-Dialog wurde in diesem App-Lauf weggeklickt. */
	reportReminderDismissed = $state(false);
}
export const watchers = new WatcherState();

let interval: ReturnType<typeof setInterval> | null = null;
let autoStopNotified = false;
/** Schlüssel der zuletzt benachrichtigten Pomodoro-Phase ("idx:f"|"idx:b"). */
let lastPomoKey: string | null = null;
/** Zyklus dieser Phase. */
let lastPomoCycle = 0;
/** Signatur der Pomodoro-Dauern; ändert sich -> Phasen-Key zurücksetzen. */
let lastPomoSig = "";
/** Prompt bereits gezeigt; bleibt true bis der Nutzer wieder aktiv ist (idle < Schwelle). */
let idlePromptShown = false;
/** Beginn des zuletzt gesehenen Laufs (für Flag-Reset bei Wechsel). */
let lastRunStart: number | null = null;
/** Der Abgleich vor der Auto-Stop-Warnung läuft gerade. */
let longTimerSyncing = false;
/** Für diesen Lauf ist der Abgleich vor der Warnung durch - geklappt oder nicht. */
let longTimerSynced = false;
/**
 * So lange darf der Abgleich die Warnung aufhalten. Die Anfragen haben kein
 * eigenes Zeitlimit: nach dem Standby oder hinter einer Anmeldeseite im WLAN
 * bleibt er sonst ohne Ende hängen, und die Warnung käme nie.
 */
const LONG_TIMER_SYNC_TIMEOUT_MS = 30 * 1000;
/** Die laufende Frist für den Abgleich vor der Warnung. */
let longTimerDeadline: ReturnType<typeof setTimeout> | null = null;
/** Zuletzt gesetzter Tray-Tooltip (vermeidet IPC bei unveränderter Anzeige). */
let lastTooltip = "";

/**
 * Wie oft nachgesehen wird, ob die Tagesmeldung noch aussteht. Der erste
 * Versuch läuft sofort beim Start; dieser Takt holt nur nach, was daran
 * gescheitert ist, dass Netz oder Konto noch nicht standen.
 */
const PING_CHECK_MS = 60 * 1000;

/**
 * Abstand zwischen zwei Versuchen am selben Tag. Ohne diese Sperre klopfte ein
 * Gerät, dessen Meldung abgewiesen wurde, eine volle Stunde lang im Takt der
 * Prüfung gegen den Server.
 */
const PING_RETRY_MS = 5 * 60 * 1000;

/** Der Zeitgeber der Tagesmeldung - eigener Lauf, siehe startUsagePing(). */
let pingInterval: ReturnType<typeof setInterval> | null = null;

/** Läuft gerade eine Tagesmeldung? Der Tick kommt jede Sekunde wieder. */
let pinging = false;
/** Wann zuletzt versucht - unabhängig davon, ob es geklappt hat. */
let lastPingAttempt = 0;
/**
 * Wie oft in dieser Stunde vergeblich versucht wurde - und in welcher.
 *
 * Nicht jeder Fehlschlag heilt: ein falscher Schlüssel bleibt falsch. Ohne
 * Deckel klopfte ein solches Gerät den ganzen Tag weiter und brächte hinter
 * einer gemeinsamen Adresse die Bremse zum Anschlagen.
 *
 * Je Stunde und nicht je Tag: wer um 9 Uhr ohne Netz war, hat das Budget sonst
 * in zwanzig Minuten verbraucht und fällt aus der Zählung, obwohl er um 12
 * längst wieder online ist.
 */
let failedPingSlot = "";
let failedPingCount = 0;
/** So viele vergebliche Versuche je Stunde, dann Ruhe bis zur nächsten. */
const MAX_PING_FAILURES = 5;
/**
 * Der Server, der die Meldung abgelehnt hat - dort nicht mehr fragen. Ein
 * älterer Server kennt den Endpunkt nicht und antwortet dauerhaft mit 404;
 * ein Büro hinter einer gemeinsamen Adresse brächte damit nur die Bremse zum
 * Anschlagen.
 *
 * Die Adresse und nicht bloss ein Ja/Nein: wer sich danach mit einem anderen
 * Server verknüpft, soll dort wieder zählen dürfen.
 */
let declinedServer: string | null = null;

/**
 * Einmal je Kalendertag „aktiv" melden, sobald die App läuft. Ohne feste
 * Uhrzeit: wer nur zwischen zwei Terminen kurz aufmacht, fällt sonst aus der
 * Zählung.
 */
async function dailyPing(s: Settings): Promise<void> {
	if (pinging) return;
	// Ohne Ziel gibt es nichts zu melden - und nichts, was als Fehlversuch gelten
	// dürfte. Das Ziel ist der verknüpfte Server, sonst der aus dem Build.
	const server = account.usagePingServer;
	if (!server || server === declinedServer) return;
	const now = Date.now();
	const today = fmtDate(now);
	if (s.usageLastDay === today) return;
	const slot = `${today}:${zonedParts(now).hour}`;
	if (failedPingSlot !== slot) {
		failedPingSlot = slot;
		failedPingCount = 0;
	}
	if (failedPingCount >= MAX_PING_FAILURES) return;
	if (now - lastPingAttempt < PING_RETRY_MS) return;
	pinging = true;
	lastPingAttempt = now;
	try {
		const result = await account.sendUsagePing();
		// Erst vermerken, wenn der Server die Meldung wirklich angenommen hat.
		// Sonst fiele ein Gerät, das gerade offline oder ausgebremst war, für
		// diesen Tag ersatzlos aus der Zählung.
		if (result === "sent") await app.updateSettings({ usageLastDay: today });
		else if (result === "declined") declinedServer = server;
		else failedPingCount++;
	} finally {
		pinging = false;
	}
}

function clearLongTimerDeadline() {
	if (longTimerDeadline) clearTimeout(longTimerDeadline);
	longTimerDeadline = null;
}

function resetFlags() {
	autoStopNotified = false;
	lastPomoKey = null;
	idlePromptShown = false;
	longTimerSynced = false;
	clearLongTimerDeadline();
	watchers.longTimerPrompt = null;
}

/**
 * Ob der lokale Stand für die Auto-Stop-Warnung frisch genug ist. Nach Start
 * oder Standby kennt das Gerät ein Stoppen im Browser noch nicht - ohne den
 * Abgleich davor käme die Warnung für einen längst beendeten Timer.
 */
function longTimerStateFresh(runStart: number | null): boolean {
	if (!account.ready) return false;
	if (!account.linked || longTimerSynced) return true;
	if (!longTimerSyncing) {
		longTimerSyncing = true;
		// Scheitert er, warnt der lokale Stand: besser als gar nicht.
		void account
			.syncNow()
			.catch(() => {})
			.finally(() => {
				longTimerSyncing = false;
				if (lastRunStart === runStart) {
					clearLongTimerDeadline();
					longTimerSynced = true;
				}
			});
	}
	// Getrennt vom Anstoßen: hängt noch der Abgleich eines früheren Laufs, startet
	// für diesen keiner - seine Frist braucht er trotzdem.
	if (!longTimerDeadline) {
		longTimerDeadline = setTimeout(() => {
			longTimerDeadline = null;
			if (lastRunStart === runStart) longTimerSynced = true;
		}, LONG_TIMER_SYNC_TIMEOUT_MS);
	}
	return false;
}

async function tick() {
	const s = app.settings;
	const running = app.running;

	// --- Live-Tray-Tooltip (nur bei Änderung senden) ---
	const tooltip = running
		? `${app.activityName(running.activityId)} – ${fmtHMS(app.runningSeconds)}`
		: "TimeTracker";
	if (tooltip !== lastTooltip) {
		lastTooltip = tooltip;
		void invoke("set_tray_tooltip", { text: tooltip }).catch(() => {});
	}

	// Ein Lauf endet oder wechselt auch auf einem anderen Gerät: die Leerlauf-Frage
	// gilt dann nicht mehr - "Eintrag verwerfen" träfe sonst den neuen Lauf.
	if (!running) {
		if (lastRunStart !== null) watchers.idlePrompt = null;
		resetFlags();
		lastRunStart = null;
		return;
	}

	// Aktivitätswechsel = neuer Lauf -> Erinnerungen wieder scharf stellen.
	const runStart = app.runStartTs;
	if (runStart !== lastRunStart) {
		if (lastRunStart !== null) watchers.idlePrompt = null;
		lastRunStart = runStart;
		resetFlags();
	}

	// Der ganze Lauf, nicht nur das Stück seit Mitternacht: sonst meldete sich die
	// Warnung bei einem vergessenen Timer jeden Tag aufs Neue mit "läuft seit 10 h".
	const elapsedSec = app.runSeconds;

	// --- Auto-Stop-Warnung (Timer vergessen) ---
	if (
		s.maxTimerHours > 0 &&
		elapsedSec >= s.maxTimerHours * 3600 &&
		!autoStopNotified &&
		longTimerStateFresh(runStart)
	) {
		autoStopNotified = true;
		// In-App-Dialog mit Endzeit-Eingabe (falls App offen) …
		watchers.longTimerPrompt = {
			activityId: running.activityId,
			startTs: runStart ?? running.startTs,
			elapsedSec
		};
		// … und OS-Benachrichtigung (falls App nur im Tray läuft).
		void notifyIfAllowed({
			title: "TimeTracker – Timer läuft sehr lange",
			body: `„${app.activityName(running.activityId)}" läuft seit über ${s.maxTimerHours} h. Noch aktiv?`
		});
	}

	// --- Pomodoro: Fokus->Pause->Fokus-Zyklus (optionales Feature) ---
	// Geänderte Dauer-Einstellungen verschieben den Zyklus -> Key zurücksetzen,
	// damit kein versehentlicher Hinweis durch den Sprung ausgelöst wird.
	const pomoSig = `${s.pomodoroMin}:${s.pomodoroBreakMin}`;
	if (pomoSig !== lastPomoSig) {
		lastPomoSig = pomoSig;
		lastPomoKey = null;
	}
	const pomo = app.pomodoro;
	if (pomo) {
		const key = `${pomo.cycleIndex}:${pomo.phase}`;
		if (key !== lastPomoKey) {
			// Erste Beobachtung nur merken (kein Hinweis beim Start des Timers). Ein
			// Sprung über mehr als einen Zyklus heisst Standby: der Stand davor ist
			// veraltet, verpasste Wechsel werden nicht nachgemeldet.
			if (lastPomoKey !== null && pomo.cycleIndex - lastPomoCycle <= 1) {
				if (pomo.phase === "break") {
					void notifyIfAllowed({
						title: "TimeTracker – Zeit für eine Pause",
						body: `${s.pomodoroMin} min fokussiert. ${s.pomodoroBreakMin} min Pause.`
					});
				} else if (s.pomodoroBreakMin > 0) {
					void notifyIfAllowed({
						title: "TimeTracker – Weiter geht's",
						body: "Pause vorbei – zurück zum Fokus."
					});
				} else {
					void notifyIfAllowed({
						title: "TimeTracker – Zeit für eine Pause",
						body: `${s.pomodoroMin} min fokussiert gearbeitet.`
					});
				}
			}
			lastPomoKey = key;
			lastPomoCycle = pomo.cycleIndex;
		}
	} else {
		lastPomoKey = null;
	}

	// --- Leerlauf-Erkennung ---
	// Erst wieder fragen, wenn der Nutzer zwischendurch aktiv war (idle < Schwelle).
	if (s.idleThresholdMin > 0 && !watchers.idlePrompt) {
		// Nur die Abwesenheit innerhalb dieses Laufs: ein Lauf, den ein anderes
		// Gerät währenddessen gestartet hat, war nicht "weg".
		const idleTotal = await invoke<number>("idle_seconds").catch(() => 0);
		const idle = runStart === null ? idleTotal : Math.min(idleTotal, Math.floor((Date.now() - runStart) / 1000));
		const threshold = s.idleThresholdMin * 60;
		if (idle < threshold) {
			idlePromptShown = false;
		} else if (!idlePromptShown) {
			idlePromptShown = true;
			watchers.idlePrompt = { idleStart: Date.now() - idle * 1000, idleSeconds: idle };
		}
	}
}

/**
 * Die Wächter, die es nur in der Desktop-Hülle gibt: Leerlauf, Auto-Stop,
 * Pomodoro, Tray-Tooltip.
 */
export function startWatchers(): void {
	if (interval) return;
	interval = setInterval(() => void tick(), 1000);
}

export function stopWatchers(): void {
	if (interval) clearInterval(interval);
	interval = null;
	clearLongTimerDeadline();
}

/**
 * Die Tagesmeldung. Eigener Lauf, weil sie als einzige auch im Browser gilt -
 * startWatchers() steht hinter der Desktop-Weiche, und dort kam sie nie an.
 */
export function startUsagePing(): void {
	if (pingInterval) return;
	// Ein frischer Lauf darf sofort melden - beide Sperren gelten innerhalb eines Laufs.
	lastPingAttempt = 0;
	declinedServer = null;
	failedPingCount = 0;
	pingInterval = setInterval(() => void dailyPing(app.settings), PING_CHECK_MS);
	// Sofort und nicht erst nach der ersten Minute: ein kurzer Blick in die App
	// wäre sonst keine Nutzung.
	void dailyPing(app.settings);
}

export function stopUsagePing(): void {
	if (pingInterval) clearInterval(pingInterval);
	pingInterval = null;
}

/** Nutzer hat den Leerlauf-Dialog entschieden. */
export async function resolveIdle(action: "keep" | "subtract" | "discard"): Promise<void> {
	const p = watchers.idlePrompt;
	watchers.idlePrompt = null;
	if (!p || !app.running) return;
	// "keep": idlePromptShown bleibt true -> kein sofortiges Wieder-Aufpoppen,
	// erst wenn der Nutzer wieder aktiv war (tick erkennt idle < Schwelle).
	if (action === "subtract") {
		await app.stop(p.idleStart);
	} else if (action === "discard") {
		await app.deleteEntry(app.running);
	}
}

/**
 * Nutzer hat den "Timer läuft lange"-Dialog entschieden.
 * "keep": weiterlaufen lassen. "stop": bei `endTs` beenden (auf [Start, jetzt] begrenzt).
 */
export async function resolveLongTimer(action: "keep" | "stop", endTs?: number): Promise<void> {
	const p = watchers.longTimerPrompt;
	watchers.longTimerPrompt = null;
	if (action !== "stop" || !p || !app.running) return;
	const ts = Math.min(Math.max(endTs ?? Date.now(), p.startTs), Date.now());
	await app.stop(ts);
}

// ---------- Dev-Trigger (zum Debuggen der Dialoge) ----------
export function devTriggerIdle(): void {
	watchers.idlePrompt = { idleStart: Date.now() - 15 * 60 * 1000, idleSeconds: 900 };
}
export function devTriggerLongTimer(): void {
	watchers.longTimerPrompt = {
		activityId: app.running?.activityId ?? app.visibleActivities[0]?.id ?? "",
		startTs: Date.now() - 11 * 3600 * 1000,
		elapsedSec: 11 * 3600
	};
}
export function devTriggerReportReminder(): void {
	watchers.forceReportReminder = true;
}
