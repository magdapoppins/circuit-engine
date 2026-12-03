// A link as a QR code: the dark modules as one SVG path. Library: qrcode-generator (MIT), see CREDITS.md.
import qrcode from "qrcode-generator";

export interface QrMatrix {
  /** Modules per side, without the quiet zone. */
  size: number;
  /** Path data in module units, origin at the top-left module. */
  path: string;
}

export function qrMatrix(text: string): QrMatrix {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  let path = "";
  for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) if (qr.isDark(row, col)) path += `M${col} ${row}h1v1h-1z`;
  return { size, path };
}
