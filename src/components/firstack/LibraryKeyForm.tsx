"use client";
import { useState } from "react";
import { apiKeyStore } from "@/lib/ui/apiKeyStore";
import { useLibraryKey } from "./usePartRun";

/** Stores a customer key in this browser without putting it into a page or URL. */
export function LibraryKeyForm() {
  const apiKey = useLibraryKey();
  const [draft, setDraft] = useState("");
  const key = draft.trim();

  return (
    <form
      aria-label="Library API key"
      onSubmit={(event) => {
        event.preventDefault();
        if (!key) return;
        apiKeyStore.set(key);
        setDraft("");
      }}
    >
      <label>
        Your API key{" "}
        <input type="password" autoComplete="off" value={draft} onChange={(event) => setDraft(event.target.value)} />
      </label>{" "}
      <button type="submit" disabled={!key}>Save key</button>{" "}
      <button type="button" disabled={!apiKey && !draft} onClick={() => {
        apiKeyStore.set("");
        setDraft("");
      }}>Clear key</button>
      <p className="fa-note" role="status">{apiKey ? "Key saved in this browser." : "Add your customer key to see your runs and use library actions."}</p>
    </form>
  );
}
