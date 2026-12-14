/** Writes flat contours as a DXF (AutoCAD 2000) file. No Fusion API in here. */

import type { FlatFace } from "./geometry";

export type Unit = "mm" | "cm" | "m" | "in" | "ft";

/** How long one cm is in each unit, and the unit's number in the DXF header. */
const UNITS: Record<Unit, { perCm: number; code: number; metric: 0 | 1 }> = {
    mm: { perCm: 10, code: 4, metric: 1 },
    cm: { perCm: 1, code: 5, metric: 1 },
    m: { perCm: 0.01, code: 6, metric: 1 },
    in: { perCm: 1 / 2.54, code: 1, metric: 0 },
    ft: { perCm: 1 / 30.48, code: 2, metric: 0 },
};

export const isUnit = (value: unknown): value is Unit => typeof value === "string" && Object.keys(UNITS).includes(value);

export function toDxf(face: FlatFace, unit: Unit): string {
    const { perCm, code, metric } = UNITS[unit];
    const out: string[] = [];
    const put = (...pairs: (string | number)[]) => {
        for (let i = 0; i < pairs.length; i += 2) out.push(String(pairs[i]), String(pairs[i + 1]));
    };
    const num = (v: number) => {
        const s = v.toFixed(8).replace(/0+$/, "").replace(/\.$/, ".0");
        return s === "-0.0" ? "0.0" : s;
    };
    const len = (v: number) => num(v * perCm);
    let last = 0x20; // Handles below this are used by the fixed parts of the file.
    const handle = () => (++last).toString(16).toUpperCase();

    const entities: (() => void)[] = face.contours.map((c) => () => {
        if (c.kind === "circle") {
            put(0, "CIRCLE", 5, handle(), 330, "1F", 100, "AcDbEntity", 8, "0", 100, "AcDbCircle");
            put(10, len(c.x), 20, len(c.y), 30, "0.0", 40, len(c.radius));
            return;
        }
        put(0, "LWPOLYLINE", 5, handle(), 330, "1F", 100, "AcDbEntity", 8, "0", 100, "AcDbPolyline");
        put(90, c.vertices.length, 70, c.closed ? 1 : 0);
        for (const v of c.vertices) {
            put(10, len(v.x), 20, len(v.y));
            if (v.bulge) put(42, num(v.bulge));
        }
    });

    const table = (name: string, h: string, count: number, records: () => void) => {
        put(0, "TABLE", 2, name, 5, h, 330, "0", 100, "AcDbSymbolTable", 70, count);
        if (name === "DIMSTYLE") put(100, "AcDbDimStyleTable");
        records();
        put(0, "ENDTAB");
    };

    put(0, "SECTION", 2, "HEADER", 9, "$ACADVER", 1, "AC1015");
    put(9, "$HANDSEED", 5, (last + face.contours.length + 1).toString(16).toUpperCase());
    put(9, "$INSUNITS", 70, code, 9, "$MEASUREMENT", 70, metric);
    put(9, "$EXTMIN", 10, "0.0", 20, "0.0", 30, "0.0");
    put(9, "$EXTMAX", 10, len(face.width), 20, len(face.height), 30, "0.0");
    put(0, "ENDSEC", 0, "SECTION", 2, "CLASSES", 0, "ENDSEC");

    put(0, "SECTION", 2, "TABLES");
    table("VPORT", "8", 1, () => {
        const size = Math.max(face.width, face.height);
        put(0, "VPORT", 5, "10", 330, "8", 100, "AcDbSymbolTableRecord", 100, "AcDbViewportTableRecord", 2, "*Active", 70, 0);
        put(10, "0.0", 20, "0.0", 11, "1.0", 21, "1.0", 12, len(face.width / 2), 22, len(face.height / 2));
        put(16, "0.0", 26, "0.0", 36, "1.0", 17, "0.0", 27, "0.0", 37, "0.0", 40, len(size * 1.2), 41, "1.5", 42, "50.0");
    });
    table("LTYPE", "5", 3, () => {
        for (const [h, name] of [["14", "ByBlock"], ["15", "ByLayer"], ["16", "Continuous"]]) {
            put(0, "LTYPE", 5, h, 330, "5", 100, "AcDbSymbolTableRecord", 100, "AcDbLinetypeTableRecord");
            put(2, name, 70, 0, 3, "", 72, 65, 73, 0, 40, "0.0");
        }
    });
    table("LAYER", "2", 1, () => {
        put(0, "LAYER", 5, "11", 330, "2", 100, "AcDbSymbolTableRecord", 100, "AcDbLayerTableRecord");
        put(2, "0", 70, 0, 62, 7, 6, "Continuous", 370, -3, 390, "F");
    });
    table("STYLE", "3", 1, () => {
        put(0, "STYLE", 5, "12", 330, "3", 100, "AcDbSymbolTableRecord", 100, "AcDbTextStyleTableRecord");
        put(2, "Standard", 70, 0, 40, "0.0", 41, "1.0", 50, "0.0", 71, 0, 42, "2.5", 3, "txt", 4, "");
    });
    table("VIEW", "6", 0, () => {});
    table("UCS", "7", 0, () => {});
    table("APPID", "9", 1, () => {
        put(0, "APPID", 5, "13", 330, "9", 100, "AcDbSymbolTableRecord", 100, "AcDbRegAppTableRecord", 2, "ACAD", 70, 0);
    });
    table("DIMSTYLE", "A", 1, () => {
        put(0, "DIMSTYLE", 105, "17", 330, "A", 100, "AcDbSymbolTableRecord", 100, "AcDbDimStyleTableRecord", 2, "Standard", 70, 0);
    });
    const blocks = [["1F", "20", "*Model_Space", "1A"], ["1B", "1C", "*Paper_Space", "1D"]];
    table("BLOCK_RECORD", "1", 2, () => {
        for (const [h, , name] of blocks) {
            put(0, "BLOCK_RECORD", 5, h, 330, "1", 100, "AcDbSymbolTableRecord", 100, "AcDbBlockTableRecord", 2, name, 340, "0");
        }
    });
    put(0, "ENDSEC", 0, "SECTION", 2, "BLOCKS");
    for (const [owner, begin, name, end] of blocks) {
        put(0, "BLOCK", 5, begin, 330, owner, 100, "AcDbEntity", 8, "0", 100, "AcDbBlockBegin");
        put(2, name, 70, 0, 10, "0.0", 20, "0.0", 30, "0.0", 3, name, 1, "");
        put(0, "ENDBLK", 5, end, 330, owner, 100, "AcDbEntity", 8, "0", 100, "AcDbBlockEnd");
    }
    put(0, "ENDSEC", 0, "SECTION", 2, "ENTITIES");
    for (const write of entities) write();
    put(0, "ENDSEC", 0, "SECTION", 2, "OBJECTS");
    put(0, "DICTIONARY", 5, "C", 330, "0", 100, "AcDbDictionary", 281, 1, 3, "ACAD_GROUP", 350, "D", 3, "ACAD_PLOTSTYLENAME", 350, "E");
    put(0, "DICTIONARY", 5, "D", 330, "C", 100, "AcDbDictionary", 281, 1);
    put(0, "ACDBDICTIONARYWDFLT", 5, "E", 330, "C", 100, "AcDbDictionary", 281, 1, 3, "Normal", 350, "F", 100, "AcDbDictionaryWithDefault", 340, "F");
    put(0, "ACDBPLACEHOLDER", 5, "F", 330, "E");
    put(0, "ENDSEC", 0, "EOF");
    return out.join("\r\n") + "\r\n";
}
