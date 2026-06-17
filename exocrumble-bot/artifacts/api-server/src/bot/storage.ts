import { readFileSync, writeFileSync, existsSync } from "fs";

const WARNINGS_FILE = "/tmp/bot-warnings.json";
const NOTES_FILE = "/tmp/bot-notes.json";
const CONFIG_FILE = "/tmp/bot-config.json";
const TEMPBANS_FILE = "/tmp/bot-tempbans.json";
const AFK_FILE = "/tmp/bot-afk.json";

export interface Warning {
  id: string;
  userId: string;
  guildId: string;
  moderatorId: string;
  reason: string;
  timestamp: number;
}

export interface Note {
  id: string;
  userId: string;
  guildId: string;
  moderatorId: string;
  text: string;
  timestamp: number;
}

export interface TempBan {
  userId: string;
  guildId: string;
  reason: string;
  expiresAt: number;
  bannedBy: string;
}

export interface AfkEntry {
  reason: string;
  since: number;
}

export interface LinkSpamConfig {
  enabled: boolean;
  threshold: number;
  windowSeconds: number;
}

export interface AntiRaidConfig {
  enabled: boolean;
  minAgeDays: number;
  action: "kick" | "ban";
}

interface GuildConfig {
  linkSpam?: LinkSpamConfig;
  antiRaid?: AntiRaidConfig;
  modlogChannelId?: string;
  reportChannelId?: string;
  caseCount?: number;
}

const DEFAULT_LINKSPAM: LinkSpamConfig = {
  enabled: false,
  threshold: 5,
  windowSeconds: 10,
};

let warnings: Warning[] = [];
let notes: Note[] = [];
let configs: Record<string, GuildConfig> = {};
let tempBans: TempBan[] = [];
let afkMap: Record<string, AfkEntry> = {}; // key: "guildId:userId"

function load<T>(file: string, fallback: T): T {
  try {
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf-8")) as T;
  } catch { /* ignore */ }
  return fallback;
}

function save(file: string, data: unknown) {
  try { writeFileSync(file, JSON.stringify(data, null, 2)); } catch { /* ignore */ }
}

warnings = load(WARNINGS_FILE, []);
notes = load(NOTES_FILE, []);
configs = load(CONFIG_FILE, {});
tempBans = load(TEMPBANS_FILE, []);
afkMap = load(AFK_FILE, {});

// ─── Warnings ─────────────────────────────────────────────────────────────────

export function addWarning(userId: string, guildId: string, moderatorId: string, reason: string): Warning {
  const w: Warning = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    userId, guildId, moderatorId, reason, timestamp: Date.now(),
  };
  warnings.push(w);
  save(WARNINGS_FILE, warnings);
  return w;
}

export function getWarnings(userId: string, guildId: string): Warning[] {
  return warnings.filter((w) => w.userId === userId && w.guildId === guildId);
}

export function clearWarnings(userId: string, guildId: string): number {
  const before = warnings.length;
  warnings = warnings.filter((w) => !(w.userId === userId && w.guildId === guildId));
  save(WARNINGS_FILE, warnings);
  return before - warnings.length;
}

// ─── Notes ────────────────────────────────────────────────────────────────────

export function addNote(userId: string, guildId: string, moderatorId: string, text: string): Note {
  const n: Note = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    userId, guildId, moderatorId, text, timestamp: Date.now(),
  };
  notes.push(n);
  save(NOTES_FILE, notes);
  return n;
}

export function getNotes(userId: string, guildId: string): Note[] {
  return notes.filter((n) => n.userId === userId && n.guildId === guildId);
}

export function deleteNote(noteId: string, guildId: string): boolean {
  const before = notes.length;
  notes = notes.filter((n) => !(n.id === noteId && n.guildId === guildId));
  save(NOTES_FILE, notes);
  return notes.length < before;
}

export function clearNotes(userId: string, guildId: string): number {
  const before = notes.length;
  notes = notes.filter((n) => !(n.userId === userId && n.guildId === guildId));
  save(NOTES_FILE, notes);
  return before - notes.length;
}

// ─── Config ───────────────────────────────────────────────────────────────────

function getConfig(guildId: string): GuildConfig {
  if (!configs[guildId]) configs[guildId] = {};
  return configs[guildId]!;
}

export function getLinkSpamConfig(guildId: string): LinkSpamConfig {
  return getConfig(guildId).linkSpam ?? { ...DEFAULT_LINKSPAM };
}

export function setLinkSpamConfig(guildId: string, patch: Partial<LinkSpamConfig>): LinkSpamConfig {
  const cfg = getConfig(guildId);
  cfg.linkSpam = { ...(cfg.linkSpam ?? { ...DEFAULT_LINKSPAM }), ...patch };
  save(CONFIG_FILE, configs);
  return cfg.linkSpam;
}

const DEFAULT_ANTIRAID: AntiRaidConfig = { enabled: false, minAgeDays: 7, action: "kick" };

export function getAntiRaidConfig(guildId: string): AntiRaidConfig {
  return getConfig(guildId).antiRaid ?? { ...DEFAULT_ANTIRAID };
}

export function setAntiRaidConfig(guildId: string, patch: Partial<AntiRaidConfig>): AntiRaidConfig {
  const cfg = getConfig(guildId);
  cfg.antiRaid = { ...(cfg.antiRaid ?? { ...DEFAULT_ANTIRAID }), ...patch };
  save(CONFIG_FILE, configs);
  return cfg.antiRaid;
}

export function getTempBansForUser(userId: string, guildId: string): TempBan[] {
  return tempBans.filter((t) => t.userId === userId && t.guildId === guildId);
}

export function getModlogChannel(guildId: string): string | null {
  return getConfig(guildId).modlogChannelId ?? null;
}

export function setModlogChannel(guildId: string, channelId: string | null): void {
  const cfg = getConfig(guildId);
  if (channelId) cfg.modlogChannelId = channelId;
  else delete cfg.modlogChannelId;
  save(CONFIG_FILE, configs);
}

export function getReportChannel(guildId: string): string | null {
  return getConfig(guildId).reportChannelId ?? null;
}

export function setReportChannel(guildId: string, channelId: string | null): void {
  const cfg = getConfig(guildId);
  if (channelId) cfg.reportChannelId = channelId;
  else delete cfg.reportChannelId;
  save(CONFIG_FILE, configs);
}

export function nextCaseNumber(guildId: string): number {
  const cfg = getConfig(guildId);
  cfg.caseCount = (cfg.caseCount ?? 0) + 1;
  save(CONFIG_FILE, configs);
  return cfg.caseCount;
}

// ─── TempBans ─────────────────────────────────────────────────────────────────

export function addTempBan(tb: TempBan): void {
  tempBans = tempBans.filter((t) => !(t.userId === tb.userId && t.guildId === tb.guildId));
  tempBans.push(tb);
  save(TEMPBANS_FILE, tempBans);
}

export function removeTempBan(userId: string, guildId: string): void {
  tempBans = tempBans.filter((t) => !(t.userId === userId && t.guildId === guildId));
  save(TEMPBANS_FILE, tempBans);
}

export function getExpiredTempBans(now = Date.now()): TempBan[] {
  return tempBans.filter((t) => t.expiresAt <= now);
}

export function getAllTempBans(): TempBan[] {
  return [...tempBans];
}

// ─── AFK ──────────────────────────────────────────────────────────────────────

export function setAfk(guildId: string, userId: string, reason: string): void {
  afkMap[`${guildId}:${userId}`] = { reason, since: Date.now() };
  save(AFK_FILE, afkMap);
}

export function getAfk(guildId: string, userId: string): AfkEntry | null {
  return afkMap[`${guildId}:${userId}`] ?? null;
}

export function clearAfk(guildId: string, userId: string): boolean {
  const key = `${guildId}:${userId}`;
  if (!afkMap[key]) return false;
  delete afkMap[key];
  save(AFK_FILE, afkMap);
  return true;
}
