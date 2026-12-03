import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./tokens.css";
import "./screen.css";

export const metadata: Metadata = {
  title: "CIRCUIT ENGINE",
  description: "First contact, or your credit back.",
  icons: { icon: "/favicon.ico" },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
