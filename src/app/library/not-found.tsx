import Link from "next/link";

export default function PartNotFound() {
  return (
    <>
      <h1>Not in the library</h1>
      <p>CIRCUIT ENGINE has no kit and no recorded run for this part number. <Link href="/library">Back to the library</Link>, where &quot;Request a part&quot; starts a kit run for it.</p>
    </>
  );
}
