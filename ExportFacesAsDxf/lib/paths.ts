/** Finding the add-in's folder and turning it into page addresses. No Fusion API in here. */

/**
 * Finds the folder `name` is in, in any text with a full path to it: a Windows or Mac path,
 * a file address, or a line of a stack trace. Returns it with forward slashes, or "" if it isn't there.
 */
export function folderIn(text: string, name: string): string {
    const plain = text.replace(/%5C/gi, "/").replace(/\\/g, "/");
    const marker = `/${name}/`;
    for (const line of plain.split("\n")) {
        const end = line.lastIndexOf(marker);
        if (end < 0) continue;
        const before = line.slice(0, end + marker.length - 1);
        const isAddress = /file:\/\//i.test(before);
        const match = before.match(/(?<![a-z])[a-z]:\/.*$/i) ?? before.match(isAddress ? /\/(?!\/)[^/].*$/ : /\/.*$/);
        if (!match) continue;
        const path = match[0].replace(/\/{2,}/g, "/");
        try {
            return isAddress ? decodeURIComponent(path) : path;
        } catch {
            return path;
        }
    }
    return "";
}

/** The address of a file. Plain paths don't work for pages: on Windows Fusion turns them into backslashes. */
export function fileAddress(folder: string, page: string): string {
    const url = `${folder}/${page}`.split("/").map((part) => (/^[a-z]:$/i.test(part) ? part : encodeURIComponent(part))).join("/");
    return `file://${url.startsWith("/") ? "" : "/"}${url}`;
}
