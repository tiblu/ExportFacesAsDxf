/** File name rules. No Fusion API in here. */

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Makes a component or body name safe to use in a file name. */
export const cleanName = (name: string) => name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim();

/** Says what is wrong with a file name (without .dxf), or returns "" if it is fine. */
export function nameProblem(name: string): string {
    if (!name.trim()) return "Enter a file name";
    if (/[\\/:*?"<>|\u0000-\u001f]/.test(name)) return 'Can’t use \\ / : * ? " < > |';
    if (RESERVED.test(name.trim())) return "Windows doesn’t allow this name";
    return "";
}
