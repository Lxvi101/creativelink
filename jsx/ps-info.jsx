// Reports the active Photoshop document (used to size rasters before reading Illustrator).
function main(args) {
  if (!app.documents.length) return { hasDocument: false, resolution: 72 };
  var d = app.activeDocument;
  return { hasDocument: true, name: d.name, resolution: d.resolution, width: d.width.as("px"), height: d.height.as("px") };
}
