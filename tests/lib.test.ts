// Run with: node --test "tests/*.test.ts"
import { test } from "node:test";
import assert from "node:assert/strict";
import { flatten, toPreview, withoutLines } from "../ExportFacesAsDxf/lib/geometry.ts";
import type { Edge3, V3 } from "../ExportFacesAsDxf/lib/geometry.ts";
import { toDxf } from "../ExportFacesAsDxf/lib/dxf.ts";
import { fileAddress, folderIn } from "../ExportFacesAsDxf/lib/paths.ts";
import { cleanName, nameProblem } from "../ExportFacesAsDxf/lib/names.ts";

const line = (start: V3, end: V3): Edge3 => ({ kind: "line", start, end });
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} is not ${b}`);

/** A w x h rectangle on the front (XZ) plane, edges shuffled and partly reversed. */
const frontRect = (w: number, h: number): Edge3[] => [
    line([0, 0, 0], [w, 0, 0]),
    line([0, 0, h], [w, 0, h]),
    line([0, 0, h], [0, 0, 0]),
    line([w, 0, 0], [w, 0, h]),
];

test("a front face with a hole keeps its size and isn't mirrored", () => {
    const f = flatten([0, -1, 0], [
        { outer: true, edges: frontRect(16, 8) },
        { outer: false, edges: [{ kind: "circle", center: [3, 0, 6], radius: 0.5 }] },
    ]);
    near(f.width, 16);
    near(f.height, 8);
    const hole = f.contours[0];
    assert.equal(hole.kind, "circle", "holes come first");
    if (hole.kind === "circle") {
        near(hole.x, 3); // Seen from the front, +X is to the right.
        near(hole.y, 6);
    }
});

test("the same rectangle seen from behind is flipped left to right", () => {
    const f = flatten([0, 1, 0], [
        { outer: true, edges: frontRect(16, 8) },
        { outer: false, edges: [{ kind: "circle", center: [3, 0, 6], radius: 0.5 }] },
    ]);
    const hole = f.contours[0];
    if (hole.kind === "circle") near(hole.x, 13);
});

test("a tall face stays upright", () => {
    const f = flatten([0, -1, 0], [{ outer: true, edges: frontRect(4, 20) }]);
    near(f.width, 4);
    near(f.height, 20);
});

test("a face turned within its plane is straightened", () => {
    const t = 0.3, c = Math.cos(t), s = Math.sin(t);
    const r = (x: number, y: number): V3 => [x * c - y * s, x * s + y * c, 5];
    const f = flatten([0, 0, 1], [{ outer: true, edges: [line(r(0, 0), r(10, 0)), line(r(10, 0), r(10, 4)), line(r(10, 4), r(0, 4)), line(r(0, 4), r(0, 0))] }]);
    near(f.width, 10);
    near(f.height, 4);
});

test("arcs become bulges and count towards the size", () => {
    // A slot: two straight sides and two half circles.
    const f = flatten([0, 0, 1], [{ outer: true, edges: [
        line([0, 0, 0], [6, 0, 0]),
        { kind: "arc", start: [6, 0, 0], mid: [7, 1, 0], end: [6, 2, 0] },
        line([0, 2, 0], [6, 2, 0]),
        { kind: "arc", start: [0, 0, 0], mid: [-1, 1, 0], end: [0, 2, 0] },
    ] }]);
    near(f.width, 8);
    near(f.height, 2);
    const [c] = f.contours;
    assert.equal(c.kind === "path" && c.vertices.filter((v) => Math.abs(Math.abs(v.bulge) - 1) < 1e-9).length, 2);
});

test("arcs over half a circle are split", () => {
    const a = Math.PI / 4, p = (t: number): V3 => [2 * Math.cos(t), 2 * Math.sin(t), 0];
    const f = flatten([0, 0, 1], [{ outer: true, edges: [{ kind: "arc", start: p(a), mid: p(Math.PI), end: p(-a) }, line(p(a), p(-a))] }]);
    const [c] = f.contours;
    assert.ok(c.kind === "path" && c.vertices.length === 3 && c.vertices.every((v) => Math.abs(v.bulge) <= 1));
    near(f.width, 2 + Math.SQRT2); // The flat side is vertical, at x = √2.
    near(f.height, 4);
});

test("an open outline is refused", () => {
    assert.throws(() => flatten([0, 0, 1], [{ outer: true, edges: [line([0, 0, 0], [1, 0, 0]), line([1, 0, 0], [1, 1, 0])] }]), /isn't closed/);
});

test("the unit changes coordinates and header, not the shape", () => {
    const f = flatten([0, -1, 0], [{ outer: true, edges: frontRect(2.54, 5.08) }]);
    const inch = toDxf(f, "in").split("\r\n"), mm = toDxf(f, "mm").split("\r\n");
    assert.equal(inch[inch.indexOf("$INSUNITS") + 2], "1");
    assert.equal(mm[mm.indexOf("$INSUNITS") + 2], "4");
    assert.equal(inch[inch.indexOf("$EXTMAX") + 4], "2.0");
    assert.equal(mm[mm.indexOf("$EXTMAX") + 4], "50.8");
});

test("removing lines leaves the others where they were, as open paths", () => {
    const f = flatten([0, -1, 0], [
        { outer: true, edges: frontRect(16, 8) },
        { outer: false, edges: [{ kind: "circle", center: [3, 0, 2], radius: 0.5 }] },
    ]);
    assert.deepEqual(toPreview(f).map((c) => [c.hole, c.lines.map((l) => l.line)]), [[true, [0]], [false, [1, 2, 3, 4]]]);
    assert.deepEqual(withoutLines(f, []), f);
    assert.deepEqual(withoutLines(f, [0]).contours, [f.contours[1]]);
    assert.deepEqual(withoutLines(f, [0, 1, 2, 3, 4]).contours, []);

    const ends = (removed: number[]) => withoutLines(f, removed).contours.map((c) =>
        c.kind === "path" ? [c.closed, ...c.vertices.map((v) => `${Math.round(v.x)},${Math.round(v.y)}`)] : "circle");
    const outline = f.contours[1];
    const corners = outline.kind === "path" ? outline.vertices.map((v) => `${Math.round(v.x)},${Math.round(v.y)}`) : [];
    const [a, b, c, d] = corners;
    assert.deepEqual(ends([1]), ["circle", [false, b, c, d, a]]);
    assert.deepEqual(ends([3]), ["circle", [false, d, a, b, c]], "one path, also across the first corner");
    assert.deepEqual(ends([1, 3]), ["circle", [false, b, c], [false, d, a]]);
    const open = toDxf(withoutLines(f, [1]), "mm").split("\r\n");
    const at = open.indexOf("AcDbPolyline");
    assert.deepEqual(open.slice(at + 1, at + 5), ["90", "4", "70", "0"], "the polyline isn't closed");
});

test("a curve is one line, however many points it has", () => {
    const arc: Edge3 = { kind: "arc", start: [0, 0, 0], mid: [2, -1, 0], end: [4, 0, 0] };
    const curve: Edge3 = { kind: "points", points: Array.from({ length: 21 }, (_, i): V3 => [4 - i / 5, 3 + Math.sin((i / 20) * Math.PI), 0]) };
    const f = flatten([0, 0, 1], [{ outer: true, edges: [arc, line([4, 0, 0], [4, 3, 0]), curve, line([0, 3, 0], [0, 0, 0])] }]);
    const [c] = toPreview(f);
    assert.equal(c.lines.length, 4);
    for (const { line: number } of c.lines) {
        const [rest] = withoutLines(f, [number]).contours;
        assert.ok(rest.kind === "path" && !rest.closed && !rest.vertices.slice(0, -1).some((v) => v.line === number));
    }
    const [only] = withoutLines(f, [1, 2, 3]).contours;
    assert.ok(only.kind === "path" && only.vertices.length === 2 && only.vertices[0].bulge !== 0, "the arc stays an arc");
});

test("preview paths are closed, single lines are not", () => {
    const [c] = toPreview(flatten([0, -1, 0], [{ outer: true, edges: frontRect(2, 1) }]));
    assert.match(c.path, /^M[^M]*Z$/);
    for (const { path } of c.lines) assert.match(path, /^M[^MLZ]*L[^MLZ]*$/);
});

test("file names", () => {
    assert.equal(cleanName("Box: 3/4\""), "Box_ 3_4_");
    assert.equal(nameProblem("Bracket-Body1"), "");
    assert.notEqual(nameProblem(" "), "");
    assert.notEqual(nameProblem("a/b"), "");
    assert.notEqual(nameProblem("CON"), "");
});

test("the add-in folder is found in paths, addresses and stack traces", () => {
    const win = "C:/Users/me/Downloads/Fusion 360/ExportFacesAsDxf/ExportFacesAsDxf";
    const find = (text: string) => folderIn(text, "ExportFacesAsDxf");
    assert.equal(find("C:\\Users\\me\\Downloads\\Fusion 360\\ExportFacesAsDxf\\ExportFacesAsDxf/"), win);
    assert.equal(find("file:///C:/%5CUsers%5Cme%5CDownloads%5CFusion%20360%5CExportFacesAsDxf%5CExportFacesAsDxf%5Cui%5Cdialog.html"), win);
    assert.equal(find(`Error\n    at findFolder (${win}/ExportFacesAsDxf.ts:280:40)\n    at notify (x)`), win);
    assert.equal(find("Error\n    at findFolder (file:///C:/Users/me/Downloads/Fusion%20360/ExportFacesAsDxf/ExportFacesAsDxf/ExportFacesAsDxf.ts:280:40)"), win);
    assert.equal(find("at f (file:///Users/m/My%20Apps/ExportFacesAsDxf/ExportFacesAsDxf.ts:1:1)"), "/Users/m/My Apps/ExportFacesAsDxf");
    assert.equal(find("ui/dialog.html"), "");
    assert.equal(fileAddress(win, "ui/dialog.html"), "file:///C:/Users/me/Downloads/Fusion%20360/ExportFacesAsDxf/ExportFacesAsDxf/ui/dialog.html");
});
