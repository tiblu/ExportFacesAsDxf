/**
 * Turns the boundary of a planar face into flat contours.
 * No Fusion API in here, so it can be tested outside Fusion. All lengths are in cm,
 * which is what the Fusion API always uses internally.
 */

export type V3 = [number, number, number];
export type V2 = [number, number];

/** One boundary edge in model space. */
export type Edge3 =
    | { kind: "line"; start: V3; end: V3 }
    | { kind: "arc"; start: V3; mid: V3; end: V3 }
    | { kind: "circle"; center: V3; radius: number }
    | { kind: "points"; points: V3[] };

export interface Loop3 {
    outer: boolean;
    edges: Edge3[];
}

/** A polyline vertex. The bulge describes the arc to the next vertex, as in DXF; 0 is straight. */
export interface Vertex {
    x: number;
    y: number;
    bulge: number;
    /** The line that goes from here to the next vertex. A curve has many vertices with the same number. */
    line: number;
}

/**
 * A hole or the outline. Its lines are the edges of the face, numbered throughout the face.
 * It's closed, unless lines were removed from it.
 */
export type Contour =
    | { kind: "circle"; hole: boolean; x: number; y: number; radius: number; line: number }
    | { kind: "path"; hole: boolean; closed: boolean; vertices: Vertex[] };
type Path = Extract<Contour, { kind: "path" }>;

export interface FlatFace {
    /** Inner contours first, so holes are cut before the part comes loose. */
    contours: Contour[];
    width: number;
    height: number;
}

/** The largest gap between two edges that still counts as connected: 0.01 mm. */
const MAX_GAP = 0.001;

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => scale(a, 1 / Math.sqrt(dot(a, a)));
const dist = (a: V2, b: V2) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/**
 * Picks the drawing's X and Y directions: seen from outside the body (never mirrored),
 * lined up with the longest straight outer edge, and as upright as possible.
 */
function drawingAxes(normal: V3, loops: Loop3[]): { x: V3; y: V3 } {
    const n = unit(normal);
    const up: V3 = Math.abs(n[2]) > 0.9 ? [0, 1, 0] : [0, 0, 1];

    let longest = 0;
    let along: V3 | null = null;
    for (const loop of loops) {
        if (!loop.outer) continue;
        for (const e of loop.edges) {
            if (e.kind !== "line") continue;
            const d = sub(e.end, e.start);
            const length = Math.sqrt(dot(d, d));
            if (length > longest + 1e-9) {
                longest = length;
                along = d;
            }
        }
    }

    if (!along) {
        const y = unit(sub(up, scale(n, dot(up, n))));
        return { x: cross(y, n), y };
    }

    const a = unit(sub(along, scale(n, dot(along, n))));
    const b = cross(n, a);
    let y = a;
    for (const candidate of [scale(a, -1), b, scale(b, -1)]) {
        if (dot(candidate, up) > dot(y, up) + 1e-9) y = candidate;
    }
    return { x: cross(y, n), y };
}

type Piece = { kind: "arc"; start: V2; mid: V2; end: V2 } | { kind: "points"; points: V2[] };

const startOf = (p: Piece) => (p.kind === "arc" ? p.start : p.points[0]);
const endOf = (p: Piece) => (p.kind === "arc" ? p.end : p.points[p.points.length - 1]);
const reversed = (p: Piece): Piece =>
    p.kind === "arc"
        ? { kind: "arc", start: p.end, mid: p.mid, end: p.start }
        : { kind: "points", points: [...p.points].reverse() };

/** Puts the pieces in order, end to start, so they form one closed path. */
function chain(pieces: Piece[]): Piece[] {
    const left = [...pieces];
    const path = [left.shift()!];
    while (left.length) {
        const tail = endOf(path[path.length - 1]);
        let best = 0;
        let flip = false;
        let gap = Infinity;
        left.forEach((p, i) => {
            const s = dist(tail, startOf(p));
            const e = dist(tail, endOf(p));
            if (Math.min(s, e) < gap) {
                gap = Math.min(s, e);
                best = i;
                flip = e < s;
            }
        });
        if (gap > MAX_GAP) throw new Error("The outline of this face isn't closed.");
        const [next] = left.splice(best, 1);
        path.push(flip ? reversed(next) : next);
    }
    if (dist(endOf(path[path.length - 1]), startOf(path[0])) > MAX_GAP) {
        throw new Error("The outline of this face isn't closed.");
    }
    return path;
}

/** Numbers the pieces as lines, starting with `line`. */
function toVertices(path: Piece[], line: number): Vertex[] {
    const out: Vertex[] = [];
    path.forEach((p, i) => {
        const put = (x: number, y: number, bulge: number) => out.push({ x, y, bulge, line: line + i });
        if (p.kind === "points") {
            // The last point is the first point of the next piece.
            for (const [x, y] of p.points.slice(0, -1)) put(x, y, 0);
            return;
        }
        const [sx, sy] = p.start;
        const [ex, ey] = p.end;
        const chord = dist(p.start, p.end);
        if (chord < 1e-9) throw new Error("This face has an arc that can't be converted.");
        const height = ((p.mid[0] - (sx + ex) / 2) * (ey - sy) - (p.mid[1] - (sy + ey) / 2) * (ex - sx)) / chord;
        const bulge = (2 * height) / chord;
        if (Math.abs(bulge) <= 1) {
            put(sx, sy, bulge);
        } else {
            // More than half a circle: split it, because some readers draw large bulges badly.
            const half = (Math.sqrt(1 + bulge * bulge) - 1) / bulge;
            put(sx, sy, half);
            put(p.mid[0], p.mid[1], half);
        }
    });
    return out;
}

function arcOf(a: Vertex, b: Vertex) {
    const k = (1 - a.bulge * a.bulge) / (4 * a.bulge);
    const cx = (a.x + b.x) / 2 - (b.y - a.y) * k;
    const cy = (a.y + b.y) / 2 + (b.x - a.x) * k;
    return { cx, cy, r: Math.hypot(a.x - cx, a.y - cy) };
}

/** Every point that can be the leftmost, rightmost, top or bottom of a contour. */
function extremes(c: Contour): V2[] {
    if (c.kind === "circle") return [[c.x - c.radius, c.y - c.radius], [c.x + c.radius, c.y + c.radius]];
    const out: V2[] = [];
    c.vertices.forEach((a, i) => {
        out.push([a.x, a.y]);
        if (!a.bulge) return;
        const { cx, cy, r } = arcOf(a, c.vertices[(i + 1) % c.vertices.length]);
        const from = Math.atan2(a.y - cy, a.x - cx);
        const sweep = 4 * Math.atan(a.bulge);
        for (let q = 0; q < 4; q++) {
            const full = 2 * Math.PI;
            const turn = sweep > 0 ? (((q * Math.PI) / 2 - from) % full + full) % full : ((from - (q * Math.PI) / 2) % full + full) % full;
            if (turn < Math.abs(sweep)) out.push([cx + [r, 0, -r, 0][q], cy + [0, r, 0, -r][q]]);
        }
    });
    return out;
}

/** Flattens a face and moves it so its lower left corner is at 0,0. */
export function flatten(normal: V3, loops: Loop3[]): FlatFace {
    const { x, y } = drawingAxes(normal, loops);
    const flat = (p: V3): V2 => [dot(p, x), dot(p, y)];

    const sorted = [...loops].sort((a, b) => Number(a.outer) - Number(b.outer));
    let lines = 0;
    const contours = sorted.map((loop): Contour => {
        const hole = !loop.outer;
        const line = lines;
        lines += loop.edges.length;
        const [only] = loop.edges;
        if (!only) throw new Error("This face has an empty outline.");
        if (loop.edges.length === 1 && only.kind === "circle") {
            const [cx, cy] = flat(only.center);
            return { kind: "circle", hole, x: cx, y: cy, radius: only.radius, line };
        }
        const pieces = loop.edges.map((e): Piece => {
            if (e.kind === "line") return { kind: "points", points: [flat(e.start), flat(e.end)] };
            if (e.kind === "arc") return { kind: "arc", start: flat(e.start), mid: flat(e.mid), end: flat(e.end) };
            if (e.kind === "points" && e.points.length > 1) return { kind: "points", points: e.points.map(flat) };
            throw new Error("This face has an edge that can't be converted.");
        });
        return { kind: "path", hole, closed: true, vertices: toVertices(chain(pieces), line) };
    });

    const all = contours.flatMap(extremes);
    if (!all.length) throw new Error("This face has no outline.");
    const minX = all.reduce((m, p) => Math.min(m, p[0]), Infinity);
    const minY = all.reduce((m, p) => Math.min(m, p[1]), Infinity);
    const maxX = all.reduce((m, p) => Math.max(m, p[0]), -Infinity);
    const maxY = all.reduce((m, p) => Math.max(m, p[1]), -Infinity);
    for (const c of contours) {
        for (const p of c.kind === "circle" ? [c] : c.vertices) {
            p.x -= minX;
            p.y -= minY;
        }
    }
    return { contours, width: maxX - minX, height: maxY - minY };
}

/** The parts of a closed path that are left when only some of its lines are kept. */
function partsOf(path: Path, keeps: (line: number) => boolean): Path[] {
    const { vertices } = path;
    const n = vertices.length;
    const kept = vertices.map((v) => keeps(v.line));
    if (!kept.includes(false)) return [path];
    const parts: Path[] = [];
    for (let i = 0; i < n; i++) {
        if (!kept[i] || kept[(i + n - 1) % n]) continue; // A part starts after a gap.
        const part: Vertex[] = [];
        let end = i;
        for (; kept[end % n]; end++) part.push(vertices[end % n]);
        part.push({ ...vertices[end % n], bulge: 0 });
        parts.push({ ...path, closed: false, vertices: part });
    }
    return parts;
}

/** The face without some of its lines. Everything else stays where it was. */
export function withoutLines(face: FlatFace, removed: number[]): FlatFace {
    const gone = new Set(removed);
    const contours = face.contours.flatMap((c): Contour[] =>
        c.kind === "circle" ? (gone.has(c.line) ? [] : [c]) : partsOf(c, (line) => !gone.has(line)));
    return { ...face, contours };
}

/** SVG path data for a contour. */
function toSvgPath(c: Contour, height: number): string {
    const n = (v: number) => String(Number(v.toFixed(5)));
    const pt = (x: number, y: number) => `${n(x)} ${n(height - y)}`;
    if (c.kind === "circle") {
        const r = n(c.radius);
        const west = pt(c.x - c.radius, c.y);
        return `M${west}A${r} ${r} 0 1 0 ${pt(c.x + c.radius, c.y)}A${r} ${r} 0 1 0 ${west}Z`;
    }
    const { vertices, closed } = c;
    const steps = (closed ? vertices : vertices.slice(0, -1)).map((a, i) => {
        const b = vertices[(i + 1) % vertices.length];
        if (!a.bulge) return `L${pt(b.x, b.y)}`;
        const r = n(arcOf(a, b).r);
        return `A${r} ${r} 0 ${Math.abs(a.bulge) > 1 ? 1 : 0} ${a.bulge > 0 ? 0 : 1} ${pt(b.x, b.y)}`;
    });
    return `M${pt(vertices[0].x, vertices[0].y)}${steps.join("")}${closed ? "Z" : ""}`;
}

/** A contour for the preview, as SVG path data: the whole, and each line by itself. */
export interface PreviewContour {
    hole: boolean;
    path: string;
    lines: { line: number; path: string }[];
}

/** The preview is made from the same contours as the DXF. */
export function toPreview(face: FlatFace): PreviewContour[] {
    return face.contours.map((c) => {
        const path = toSvgPath(c, face.height);
        if (c.kind === "circle") return { hole: c.hole, path, lines: [{ line: c.line, path }] };
        const lines = [...new Set(c.vertices.map((v) => v.line))];
        return {
            hole: c.hole,
            path,
            lines: lines.map((line) => ({ line, path: toSvgPath(partsOf(c, (l) => l === line)[0], face.height) })),
        };
    });
}
