import { FileQuestion } from "lucide-react";
import { Link } from "@/components/wiki/project-link";
import { PROJECT_HOME_URL } from "@/lib/wiki/page/page-url";

/**
 * App-wide 404 — most commonly reached when a /wiki/<slug> URL doesn't
 * exist in the currently-selected project. Always offer the way back in.
 */
export default function NotFound() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 py-24">
      <div className="flex size-14 items-center justify-center rounded-full bg-muted">
        <FileQuestion className="size-6 text-muted-foreground" />
      </div>
      <h1 className="text-xl font-semibold tracking-tight">
        Page not found
      </h1>
      <p className="max-w-sm text-center text-sm text-muted-foreground">
        This page doesn&apos;t exist in the current project&apos;s wiki — it
        may belong to another project, or it hasn&apos;t been generated yet.
      </p>
      <Link
        href={PROJECT_HOME_URL}
        className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
      >
        Back to the wiki
      </Link>
    </div>
  );
}
