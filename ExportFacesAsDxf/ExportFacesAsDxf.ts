/**
 * Export faces as DXF: pick flat faces, name the files, save one DXF per face.
 *
 * The command dialog has two inputs: Fusion's own face selection, and a browser input
 * (ui/dialog.html) with the file list. The dialog page owns the file names and the unit;
 * this file owns the selected faces, the folder and the writing of files.
 */

import { adsk } from "@adsk/fusion";
import * as fs from "fs";
import { flatten, toPreview, withoutLines } from "./lib/geometry";
import type { Edge3, FlatFace, V3 } from "./lib/geometry";
import { isUnit, toDxf } from "./lib/dxf";
import type { Unit } from "./lib/dxf";
import { cleanName, nameProblem } from "./lib/names";
import { fileAddress, folderIn } from "./lib/paths";

const COMMAND_ID = "exportFacesAsDxf";
const WORKSPACE_ID = "FusionSolidEnvironment";
const PANEL_ID = "SolidScriptsAddinsPanel";
const TITLE = "Export faces as DXF";
const ADDIN_NAME = "ExportFacesAsDxf";
const PAGE = "ui/dialog.html";

/** The dialog's size, and the part of its height that Fusion uses around the page. */
const DIALOG_WIDTH = 600;
const DIALOG_HEIGHT = 760;
const AROUND_PAGE = 130;

/** How long the dialog page gets to connect before the add-in sends it the faces unasked, in ms. */
const PAGE_TIMEOUT = 3000;

/** How far a straight segment may be from a spline or ellipse: 0.005 mm, in cm. */
const CURVE_TOLERANCE = 0.0005;

const app = adsk.core.Application.get()!;
const ui = app.userInterface!;

interface Item {
    id: number;
    face: adsk.fusion.BRepFace;
    token: string;
    component: string;
    body: string;
    flat: FlatFace | null;
    error: string;
}

/** Everything that lives as long as the open dialog. */
interface Session {
    command: adsk.core.Command;
    selection: adsk.core.SelectionCommandInput;
    browser: adsk.core.BrowserCommandInput;
    items: Item[];
    folder: string;
    /** Names of the DXF files known to be in the folder. */
    existing: string[];
    /** Keeps the handlers alive as long as the dialog. */
    handlers: unknown[];
    isChoosingFolder: boolean;
    isEditingSelection: boolean;
    isPageReady: boolean;
    hasRelaidOut: boolean;
}

let session: Session | null = null;
let nextId = 1;
let dialogCount = 0;
let createdHandler: unknown = null; // Keeps the handler alive while the add-in runs.
let lastFolder = ""; // Remembered until the add-in stops.
let startedAt = 0;

const log = (message: string) => adsk.core.Application.log(`${TITLE}: ${message}`);
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Runs a handler so that an error is shown instead of being lost. */
function guard(work: () => void): void {
    try {
        work();
    } catch (e) {
        log(`${e instanceof Error ? e.stack ?? e.message : e}`);
        ui.messageBox(`Something went wrong:\n${describe(e)}`, TITLE);
    }
}

function later(ms: number, work: () => void): void {
    const timers = globalThis as unknown as { setTimeout: (work: () => void, ms: number) => unknown };
    timers.setTimeout(() => guard(work), ms);
}

// ---- Fusion objects ----

// Fusion's type files describe classes and enums that aren't there when the add-in runs, so
// instanceof and enum names can't be used. These helpers use what the objects themselves say.

/** The kind of a Fusion object without its namespace, such as "BRepFace" or "Circle3D". */
function kindOf(object: unknown): string {
    const type = (object as { objectType?: unknown } | null | undefined)?.objectType;
    return String(type ?? "").split(/::|\./).pop() ?? "";
}

/** The members of a Fusion collection. */
function membersOf<T>(collection: Iterable<T>): T[] {
    if (typeof collection[Symbol.iterator] === "function") return [...collection];
    const list = collection as unknown as { count: number; item(index: number): T };
    return Array.from({ length: list.count }, (_, i) => list.item(i));
}

const tokenOf = (face: adsk.fusion.BRepFace) => String((face as unknown as { entityToken?: string }).entityToken ?? "");

/** DialogResults.DialogOK */
const DIALOG_OK = 0;

// ---- Reading faces ----

const v3 = (p: { x: number; y: number; z: number }): V3 => [p.x, p.y, p.z];

function readEdge(edge: adsk.fusion.BRepEdge): Edge3 {
    const kind = kindOf(edge.geometry);
    if (kind === "Circle3D") {
        const circle = edge.geometry as unknown as adsk.core.Circle3D;
        return { kind: "circle", center: v3(circle.center!), radius: circle.radius };
    }
    const evaluator = edge.evaluator!;
    const [hasExtents, from, to] = evaluator.getParameterExtents();
    if (!hasExtents) throw new Error("This face has an edge that can't be read.");
    const at = (parameter: number): V3 => {
        const [ok, point] = evaluator.getPointAtParameter(parameter);
        if (!ok || !point) throw new Error("This face has an edge that can't be read.");
        return v3(point);
    };
    if (kind === "Line3D") return { kind: "line", start: at(from), end: at(to) };
    if (kind === "Arc3D") return { kind: "arc", start: at(from), mid: at((from + to) / 2), end: at(to) };

    const [ok, points] = evaluator.getStrokes(from, to, CURVE_TOLERANCE);
    if (!ok || !points) throw new Error("This face has a curve that can't be read.");
    return { kind: "points", points: Array.from(points, (p) => v3(p)) };
}

function readFace(face: adsk.fusion.BRepFace): FlatFace {
    const [ok, normal] = face.evaluator!.getNormalAtPoint(face.pointOnFace!);
    if (!ok || !normal) throw new Error("This face's direction can't be read.");
    const loops = [];
    for (const loop of membersOf(face.loops!)) {
        const edges: Edge3[] = [];
        for (const coEdge of membersOf(loop.coEdges!)) edges.push(readEdge(coEdge.edge!));
        loops.push({ outer: loop.isOuter, edges });
    }
    return flatten(v3(normal), loops);
}

function newItem(face: adsk.fusion.BRepFace): Item {
    const body = face.body!;
    const item: Item = {
        id: nextId++,
        face,
        token: tokenOf(face),
        component: body.parentComponent!.name,
        body: body.name,
        flat: null,
        error: "",
    };
    try {
        item.flat = readFace(face);
    } catch (e) {
        item.error = describe(e);
    }
    return item;
}

/** The design's unit, or millimeters if it is one the dialog doesn't offer. */
function designUnit(): Unit {
    const product = app.activeProduct as unknown as { fusionUnitsManager?: { distanceDisplayUnits?: unknown } } | null;
    // In the order of Fusion's DistanceUnits.
    const units: Unit[] = ["mm", "cm", "m", "in", "ft"];
    return units[Number(product?.fusionUnitsManager?.distanceDisplayUnits ?? 0)] ?? "mm";
}

// ---- Talking to the dialog page ----

function send(action: string, data: unknown): void {
    if (session?.browser.sendInfoToHTML(action, JSON.stringify(data)) === false) log(`the page didn't accept "${action}"`);
}

function sendFaces(): void {
    if (!session) return;
    send("faces", {
        unit: designUnit(),
        faces: session.items.map((i) => ({
            id: i.id,
            component: i.component,
            body: i.body,
            name: `${cleanName(i.component)}-${cleanName(i.body)}`,
            error: i.error,
            width: i.flat?.width ?? 0,
            height: i.flat?.height ?? 0,
            contours: i.flat ? toPreview(i.flat) : [],
        })),
    });
}

/** Fusion's docs only mention reading and writing files, so listing a folder may not be available. */
function listFolder(folder: string): string[] {
    const list = (fs as unknown as { readdirSync?: (path: string) => unknown[] }).readdirSync;
    return list ? list(folder).map(String) : [];
}

function sendFolder(): void {
    if (session) send("folder", { folder: session.folder, existing: session.existing });
}

/** Finds the DXF files that are already in the folder. */
function lookInFolder(current: Session): void {
    try {
        log("looking for existing files");
        current.existing = listFolder(current.folder).filter((f) => /\.dxf$/i.test(f));
        log(`found ${current.existing.length} DXF files`);
    } catch (e) {
        log(`can't list the folder: ${describe(e)}`);
    }
}

/** Makes the list match what is selected in the model, keeping the faces it already has. */
function syncFromSelection(): void {
    if (!session || session.isEditingSelection) return;
    const { selection, items } = session;
    const faces: adsk.fusion.BRepFace[] = [];
    for (let i = 0; i < selection.selectionCount; i++) {
        const entity = selection.selection(i)!.entity;
        if (kindOf(entity) === "BRepFace") faces.push(entity as unknown as adsk.fusion.BRepFace);
        else log(`skipped a selected "${kindOf(entity) || typeof entity}"`);
    }
    session.items = faces.map((face) => items.find((i) => i.face === face || (!!i.token && i.token === tokenOf(face))) ?? newItem(face));
    sendFaces();
}

function keepOnly(items: Item[]): void {
    if (!session) return;
    session.isEditingSelection = true;
    try {
        session.selection.clearSelection();
        for (const item of items) session.selection.addSelection(item.face);
    } finally {
        session.isEditingSelection = false;
    }
    syncFromSelection();
}

function chooseFolder(): void {
    const current = session;
    if (!current || current.isChoosingFolder) return;
    current.isChoosingFolder = true;
    try {
        log("opening the folder window");
        const dialog = ui.createFolderDialog()!;
        dialog.title = "Save DXF files to";
        if (current.folder) dialog.initialDirectory = current.folder;
        const result = dialog.showDialog();
        log(`folder window closed (${result})`);
        if (Number(result) !== DIALOG_OK) return;
        lastFolder = dialog.folder;
        current.folder = lastFolder;
        current.existing = []; // Looked up when exporting, as reading the folder may need permission.
        if (session === current) sendFolder();
    } finally {
        current.isChoosingFolder = false;
    }
}

function exportFiles(request: { unit: unknown; files: { id: number; name: string; replace: boolean; removedLines?: number[] }[] }): void {
    if (!session || !session.folder) return;
    const { unit, files } = request;
    if (!isUnit(unit)) throw new Error("Unknown unit.");

    // Nothing is replaced unless the page has shown a warning for that file.
    lookInFolder(session);
    const inFolder = new Set(session.existing.map((f) => f.toLowerCase()));
    const unexpected = files.filter((f) => !f.replace && inFolder.has(`${f.name.trim().toLowerCase()}.dxf`));
    if (unexpected.length) {
        sendFolder();
        send("confirm", { count: unexpected.length });
        return;
    }

    const used = new Set<string>();
    const saved: { id: number; file: string }[] = [];
    const failed: { id: number; message: string }[] = [];
    for (const { id, name, removedLines = [] } of files) {
        const item = session.items.find((i) => i.id === id);
        const trimmed = name.trim();
        try {
            if (!item?.flat) throw new Error(item?.error || "This face is no longer selected.");
            const problem = nameProblem(trimmed) || (used.has(trimmed.toLowerCase()) ? "Same name as another file" : "");
            if (problem) throw new Error(problem);
            const flat = withoutLines(item.flat, removedLines);
            if (!flat.contours.length) throw new Error("All lines of this face are removed.");
            used.add(trimmed.toLowerCase());
            log(`saving ${trimmed}.dxf`);
            fs.writeFileSync(`${session.folder.replace(/[\\/]+$/, "")}/${trimmed}.dxf`, toDxf(flat, unit));
            saved.push({ id, file: `${trimmed}.dxf` });
            session.existing.push(`${trimmed}.dxf`);
        } catch (e) {
            log(`could not save ${trimmed}.dxf: ${describe(e)}`);
            failed.push({ id, message: describe(e) });
        }
    }
    sendFolder();
    send("exported", { saved, failed });
}

/** Makes room for the page. The dialog only ever grows, so a size the user chose isn't undone. */
function fitDialog(height: number, has: number, width: number): void {
    if (!session || !(height > 0)) return;
    const { browser, items } = session;
    log(`the page needs ${height} px and has ${has} px`);
    try {
        // Not every Fusion version has these.
        const input = browser as unknown as { minimumHeight?: number; isVisible?: boolean };
        input.minimumHeight = height;
        if (has >= height) return;
        const command = session.command as unknown as { setDialogSize?: (width: number, height: number) => boolean };
        const done = command.setDialogSize?.(Math.max(DIALOG_WIDTH, Math.round(width) + 40), height + AROUND_PAGE);
        log(`asked Fusion for a taller dialog (${done})`);
        if (items.length || session.hasRelaidOut) return;
        // Hiding and showing the page makes Fusion lay out the dialog again. It may also reload
        // the page, so this is done once, and only while there are no names to lose.
        session.hasRelaidOut = true;
        input.isVisible = false;
        input.isVisible = true;
    } catch (e) {
        log(`the dialog couldn't be resized: ${describe(e)}`);
    }
}

function handleMessage(action: string, data: string): void {
    if (!session) return;
    const value = data ? JSON.parse(data) : {};
    switch (action) {
        case "ready":
            if (!session.isPageReady) log("dialog page connected");
            session.isPageReady = true;
            if (!session.folder && typeof value.folder === "string") session.folder = value.folder;
            syncFromSelection();
            sendFolder();
            break;
        case "size":
            fitDialog(Number(value.height), Number(value.has), Number(value.width));
            break;
        case "remove":
            keepOnly(session.items.filter((i) => i.id !== value.id));
            break;
        case "clear":
            keepOnly([]);
            break;
        case "chooseFolder":
            chooseFolder();
            break;
        case "export":
            exportFiles(value);
            break;
    }
}

// ---- Loading the dialog page ----

/**
 * The add-in's own folder. A relative path to the page should be enough, but on Windows Fusion
 * turns it into an address with backslashes, which doesn't load.
 *
 * What the scripts list offers differs between Fusion versions, so its members are looked up
 * when the add-in runs, and there are other places to look if it doesn't help.
 */
function findFolder(): string {
    interface ScriptInfo { folder?: string; isRunning?: boolean }
    interface ScriptList {
        itemsByName?(name: string): Iterable<ScriptInfo>;
        count?: number;
        item?(index: number): ScriptInfo | null;
    }
    const sources: [string, () => string][] = [
        ["the code's location", () => folderIn(new Error().stack ?? "", ADDIN_NAME)],
        ["the scripts list", () => {
            const list = app.scripts as unknown as ScriptList;
            const scripts: ScriptInfo[] = [];
            if (list.itemsByName) scripts.push(...list.itemsByName(ADDIN_NAME));
            else for (let i = 0; i < (list.count ?? 0); i++) scripts.push(list.item?.(i) ?? {});
            const found = scripts.filter((s) => folderIn(`${s.folder ?? ""}/`, ADDIN_NAME));
            return folderIn(`${(found.find((s) => s.isRunning) ?? found[0])?.folder ?? ""}/`, ADDIN_NAME);
        }],
        ["the icon folder", () => {
            const definition = ui.commandDefinitions!.itemById(COMMAND_ID) as unknown as { resourceFolder?: string };
            return folderIn(`${definition.resourceFolder ?? ""}/`, ADDIN_NAME);
        }],
    ];
    for (const [source, find] of sources) {
        try {
            const folder = find();
            if (folder) {
                log(`folder from ${source}: ${folder}`);
                return folder;
            }
            log(`no folder from ${source}`);
        } catch (e) {
            log(`no folder from ${source}: ${describe(e)}`);
        }
    }
    return "";
}

/**
 * Loads the dialog page. The browser input can only be created with a path, and on Windows it
 * can't load that path, so the real address is set afterwards.
 */
function loadPage(current: Session): void {
    const folder = findFolder();
    if (folder) current.browser.htmlFileURL = fileAddress(folder, PAGE);
    later(PAGE_TIMEOUT, () => {
        if (session !== current || current.isPageReady) return;
        // The page can't be heard, but it may still listen.
        log("the dialog page hasn't connected yet, sending it the faces anyway");
        syncFromSelection();
        sendFolder();
    });
}

// ---- Fusion events ----

/**
 * Sets up a new dialog. It gets its own handlers: Fusion doesn't call a handler object again
 * once a dialog it was attached to has closed.
 */
function openDialog(command: adsk.core.Command): void {
    command.isOKButtonVisible = false; // Export is a button on the page, so errors can be fixed in place.
    command.cancelButtonText = "Close";
    command.isExecutedWhenPreEmpted = false;
    command.setDialogInitialSize(DIALOG_WIDTH, DIALOG_HEIGHT);
    command.setDialogMinimumSize(460, 560);

    const n = ++dialogCount;
    const inputs = command.commandInputs!;
    const selection = inputs.addSelectionInput(`faces${n}`, "Faces", "Select the flat faces to cut")!;
    selection.addSelectionFilter("PlanarFaces");
    selection.setSelectionLimits(0, 0);
    const browser = inputs.addBrowserCommandInput(`files${n}`, "", PAGE, 480)!; // See loadPage.
    browser.isFullWidth = true;

    const current: Session = {
        command, selection, browser, items: [], folder: lastFolder, existing: [], handlers: [],
        isChoosingFolder: false, isEditingSelection: false, isPageReady: false, hasRelaidOut: false,
    };

    const onInputChanged = {
        notify: (_args: adsk.core.InputChangedEventArgs) =>
            guard(() => {
                if (session === current) syncFromSelection();
            }),
    };
    // The page's messages are handled after its event has returned, from a timer. Calling back into
    // the page or opening a window from inside an event can block Fusion, and every message after it.
    const onHtml = {
        notify: (args: adsk.core.HTMLEventArgs) =>
            guard(() => {
                if (args.action === "response") return;
                args.returnData = "OK";
                const { action, data } = args;
                later(0, () => {
                    if (session === current) handleMessage(action, data);
                });
            }),
    };
    const onDestroy = {
        notify: (_args: adsk.core.CommandEventArgs) =>
            guard(() => {
                log(`dialog ${n} closed`);
                if (session === current) session = null;
            }),
    };
    command.inputChanged!.add(onInputChanged);
    command.incomingFromHTML!.add(onHtml);
    command.destroy!.add(onDestroy);
    current.handlers.push(onInputChanged, onHtml, onDestroy);

    session = current;
    log(`dialog ${n} opened`);
    loadPage(current);
}

function removeUi(): void {
    ui.workspaces!.itemById(WORKSPACE_ID)?.toolbarPanels?.itemById(PANEL_ID)?.controls?.itemById(COMMAND_ID)?.deleteMe();
    ui.commandDefinitions!.itemById(COMMAND_ID)?.deleteMe();
}

/** True when Fusion starts the add-in by itself, rather than the user pressing Run. */
function isFusionStartup(context: string): boolean {
    try {
        return JSON.parse(context).IsApplicationStartup === true;
    } catch {
        return false;
    }
}

/** Called by Fusion when the add-in starts. */
export function run(context: string): void {
    startedAt = Date.now();
    log(`starting`);
    guard(() => {
        removeUi(); // In case an earlier run didn't stop cleanly.

        const definition = ui.commandDefinitions!.addButtonDefinition(
            COMMAND_ID, TITLE, "Saves each selected flat face as its own DXF file for laser cutting.", "resources")!;
        const onCreated = {
            notify: (args: adsk.core.CommandCreatedEventArgs) => guard(() => openDialog(args.command!)),
        };
        definition.commandCreated!.add(onCreated);
        createdHandler = onCreated;

        const panel = ui.workspaces!.itemById(WORKSPACE_ID)?.toolbarPanels?.itemById(PANEL_ID);
        if (!panel) throw new Error("The Utilities > Add-Ins panel wasn't found.");
        panel.controls!.addCommand(definition)!.isPromoted = true;
        log(`button added to Utilities > Add-Ins`);

        // Pressing Run opens the dialog right away, so it's clear that the add-in works.
        if (!isFusionStartup(context)) definition.execute();
    });
}

/** Called by Fusion when the add-in is stopped. */
export function stop(_context: string): void {
    log(`stopping`);
    guard(removeUi);
    // Fusion stops a script as soon as run() returns, which takes the button away again.
    if (Date.now() - startedAt < 500) {
        ui.messageBox(
            "Fusion ran this as a script, so it stopped right away.\n\n" +
            "In Scripts and Add-Ins, remove ExportFacesAsDxf from the list, then add its folder again so it's listed as an add-in.",
            TITLE);
    }
}
