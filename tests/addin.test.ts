// Runs the whole add-in in a simulated Fusion (see fusion.ts).
// Run with: node --test "tests/*.test.ts"
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { faces, openDialog, restartFusion } from "./fusion.ts";

// Fusion finds its own API and adds .ts to imports by itself; Node has to be told.
registerHooks({
    resolve(specifier, context, next) {
        if (specifier === "@adsk/fusion") return next(new URL("./fusion.ts", import.meta.url).href, context);
        if (/^\.\.?\/.*\/\w+$/.test(specifier)) return next(`${specifier}.ts`, context);
        return next(specifier, context);
    },
});

const ADDIN = new URL("../ExportFacesAsDxf/ExportFacesAsDxf.ts", import.meta.url).href;
let loads = 0;

/** Starts the add-in in a fresh Fusion, with time under the test's control. */
async function start(t: TestContext, context = '{"IsApplicationStartup":true}') {
    const fusion = restartFusion();
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const addin = await import(`${ADDIN}?${++loads}`); // A new copy each time, as after Stop and Run.
    addin.run(context);
    return { fusion, addin, wait: (ms: number) => t.mock.timers.tick(ms) };
}

/** Starts the add-in and opens a dialog with a page that has connected. */
async function startWithDialog(t: TestContext) {
    const started = await start(t);
    const open = () => {
        const dialog = openDialog();
        /** Sends a message from the page and lets the add-in handle it. */
        const page = (action: string, data?: unknown) => {
            dialog.page(action, data);
            started.wait(1);
        };
        page("ready", { folder: "" });
        return { dialog, page };
    };
    return { ...started, open, ...open() };
}

function temporaryFolder(t: TestContext): string {
    const folder = mkdtempSync(join(tmpdir(), "export-faces-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    return folder;
}

const count = (text: string, part: string) => text.split(part).length - 1;

test("Run adds the button and opens the dialog, Stop removes the button", async (t) => {
    const { fusion, addin, wait } = await start(t, "");
    assert.ok(fusion.button && fusion.isButtonInToolbar);
    assert.ok(fusion.dialog, "the dialog opens");
    wait(1000);
    addin.stop("");
    assert.ok(!fusion.button && !fusion.isButtonInToolbar);
    assert.deepEqual(fusion.messages, []);
});

test("the dialog doesn't open when Fusion starts the add-in by itself", async (t) => {
    const { fusion } = await start(t);
    assert.ok(fusion.button);
    assert.equal(fusion.dialog, null);
});

test("the user is told when Fusion runs the add-in as a script", async (t) => {
    const { fusion, addin } = await start(t, "");
    addin.stop("");
    assert.match(fusion.messages[0], /as a script/);
});

test("the page is loaded from its full address", async (t) => {
    const { dialog } = await startWithDialog(t);
    assert.equal(dialog.browser.htmlFileURL, new URL("../ExportFacesAsDxf/ui/dialog.html", import.meta.url).href);
});

test("a page that never connects still gets the faces", async (t) => {
    const { wait } = await start(t);
    const dialog = openDialog();
    dialog.selected = [faces.front];
    wait(2000);
    assert.equal(dialog.sent.length, 0);
    wait(2000);
    assert.equal(dialog.last("faces").faces.length, 1);
    assert.ok(dialog.last("folder"));
});

test("selected faces are listed with a name, size and preview", async (t) => {
    const { dialog } = await startWithDialog(t);
    assert.deepEqual(dialog.last("faces").faces, []);
    dialog.select(faces.front, faces.bracket, faces.open);
    const [front, bracket, open] = dialog.last("faces").faces;
    assert.equal(front.name, "Enclosure-Front");
    assert.ok(Math.abs(front.width - 16) < 1e-6 && Math.abs(front.height - 8) < 1e-6);
    assert.deepEqual(front.contours.map((c: any) => [c.hole, c.lines.length]), [[true, 1], [true, 4], [true, 1], [false, 4]]);
    assert.equal(bracket.name, "Bracket-Body1");
    assert.match(open.error, /isn't closed/);
    assert.deepEqual(open.contours, []);
});

test("removing a face keeps the others as they were", async (t) => {
    const { dialog, page } = await startWithDialog(t);
    dialog.select(faces.front, faces.bracket, faces.bracketSide);
    const ids = dialog.last("faces").faces.map((f: { id: number }) => f.id);
    page("remove", { id: ids[1] });
    assert.deepEqual(dialog.last("faces").faces.map((f: { id: number }) => f.id), [ids[0], ids[2]]);
    assert.deepEqual(dialog.selected, [faces.front, faces.bracketSide]);
    page("clear");
    assert.deepEqual(dialog.selected, []);
});

test("the unit is the design's, or mm if the dialog doesn't offer it", async (t) => {
    const { fusion, dialog, page } = await startWithDialog(t);
    for (const [displayUnit, unit] of ["mm", "cm", "m", "in", "ft", "mm"].entries()) {
        fusion.displayUnit = displayUnit;
        page("ready");
        assert.equal(dialog.last("faces").unit, unit);
    }
});

test("the dialog grows when the page needs room, and never shrinks", async (t) => {
    const { dialog, page } = await startWithDialog(t);
    page("size", { height: 500, has: 500, width: 700 });
    assert.equal(dialog.size, null);
    page("size", { height: 900, has: 57, width: 380 });
    assert.ok(dialog.size && dialog.size[0] >= 380 && dialog.size[1] > 900);
    assert.equal(dialog.browser.minimumHeight, 900);
});

test("messages from the page are handled after its event has returned", async (t) => {
    const { fusion, dialog, wait } = await startWithDialog(t);
    dialog.page("chooseFolder");
    assert.equal(fusion.foldersAsked, 0);
    wait(1);
    assert.equal(fusion.foldersAsked, 1);
});

test("choosing a folder opens one window, doesn't read the folder, and can be cancelled", async (t) => {
    const { fusion, dialog, page } = await startWithDialog(t);
    fusion.folder = temporaryFolder(t);
    writeFileSync(join(fusion.folder, "old.dxf"), "");
    fusion.whileChoosing = () => page("chooseFolder"); // An impatient second click.
    page("chooseFolder");
    assert.equal(fusion.foldersAsked, 1);
    assert.deepEqual(dialog.last("folder"), { folder: fusion.folder, existing: [] });

    const chosen = fusion.folder;
    fusion.folder = "";
    page("chooseFolder");
    page("ready");
    assert.equal(dialog.last("folder").folder, chosen);
});

test("each face is saved as its own DXF, in the chosen unit", async (t) => {
    const { fusion, dialog, page } = await startWithDialog(t);
    const folder = (fusion.folder = temporaryFolder(t));
    page("chooseFolder");
    dialog.select(faces.front, faces.bracket);
    const [front, bracket] = dialog.last("faces").faces;
    for (const unit of ["mm", "in"]) {
        page("export", { unit, files: [{ id: front.id, name: `front ${unit}` }, { id: bracket.id, name: `bracket ${unit}` }] });
        assert.equal(dialog.last("exported").saved.length, 2);
        assert.deepEqual(dialog.last("exported").failed, []);
    }
    assert.deepEqual(readdirSync(folder).sort(), ["bracket in.dxf", "bracket mm.dxf", "front in.dxf", "front mm.dxf"]);

    const mm = readFileSync(join(folder, "front mm.dxf"), "utf8");
    assert.equal(count(mm, "\r\nCIRCLE\r\n"), 1);
    assert.equal(count(mm, "\r\nLWPOLYLINE\r\n"), 3, "the outline, the slot and the ellipse");
    const sizeOf = (dxf: string) => dxf.match(/\$EXTMAX\r\n10\r\n(.*)\r\n20\r\n(.*)\r\n/)!.slice(1).map(Number);
    const near = (a: number[], b: number[]) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-4, `${a} is not ${b}`));
    near(sizeOf(mm), [160, 80]);
    near(sizeOf(readFileSync(join(folder, "front in.dxf"), "utf8")), [160 / 25.4, 80 / 25.4]);
});

test("lines removed in the preview are left out of that file only", async (t) => {
    const { fusion, dialog, page } = await startWithDialog(t);
    const folder = (fusion.folder = temporaryFolder(t));
    page("chooseFolder");
    dialog.select(faces.front, faces.bracket, faces.bracketSide);
    const [front, bracket, side] = dialog.last("faces").faces;
    const numbers = (contour: any) => contour.lines.map((l: any) => l.line);
    const [circle, slot, , outline] = front.contours.map(numbers);
    page("export", { unit: "mm", files: [
        { id: front.id, name: "front", removedLines: [...circle, ...slot, outline[0], outline[2]] },
        { id: bracket.id, name: "bracket", removedLines: [] },
        { id: side.id, name: "side", removedLines: side.contours.flatMap(numbers) },
    ] });
    const entities = (name: string) => {
        const dxf = readFileSync(join(folder, name), "utf8");
        const closed = [...dxf.matchAll(/AcDbPolyline\r\n90\r\n\d+\r\n70\r\n(\d)/g)].map((m) => Number(m[1]));
        return [count(dxf, "\r\nCIRCLE\r\n"), closed];
    };
    assert.deepEqual(entities("front.dxf"), [0, [1, 0, 0]], "the ellipse and two separate sides");
    assert.deepEqual(entities("bracket.dxf"), [1, [1]]);
    assert.deepEqual(dialog.last("exported").failed, [{ id: side.id, message: "All lines of this face are removed." }]);
    assert.deepEqual(readdirSync(folder).sort(), ["bracket.dxf", "front.dxf"], "no empty file");
});

test("an existing file is only replaced after a warning", async (t) => {
    const { fusion, dialog, page } = await startWithDialog(t);
    fusion.folder = temporaryFolder(t);
    const file = join(fusion.folder, "Part.dxf");
    writeFileSync(file, "old");
    page("chooseFolder");
    dialog.select(faces.bracket);
    const { id } = dialog.last("faces").faces[0];

    page("export", { unit: "mm", files: [{ id, name: "part", replace: false }] });
    assert.equal(dialog.last("confirm").count, 1);
    assert.deepEqual(dialog.last("folder").existing, ["Part.dxf"]);
    assert.equal(dialog.last("exported"), undefined);
    assert.equal(readFileSync(file, "utf8"), "old");

    page("export", { unit: "mm", files: [{ id, name: "Part", replace: true }] });
    assert.equal(dialog.last("exported").saved.length, 1);
    assert.match(readFileSync(file, "utf8"), /LWPOLYLINE/);
});

test("a file that can't be saved is reported and doesn't stop the others", async (t) => {
    const { fusion, dialog, page } = await startWithDialog(t);
    const folder = (fusion.folder = temporaryFolder(t));
    page("chooseFolder");
    dialog.select(faces.front, faces.bracket, faces.bracketSide, faces.open);
    const [a, b, c, d] = dialog.last("faces").faces.map((f: { id: number }) => f.id);
    page("export", { unit: "mm", files: [{ id: a, name: "a/b" }, { id: b, name: "same" }, { id: c, name: "SAME" }, { id: d, name: "open" }] });
    assert.deepEqual(dialog.last("exported").saved, [{ id: b, file: "same.dxf" }]);
    assert.deepEqual(dialog.last("exported").failed.map((f: { id: number }) => f.id), [a, c, d]);
    assert.deepEqual(readdirSync(folder), ["same.dxf"]);

    fusion.folder = join(folder, "missing");
    page("chooseFolder");
    page("export", { unit: "mm", files: [{ id: a, name: "a" }] });
    assert.equal(dialog.last("exported").failed.length, 1);
    assert.deepEqual(fusion.messages, []);
});

test("everything works again after closing and reopening the dialog", async (t) => {
    const { fusion, open, dialog, page } = await startWithDialog(t);
    const folder = (fusion.folder = temporaryFolder(t));
    page("chooseFolder");
    dialog.close();
    for (const name of ["second", "third"]) {
        const again = open();
        assert.equal(again.dialog.last("folder")?.folder, folder, "the folder is remembered");
        again.dialog.select(faces.front);
        const [front] = again.dialog.last("faces").faces;
        assert.match(front.contours[0].path, /^M/);
        again.page("chooseFolder");
        again.page("export", { unit: "mm", files: [{ id: front.id, name }] });
        assert.equal(again.dialog.last("exported").saved.length, 1);
        again.dialog.close();
    }
    assert.deepEqual(readdirSync(folder), ["second.dxf", "third.dxf"]);
});
