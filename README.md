# ExportFacesAsDxf

A Fusion (Fusion 360) add-in that saves the flat faces you select as DXF files for laser cutting, one file per face.

- Select any number of flat faces, from any component.
- See a preview of the paths and the size of each part before you export.
- Click any line in the preview to leave it out of the file, and click it again to put it back.
- Edit every file name. The default is `<component name>-<body name>.dxf`.
- Export in millimeters, centimeters, meters, inches or feet. The default is your design's unit.

## Install

1. Download [ExportFacesAsDxf.zip](https://github.com/tiblu/ExportFacesAsDxf/releases/latest/download/ExportFacesAsDxf.zip).
2. Unzip it somewhere it can stay, such as your Documents folder. Fusion runs the add-in from there, so don't delete or move the folder afterwards.
   On Windows, right-click the file and choose **Extract All**. Opening the ZIP file without extracting it isn't enough.
3. In Fusion, open **Utilities > Add-Ins > Scripts and Add-Ins**.
4. Click **+**, choose **Script or add-in from device**, and pick the `ExportFacesAsDxf` folder that contains `ExportFacesAsDxf.manifest`.
5. Select **ExportFacesAsDxf** in the list and run it. Turn on **Run on Startup** to have its button there every time Fusion starts.

Fusion may ask for permission to read the add-in's dialog page and to save files in the folder you choose.

**To update,** stop the add-in, replace the files in the folder with the ones from the new ZIP, and run it again.

**To remove it,** stop the add-in, unlink it in **Scripts and Add-Ins**, and delete the folder.

If it doesn't start, update Fusion first: the add-in needs a version that can run TypeScript add-ins.

## Use

1. In the Design workspace, click **Export faces as DXF** in **Utilities > Add-Ins**.
2. Click the faces you want to cut.
3. Check the previews. In the large preview, click any line you don't want cut, or click inside a hole to remove the whole hole. Change the file names if you like.
4. Check the units, choose a folder and click **Export**.

If a file with the same name is already in the folder, the add-in warns you before replacing it. It can't do that if Fusion isn't allowed to read the folder.

If the dialog is too small to show everything, it's probably collapsed to a tab at the side of the window. Click **«** above the tab to expand it.

## What's in the DXF

- The outline of the face and its holes, except the lines you removed, with the holes first so they're cut before the part comes loose.
- Circles and closed polylines, or open ones where you removed a line, all on layer `0`. Arcs stay true arcs. Splines and ellipses become short straight lines, at most 0.005 mm off the curve.
- The part as seen from outside the body, never mirrored. Its longest straight outer edge is lined up with the page, and its lower left corner is at 0,0.
- AutoCAD 2000 format (`AC1015`), with the unit stored in the file.

Sketches, points, construction geometry and projected geometry aren't exported. The paths aren't adjusted for the width of the laser cut (kerf).

**Check the size before you cut.** Some laser programs ignore the unit stored in a DXF. If a part comes in 10 or 25.4 times too large or too small, change the program's import unit or export in the unit it expects.

## Development

The add-in is written in TypeScript, which Fusion runs directly, so there's no build step.

| Path | Contents |
|---|---|
| `ExportFacesAsDxf/ExportFacesAsDxf.ts` | Everything that uses the Fusion API |
| `ExportFacesAsDxf/lib/` | Geometry, DXF writing, file names and paths, without the Fusion API |
| `ExportFacesAsDxf/ui/dialog.html` | The dialog page |
| `tests/lib.test.ts` | Tests for `lib/` |
| `tests/addin.test.ts` | Tests for the whole add-in, in a simulated Fusion |
| `tests/fusion.ts` | The simulated Fusion |

Run the tests with Node.js 22.18 or later. There's nothing to install:

```sh
node --test "tests/*.test.ts"
```

The simulated Fusion covers only what the add-in uses, and the dialog page isn't tested, so try changes in Fusion too.

To make the ZIP file for a release, run this on the committed version:

```sh
git archive --format=zip --output=ExportFacesAsDxf.zip HEAD ExportFacesAsDxf LICENSE
```

The add-in writes what it's doing to Fusion's **Text Commands** window, in lines that start with `Export faces as DXF:`.

So far it has only been used in Fusion on Windows. The manifest also allows macOS, but that's untested.

## License

[MIT](LICENSE)
