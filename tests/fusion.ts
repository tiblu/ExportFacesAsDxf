/**
 * A small simulation of the parts of Fusion that the add-in uses, so it can be tested without
 * Fusion. It copies behavior seen in the real program, also where that differs from the docs:
 * - API classes and enums don't exist at run time; objects only have an objectType.
 * - A browser input can't be created with an address, only with a path.
 * - Handlers that were attached to a dialog are never called again once that dialog has closed.
 */

type Point = [number, number, number];
type Handler = { notify(args: unknown): void };

const xyz = ([x, y, z]: Point) => ({ x, y, z });

// ---- Faces. All of them lie on the front (XZ) plane. Lengths are in cm, as in Fusion. ----

/** An edge whose shape is given by a function of 0..1. */
const edge = (type: string, at: (t: number) => Point, extra = {}) => ({
    edge: {
        geometry: { objectType: `adsk::core::${type}`, ...extra },
        evaluator: {
            getParameterExtents: () => [true, 0, 1],
            getPointAtParameter: (t: number) => [true, xyz(at(t))],
            getStrokes: () => [true, Array.from({ length: 41 }, (_, i) => xyz(at(i / 40)))],
        },
    },
});

const line = (a: Point, b: Point) => edge("Line3D", (t) => a.map((v, i) => v + (b[i] - v) * t) as Point);

/** Half a circle, starting at angle `from` and going counterclockwise as seen from the front. */
const halfCircle = (x: number, z: number, radius: number, from: number) =>
    edge("Arc3D", (t) => [x + radius * Math.cos(from + Math.PI * t), 0, z + radius * Math.sin(from + Math.PI * t)]);

const outline = (...coEdges: unknown[]) => ({ isOuter: true, coEdges });
const opening = (...coEdges: unknown[]) => ({ isOuter: false, coEdges });

const rectangle = (w: number, h: number) =>
    outline(line([0, 0, 0], [w, 0, 0]), line([w, 0, 0], [w, 0, h]), line([0, 0, h], [w, 0, h]), line([0, 0, 0], [0, 0, h]));
const circle = (x: number, z: number, radius: number) =>
    opening(edge("Circle3D", () => [x + radius, 0, z], { center: xyz([x, 0, z]), radius }));
const slot = opening(
    line([2, 0, 1], [4, 0, 1]), halfCircle(4, 1.5, 0.5, -Math.PI / 2),
    line([4, 0, 2], [2, 0, 2]), halfCircle(2, 1.5, 0.5, Math.PI / 2));
const ellipse = opening(edge("NurbsCurve3D", (t) => [11 + 3 * Math.cos(2 * Math.PI * t), 0, 3 + Math.sin(2 * Math.PI * t)]));

const face = (component: string, body: string, ...loops: unknown[]) => ({
    objectType: "adsk::fusion::BRepFace",
    body: { name: body, parentComponent: { name: component } },
    pointOnFace: xyz([0, 0, 0]),
    evaluator: { getNormalAtPoint: () => [true, xyz([0, -1, 0])] },
    loops,
});
export type Face = ReturnType<typeof face>;

export const faces = {
    /** 160 x 80 mm with a round hole, a slot and an ellipse. */
    front: face("Enclosure", "Front", rectangle(16, 8), circle(3, 6, 0.8), slot, ellipse),
    /** 70 x 50 mm with a round hole. */
    bracket: face("Bracket", "Body1", rectangle(7, 5), circle(2, 2, 0.4)),
    /** 70 x 45 mm, on the same body as `bracket`. */
    bracketSide: face("Bracket", "Body1", rectangle(7, 4.5)),
    /** Can't be exported. */
    open: face("Bad", "Open", outline(line([0, 0, 0], [1, 0, 0]), line([1, 0, 0], [1, 0, 1]))),
};

// ---- The program ----

const deadHandlers = new WeakSet<Handler>();

class FusionEvent {
    handlers: Handler[] = [];
    add(handler: Handler) {
        if (!deadHandlers.has(handler)) this.handlers.push(handler);
        return true;
    }
    fire(args: unknown) {
        for (const handler of [...this.handlers]) handler.notify(args);
    }
}

/** An open command dialog, with the add-in's page in it. */
class Dialog {
    selected: Face[] = [];
    /** What the add-in sent to the page. */
    sent: { action: string; data: any }[] = [];
    /** The size the add-in asked for after opening. */
    size: [number, number] | null = null;
    inputChanged = new FusionEvent();
    incomingFromHTML = new FusionEvent();
    destroy = new FusionEvent();
    selection = this.createSelection();
    browser = this.createBrowser();

    /** The user clicks faces in the model. */
    select(...picked: Face[]) {
        for (const f of picked) this.selection.addSelection(f);
    }

    /** The page calls adsk.fusionSendData(). */
    page(action: string, data: unknown = {}) {
        this.incomingFromHTML.fire({ action, data: JSON.stringify(data), returnData: "" });
    }

    /** The last data the page got for an action. */
    last(action: string) {
        return this.sent.filter((s) => s.action === action).at(-1)?.data;
    }

    close() {
        this.destroy.fire({});
        for (const event of [this.inputChanged, this.incomingFromHTML, this.destroy]) {
            for (const handler of event.handlers) deadHandlers.add(handler);
            event.handlers = [];
        }
    }

    command() {
        const { inputChanged, incomingFromHTML, destroy, selection, browser } = this;
        return {
            inputChanged, incomingFromHTML, destroy,
            setDialogInitialSize: () => true,
            setDialogMinimumSize: () => true,
            setDialogSize: (width: number, height: number) => {
                this.size = [width, height];
                return true;
            },
            commandInputs: {
                addSelectionInput: () => selection,
                addBrowserCommandInput: (_id: string, _name: string, path: string) => {
                    if (path.includes(":")) throw new Error(`Invalid path (${path}), colon (:) not allowed in the path.`);
                    browser.htmlFileURL = path;
                    return browser;
                },
            },
        };
    }

    private createSelection() {
        const dialog = this;
        return {
            addSelectionFilter: () => true,
            setSelectionLimits: () => true,
            get selectionCount() {
                return dialog.selected.length;
            },
            selection: (i: number) => ({ entity: dialog.selected[i] }),
            clearSelection() {
                dialog.selected = [];
                dialog.inputChanged.fire({});
            },
            addSelection(f: Face) {
                dialog.selected.push(f);
                dialog.inputChanged.fire({});
            },
        };
    }

    private createBrowser() {
        return {
            htmlFileURL: "",
            minimumHeight: 0,
            sendInfoToHTML: (action: string, data: string) => {
                this.sent.push({ action, data: JSON.parse(data) });
                return true;
            },
        };
    }
}

const start = () => ({
    /** The design's unit: 0 mm, 1 cm, 2 m, 3 in, 4 ft, 5 yd. */
    displayUnit: 0,
    /** What the user does in the folder window: picks this folder, or cancels if it's "". */
    folder: "",
    /** Called while the folder window is open. */
    whileChoosing: () => {},
    foldersAsked: 0,
    log: [] as string[],
    messages: [] as string[],
    button: null as { commandCreated: FusionEvent } | null,
    isButtonInToolbar: false,
    dialog: null as Dialog | null,
});

/** The state of the simulated program. */
export let fusion = start();
export function restartFusion() {
    fusion = start();
    return fusion;
}

/** The user clicks the toolbar button. */
export function openDialog(): Dialog {
    if (!fusion.button) throw new Error("There is no button.");
    const dialog = new Dialog();
    fusion.dialog = dialog;
    fusion.button.commandCreated.fire({ command: dialog.command() });
    return dialog;
}

const createButton = () => ({
    commandCreated: new FusionEvent(),
    execute: () => !!openDialog(),
    deleteMe() {
        fusion.button = null;
        return true;
    },
});

const toolbarControls = {
    itemById: () => (fusion.isButtonInToolbar ? { deleteMe: () => !(fusion.isButtonInToolbar = false) } : null),
    addCommand() {
        fusion.isButtonInToolbar = true;
        return { isPromoted: false };
    },
};

const application = {
    scripts: { count: 0, item: () => null },
    activeProduct: {
        fusionUnitsManager: {
            get distanceDisplayUnits() {
                return fusion.displayUnit;
            },
        },
    },
    userInterface: {
        messageBox: (text: string) => fusion.messages.push(text),
        createFolderDialog: () => ({
            folder: fusion.folder,
            showDialog() {
                fusion.foldersAsked++;
                fusion.whileChoosing();
                return fusion.folder ? 0 : 1;
            },
        }),
        commandDefinitions: {
            itemById: () => fusion.button,
            addButtonDefinition: () => (fusion.button = createButton()),
        },
        workspaces: { itemById: () => ({ toolbarPanels: { itemById: () => ({ controls: toolbarControls }) } }) },
    },
};

export const adsk = {
    core: { Application: { get: () => application, log: (text: string) => fusion.log.push(text) } },
    fusion: {},
};
