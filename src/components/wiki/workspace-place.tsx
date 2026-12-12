"use client";

import { createContext, useContext } from "react";
import type { WorkspaceMapPlace } from "@/lib/wiki/workspace/workspace-url";

/** Only the shell reads the URL. A link never inherits unrelated search or citation fields. */
export const WorkspacePlace = createContext<WorkspaceMapPlace>({ member: null, feature: null });
export const useWorkspacePlace = () => useContext(WorkspacePlace);
