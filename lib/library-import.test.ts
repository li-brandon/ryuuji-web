import "fake-indexeddb/auto";
import { IDBObjectStore } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import { metadata, movie, season, show } from "../test/domain-fixtures";
import fixture from "../test/fixtures/macos-library-export.json";
import frieren from "../test/fixtures/tmdb/tv-209867.json";
import { exportLibrary, planLibraryImport, previewImport, readLibraryFile, summarizeNewTitle } from "./library-import";
import type { LibraryFile, LibrarySettings } from "./library-schema";
import type { Title } from "./types";
import { LibraryRepository, openLibraryDB } from "./storage";
import { applyShow } from "./title-mapper";
import * as lock from "./watch-log-lock";

const connections: Awaited<ReturnType<typeof openLibraryDB>>[] = [];
async function setup() {
  const db = await openLibraryDB(crypto.randomUUID()); connections.push(db);
  return { db, repo: new LibraryRepository(db) };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); connections.splice(0).forEach((db) => db.close()); });

it("imports the real exporter fixture, previews counts, broadcasts under lock and reimports without writes", async () => {
  const { repo } = await setup();
  const locked = vi.spyOn(lock, "withWatchLogLock");
  const posted = vi.spyOn(BroadcastChannel.prototype, "postMessage");
  const plan = await previewImport(repo, JSON.stringify(fixture));
  expect(plan.counts).toEqual({ titlesToAdd: 3, titlesToMerge: 0, titlesUnchanged: 0, eventsToAdd: 3, eventsAlreadyPresent: 0, conflicts: 0 });
  await repo.importLibrary(plan);
  expect(locked).toHaveBeenCalledOnce(); expect(posted).toHaveBeenCalledWith({ tab: expect.any(String) });
  const exported = await exportLibrary(repo, new Date(fixture.exportedAt));
  expect(exported).toEqual({ ...readLibraryFile(fixture), exportedAt: new Date(fixture.exportedAt).toISOString(), settings: exported.settings });
  const put = vi.spyOn(IDBObjectStore.prototype, "put");
  const add = vi.spyOn(IDBObjectStore.prototype, "add");
  const second = await previewImport(repo, fixture);
  expect(second.counts.titlesUnchanged).toBe(3); expect(second.counts.eventsAlreadyPresent).toBe(3);
  await repo.importLibrary(second);
  expect(put).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled();
});

it.each([
  ["bad JSON", "{", /valid JSON/],
  ["unknown field", { ...fixture, secret: "no" }, /Unrecognized/],
  ["new version", { ...fixture, schemaVersion: 2 }, /newer version/],
  ["wrong format", { ...fixture, format: "other" }, /wrong format/],
  ["duplicate UID", { ...fixture, titles: fixture.titles.map((t, i) => i ? t : { ...t, watchEvents: [...t.watchEvents, ...t.watchEvents] }) }, /Duplicate event/],
])("rejects %s without changing populated storage", async (_name, invalid, message) => {
  const { repo } = await setup(); await repo.importLibrary(await previewImport(repo, fixture));
  const before = await repo.librarySnapshot();
  const put = vi.spyOn(IDBObjectStore.prototype, "put");
  await expect(previewImport(repo, invalid)).rejects.toThrow(message);
  expect(await repo.librarySnapshot()).toEqual(before); expect(put).not.toHaveBeenCalled();
});

it("round-trips every field into an empty store", async () => {
  browserSettings();
  const { repo } = await setup(); const { repo: restored } = await setup();
  await repo.importLibrary(await previewImport(repo, fixture));
  const backup = await exportLibrary(repo);
  await restored.importLibrary(await previewImport(restored, JSON.stringify(backup)));
  expect(await restored.librarySnapshot()).toEqual(await repo.librarySnapshot());
});

it("fills defaults, preserves choices and metadata, and reports UID conflicts", async () => {
  const { repo } = await setup(); const file = readLibraryFile(fixture);
  const { watchEvents, ...title } = file.titles[0];
  await repo.createTitle({ ...title, status: "planToWatch", score: null, notes: "", name: "My name" });
  const plan = await previewImport(repo, file); expect(plan.counts.titlesToMerge).toBe(1);
  await repo.importLibrary(plan);
  expect(await repo.getTitle(title)).toMatchObject({ status: title.status, score: title.score, notes: title.notes, name: "My name" });
  await repo.updateTitle(title, { notes: "My notes", score: 7, status: "dropped" });
  const originalWatchedAt = watchEvents[0].watchedAt;
  file.titles[0].watchEvents[0].watchedAt = "2025-01-01T00:00:00Z";
  const conflict = await previewImport(repo, file); expect(conflict.counts.conflicts).toBe(1);
  expect(conflict.titleDiffs[0].discarded).toContainEqual({ field: `watchEvents.${watchEvents[0].uid}.watchedAt`, value: "2025-01-01T00:00:00Z", reason: "Existing event with this UID is retained." });
  await repo.importLibrary(conflict);
  expect(await repo.getWatchEvent(watchEvents[0].uid)).toMatchObject({ watchedAt: originalWatchedAt });
  expect(await repo.getTitle(title)).toMatchObject({ notes: title.notes, score: title.score, status: title.status });
});

it("rolls back both stores if a later request fails", async () => {
  const { repo } = await setup(); const plan = await previewImport(repo, fixture);
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(() => { throw new Error("disk failure"); });
  await expect(repo.importLibrary(plan)).rejects.toThrow("disk failure");
  expect(await repo.librarySnapshot()).toEqual({ titles: [], events: [] });
});

it("recomputes stale previews using the timestamp-free incoming-wins fallback", async () => {
  const { repo } = await setup(); const plan = await previewImport(repo, fixture);
  const title = (await import("./types")).titleSchema.parse(Object.fromEntries(Object.entries(plan.file.titles[0]).filter(([key]) => key !== "watchEvents")));
  await repo.createTitle({ ...title, notes: "Changed during preview" });
  await repo.importLibrary(plan);
  expect((await repo.getTitle(title))?.notes).toBe(title.notes);
});

it.each([
  { notes: "Incoming notes", score: 0, status: "onHold" as const },
  { notes: " \n ", score: null, status: "watching" as const },
])("previews all changed and discarded fields with the timestamp-free fallback: %j", async (choices) => {
  const { repo } = await setup();
  const file = readLibraryFile(fixture);
  const incoming = (await import("./types")).titleSchema.parse(Object.fromEntries(Object.entries(file.titles[0]).filter(([key]) => key !== "watchEvents")));
  const local = { ...incoming, notes: "Local notes", score: 7, status: "dropped" as const, name: "Local name" };
  await repo.createTitle(local);
  Object.assign(file.titles[0], choices);
  // Creation and metadata refresh times must not be mistaken for edit times.
  await repo.updateTitle(local, { addedAt: "2099-01-01T00:00:00Z", lastRefreshedAt: "2099-01-01T00:00:00Z" });
  const plan = await previewImport(repo, file);
  const diff = plan.titleDiffs[0];
  expect(diff.changes).toEqual(expect.arrayContaining([
    { field: "status", oldValue: "dropped", newValue: choices.status },
    ...(choices.score !== null ? [{ field: "score", oldValue: 7, newValue: 0 }] : []),
    ...(choices.notes.trim() ? [{ field: "notes", oldValue: "Local notes", newValue: choices.notes }] : []),
  ]));
  expect(diff.discarded).toEqual(expect.arrayContaining([
    { field: "name", value: incoming.name, reason: "Existing metadata is retained." },
    expect.objectContaining({ field: "status", value: "dropped", reason: expect.stringContaining("no modification timestamps") }),
    expect.objectContaining({ field: "notes", value: choices.notes.trim() ? "Local notes" : choices.notes }),
    expect.objectContaining({ field: "score", value: choices.score !== null ? 7 : null }),
  ]));
  expect(diff.changes.map((change) => change.field).sort()).toEqual(choices.score !== null ? ["notes", "score", "status"] : ["status"]);
  await repo.importLibrary(plan);
  expect(await repo.getTitle(local)).toMatchObject({
    status: choices.status, score: choices.score ?? 7, notes: choices.notes.trim() ? choices.notes : "Local notes", name: "Local name",
  });
});

it("maps an unrecognized TMDB status to Unknown and round-trips it through export and import", async () => {
  browserSettings();
  const { repo } = await setup(); const { repo: restored } = await setup();
  const mapped = applyShow({ ...frieren, status: "Some Future TMDB Status" }, [], show([]));
  expect(mapped.showStatus).toBe("Unknown");
  await repo.createTitle(mapped);
  const backup = await exportLibrary(repo);
  expect(backup.titles[0].showStatus).toBe("Unknown");
  // The macOS exporter writes the same value, so its files import identically.
  await restored.importLibrary(await previewImport(restored, JSON.stringify(backup)));
  expect(await restored.getTitle(mapped)).toMatchObject({ showStatus: "Unknown" });
  expect(await restored.librarySnapshot()).toEqual(await repo.librarySnapshot());
  expect(await exportLibrary(restored, new Date(backup.exportedAt))).toEqual(backup);
});

function browserSettings() {
  const values = new Map<string, string>();
  const events = new EventTarget();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  vi.stubGlobal("window", events);
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
  return { values, events };
}

it("exports current settings, previews changes, and restores through app change events", async () => {
  const { values, events } = browserSettings();
  const { repo } = await setup();
  values.set("ryuuji-theme", "light");
  values.set("ryuuji-watch-preferences", JSON.stringify({ region: "US", services: [9] }));
  expect((await exportLibrary(repo)).settings).toEqual({ theme: "light", watch: { region: "US", services: [9] } });
  const themeChange = vi.fn(); const watchChange = vi.fn();
  events.addEventListener("ryuuji-theme-change", themeChange);
  events.addEventListener("ryuuji-watch-preferences-change", watchChange);
  const settings = { theme: "dark", watch: { region: "JP", services: [8] } };
  const plan = await previewImport(repo, { ...fixture, settings });
  expect(plan.settingsChanges).toEqual([
    { field: "theme", oldValue: "light", newValue: "dark" },
    { field: "watch", oldValue: { region: "US", services: [9] }, newValue: settings.watch },
  ]);
  await repo.importLibrary(plan);
  expect(values.get("ryuuji-theme")).toBe("dark");
  expect(JSON.parse(values.get("ryuuji-watch-preferences") ?? "null")).toEqual(settings.watch);
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(themeChange).toHaveBeenCalledOnce(); expect(watchChange).toHaveBeenCalledOnce();
  expect((await previewImport(repo, { ...fixture, settings })).settingsChanges).toEqual([]);
  await repo.importLibrary(await previewImport(repo, fixture));
  expect(values.get("ryuuji-theme")).toBe("dark");
});

it("does not restore settings when the database commit fails", async () => {
  const { values } = browserSettings(); const { repo } = await setup();
  values.set("ryuuji-theme", "light");
  const plan = await previewImport(repo, { ...fixture, settings: { theme: "dark" } });
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(() => { throw new Error("disk failure"); });
  await expect(repo.importLibrary(plan)).rejects.toThrow("disk failure");
  expect(values.get("ryuuji-theme")).toBe("light");
});

const fileWith = (titles: Title[], settings?: LibrarySettings): LibraryFile => ({
  format: "ryuuji-library", schemaVersion: 1, exportedAt: "2026-11-01T00:00:00Z", settings, titles: titles.map((title) => ({ ...title, watchEvents: [] })),
});
const reverseKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(reverseKeys) :
  value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverseKeys(v)])) : value;
const provider = { id: 8, name: "Netflix", logoPath: null, displayPriority: 1 };

it("ignores object key order in title and settings change detection", () => {
  const local: Title = { ...show(season(1, 2)), providerData: { region: "US", fetchedAt: "2026-10-01T00:00:00Z", providers: [provider], rent: [], buy: [], link: null } };
  const settings: LibrarySettings = { theme: "dark", watch: { region: "US", services: [8, 9] } };
  const incoming = reverseKeys(local) as Title;
  expect(Object.keys(incoming.episodes?.seasons[0].episodes[0] ?? {})).toEqual(Object.keys(local.episodes?.seasons[0].episodes[0] ?? {}).reverse());
  const plan = planLibraryImport(fileWith([incoming], reverseKeys(settings) as LibrarySettings), [local], [], settings);
  expect(plan.counts).toMatchObject({ titlesToAdd: 0, titlesToMerge: 0, titlesUnchanged: 1 });
  expect(plan.titles).toEqual([]); expect(plan.titleDiffs[0]).toMatchObject({ isNew: false, changes: [], discarded: [] });
  expect(plan.settingsChanges).toEqual([]);
});

it("keeps the local status over an imported Plan to Watch", () => {
  const local = { ...movie(), status: "watching" as const };
  const plan = planLibraryImport(fileWith([{ ...local, status: "planToWatch" }]), [local], [], {});
  expect(plan.counts).toMatchObject({ titlesToMerge: 0, titlesUnchanged: 1 }); expect(plan.titles).toEqual([]);
  expect(plan.titleDiffs[0].changes).toEqual([]);
  expect(plan.titleDiffs[0].discarded).toEqual([{ field: "status", value: "planToWatch", reason: "Imported Plan to Watch never replaces a local status." }]);
});

it("applies other imported statuses and Plan to Watch on new titles", () => {
  const local = movie(); const fresh = movie();
  const plan = planLibraryImport(fileWith([{ ...local, status: "completed" }, fresh]), [local], [], {});
  expect(plan.titles).toEqual([{ ...local, status: "completed" }, fresh]);
  expect(plan.titles[1].status).toBe("planToWatch");
  expect(plan.titleDiffs.map(({ isNew, eventCount }) => ({ isNew, eventCount }))).toEqual([{ isNew: false, eventCount: 0 }, { isNew: true, eventCount: 0 }]);
});

it("merges metadata from an imported Plan to Watch title without changing the local status", () => {
  const local = { ...movie(), status: "completed" as const, overview: "" };
  const plan = planLibraryImport(fileWith([{ ...local, status: "planToWatch", overview: "Imported overview" }]), [local], [], {});
  expect(plan.counts.titlesToMerge).toBe(1);
  expect(plan.titles).toEqual([{ ...local, overview: "Imported overview" }]);
  expect(plan.titleDiffs[0].changes).toEqual([{ field: "overview", oldValue: "", newValue: "Imported overview" }]);
});

it("does not write an existing title whose only difference is an imported Plan to Watch", async () => {
  const { repo } = await setup(); const file = readLibraryFile(fixture);
  const { watchEvents, ...title } = file.titles[1];
  await repo.importLibrary(await previewImport(repo, file));
  await repo.updateTitle(title, { status: "dropped" });
  file.titles[1] = { ...title, status: "planToWatch", watchEvents };
  const put = vi.spyOn(IDBObjectStore.prototype, "put");
  const plan = await previewImport(repo, file);
  expect(plan.counts).toMatchObject({ titlesToAdd: 0, titlesToMerge: 0, titlesUnchanged: 3 });
  await repo.importLibrary(plan);
  expect(put).not.toHaveBeenCalled(); expect(await repo.getTitle(title)).toMatchObject({ status: "dropped" });
});

it("marks new titles with their watch-event count", () => {
  const file = readLibraryFile(fixture);
  const plan = planLibraryImport(file, [], [], {});
  expect(plan.titleDiffs.map(({ isNew, eventCount }) => ({ isNew, eventCount }))).toEqual(file.titles.map((title) => ({ isNew: true, eventCount: title.watchEvents.length })));
});

it.each([
  ["all parts", { ...show([...season(1, 12), ...season(2, 12)]), releaseDate: "2019-04-06" }, 3, "New show · Plan to Watch · 2019 · 24 episodes · 3 watch events"],
  ["singulars", { ...show(season(1, 1), "watching"), releaseDate: "2020-01-01" }, 1, "New show · Watching · 2020 · 1 episode · 1 watch event"],
  ["missing parts", show([]), 0, "New show · Plan to Watch"],
  ["uncached episodes", { ...show([]), episodes: null }, 2, "New show · Plan to Watch · 2 watch events"],
  ["movie", { ...movie(), status: "completed" as const, releaseDate: "2001-07-20", episodes: metadata(season(1, 3)) }, 1, "New movie · Completed · 2001 · 1 watch event"],
])("summarizes a new title: %s", (_name, title, events, summary) => {
  expect(summarizeNewTitle(title, events)).toBe(summary);
});
