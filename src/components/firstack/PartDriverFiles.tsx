import type { ReactNode } from "react";
import type { PartFile } from "@/lib/library/types";

export interface PartDriverFilesProps {
  files: PartFile[];
  /** True when the viewer has a kept debit for the part, so the download answers. */
  released: boolean;
  note: string;
  /** The download control (a client component on the page). */
  action?: ReactNode;
}

/** The driver's file list with the release rule and the download control. */
export function PartDriverFiles({ files, released, note, action }: PartDriverFilesProps) {
  return (
    <div className="fa-files" data-released={released}>
      {files.length ? (
        <ul>
          {files.map((file) => <li key={file.path}><code>{file.path}</code> <small>{file.bytes} bytes</small></li>)}
        </ul>
      ) : null}
      <p className="fa-files-note">{note}</p>
      {action}
    </div>
  );
}
