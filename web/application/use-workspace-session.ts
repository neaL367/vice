"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { WorkspaceSession } from "./session";

/**
 * The only React binding to the application session.
 * State comes from the store (one immutable object); actions are the session's
 * methods. Components never own processing state or lifecycle.
 */
export function useWorkspaceSession() {
  const [session] = useState(() => new WorkspaceSession());
  const state = useSyncExternalStore(session.subscribe, session.getState, session.getState);
  useEffect(() => {
    session.start();
    return () => session.dispose();
  }, [session]);
  return { state, session };
}
