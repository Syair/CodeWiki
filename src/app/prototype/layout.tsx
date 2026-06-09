import { notFound } from "next/navigation";

/**
 * Prototype routes are design references for development only — ADR-0008
 * requires they never reach shipped users, so production builds 404 them.
 */
export default function PrototypeLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  if (process.env.NODE_ENV === "production") notFound();
  return <>{children}</>;
}
