import { useState } from "react";

export type UiBuild =
  | { kind: "production"; filename: string }
  | { kind: "development" | "unavailable" };

export function identifyUiBuild(moduleUrl: string, isDevelopment: boolean): UiBuild {
  if (isDevelopment) return { kind: "development" };
  try {
    const filename = new URL(moduleUrl).pathname.split("/").pop();
    // Only expose the Vite entry filename, never its URL, origin, or parameters.
    if (filename && /^index-[A-Za-z0-9_-]+\.js$/.test(filename)) {
      return { kind: "production", filename };
    }
  } catch {
    // Nonstandard module URLs should not prevent application startup.
  }
  return { kind: "unavailable" };
}

export function UiBuildInfo({ build }: { build: UiBuild }) {
  const [copyStatus, setCopyStatus] = useState<"copied" | "denied" | null>(null);

  async function copyBuildInfo(filename: string) {
    try {
      await navigator.clipboard.writeText(filename);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("denied");
    }
  }

  return (
    <section className="ui-build-info" aria-label="UI build">
      <div className="ui-build-info-label">UI build</div>
      {build.kind === "production" ? (
        <>
          <input
            aria-label="UI build ID"
            className="ui-build-info-value"
            type="text"
            value={build.filename}
            readOnly
          />
          <button type="button" onClick={() => void copyBuildInfo(build.filename)}>
            Copy UI build info
          </button>
          <span className="ui-build-info-status" role="status">
            {copyStatus === "copied"
              ? "Build info copied."
              : copyStatus === "denied"
                ? "Couldn’t copy. Select the build ID to copy it manually."
                : ""}
          </span>
        </>
      ) : (
        <span className="ui-build-info-status">
          {build.kind === "development" ? "Development build" : "Build ID unavailable"}
        </span>
      )}
    </section>
  );
}
