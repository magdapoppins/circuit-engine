import type { Metadata } from "next";
import type { ReactNode } from "react";
import { SiteNav } from "@/components/firstack/SiteNav";
import "./library.css";

export const metadata: Metadata = { title: "Library · CIRCUIT ENGINE" };

export default function LibraryLayout({ children }: { children: ReactNode }) {
  return (
    <div className="fa-page">
      <main className="fa-main">
        <div className="fa-topnav"><SiteNav current="library" /></div>
        {children}
      </main>
    </div>
  );
}
