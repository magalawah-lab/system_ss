"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "../context/SupabaseAuthContext";

// After 15 minutes without activity the user is signed out. The last minute is a
// countdown they can cancel, so a forgotten tab does not silently kick them out
// mid-task.
const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const WARNING_MS = 60 * 1000;

// The last-activity timestamp is shared through localStorage so every open tab
// runs on one clock: activity in any tab keeps them all alive, and they expire
// together.
const ACTIVITY_KEY = "bsss:last-activity";

// Writing on every mousemove would thrash localStorage, so writes are throttled.
// This tab still tracks its own activity precisely in memory.
const ACTIVITY_WRITE_THROTTLE_MS = 5000;

const ACTIVITY_EVENTS = ["mousedown", "keydown", "touchstart", "scroll", "wheel", "pointerdown"];

// Where a timed-out user is sent, so the login page can say why.
export const TIMEOUT_REDIRECT = "/login?reason=timeout";

function readSharedActivity(): number {
  try {
    const value = Number(window.localStorage.getItem(ACTIVITY_KEY));
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

function writeSharedActivity(timestamp: number) {
  try {
    window.localStorage.setItem(ACTIVITY_KEY, String(timestamp));
  } catch {
    // Storage can be blocked (private mode); the in-memory clock still applies.
  }
}

function clearSharedActivity() {
  try {
    window.localStorage.removeItem(ACTIVITY_KEY);
  } catch {
    // Ignore storage failures.
  }
}

export default function SessionTimeoutGuard() {
  const { isAuthenticated, logout } = useAuth();
  const router = useRouter();

  const [secondsRemaining, setSecondsRemaining] = useState<number | null>(null);

  const lastActivityRef = useRef(Date.now());
  const lastWriteRef = useRef(0);
  const signingOutRef = useRef(false);

  const recordActivity = useCallback(() => {
    const now = Date.now();
    lastActivityRef.current = now;

    if (now - lastWriteRef.current < ACTIVITY_WRITE_THROTTLE_MS) return;
    lastWriteRef.current = now;
    writeSharedActivity(now);
  }, []);

  const expireSession = useCallback(async () => {
    if (signingOutRef.current) return;
    signingOutRef.current = true;
    setSecondsRemaining(null);

    // Dropping the shared stamp makes every other open tab expire on its next
    // tick, so signing out of one tab signs out all of them.
    clearSharedActivity();

    await logout();
    router.replace(TIMEOUT_REDIRECT);
  }, [logout, router]);

  // Kept in a ref so the ticker below never has to restart when logout changes.
  const expireRef = useRef(expireSession);
  useEffect(() => {
    expireRef.current = expireSession;
  }, [expireSession]);

  // A session starts with a full window of time. Every click, key press or scroll
  // pushes the clock forward.
  useEffect(() => {
    if (!isAuthenticated) return;

    signingOutRef.current = false;
    lastWriteRef.current = 0;
    recordActivity();

    ACTIVITY_EVENTS.forEach((eventName) =>
      window.addEventListener(eventName, recordActivity, { capture: true, passive: true })
    );

    return () => {
      ACTIVITY_EVENTS.forEach((eventName) =>
        window.removeEventListener(eventName, recordActivity, { capture: true })
      );
    };
  }, [isAuthenticated, recordActivity]);

  // Compare against the shared clock once a second.
  useEffect(() => {
    if (!isAuthenticated) {
      setSecondsRemaining(null);
      return;
    }

    const tick = () => {
      // This tab's own clock, or the shared one, whichever saw activity last.
      const lastActivity = Math.max(lastActivityRef.current, readSharedActivity());
      const remaining = IDLE_TIMEOUT_MS - (Date.now() - lastActivity);

      if (remaining <= 0) {
        expireRef.current();
        return;
      }

      setSecondsRemaining(remaining <= WARNING_MS ? Math.ceil(remaining / 1000) : null);
    };

    tick();
    const interval = window.setInterval(tick, 1000);
    return () => window.clearInterval(interval);
  }, [isAuthenticated]);

  const staySignedIn = useCallback(() => {
    lastActivityRef.current = Date.now();
    // Bypass the write throttle so the other tabs are told about this too.
    lastWriteRef.current = 0;
    recordActivity();
    setSecondsRemaining(null);
  }, [recordActivity]);

  if (!isAuthenticated || secondsRemaining === null) return null;

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="session-timeout-title"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.5)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 2000,
        padding: "1rem",
      }}
    >
      <div
        style={{
          background: "#fff",
          borderRadius: "8px",
          padding: "1.5rem",
          width: "100%",
          maxWidth: "420px",
          boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
        }}
      >
        <h3 id="session-timeout-title" style={{ margin: "0 0 0.5rem 0" }}>
          Still there?
        </h3>
        <p style={{ margin: "0 0 1rem 0", color: "#374151" }}>
          You will be signed out in{" "}
          <strong>{secondsRemaining}</strong> second{secondsRemaining === 1 ? "" : "s"} because no
          activity was detected. Anyone at this computer will lose access to the system.
        </p>
        <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={staySignedIn}
            autoFocus
            style={{
              padding: "0.5rem 1rem",
              background: "#2563eb",
              color: "white",
              border: "none",
              borderRadius: "6px",
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            Stay signed in
          </button>
          <button
            type="button"
            onClick={expireSession}
            style={{
              padding: "0.5rem 1rem",
              background: "white",
              color: "#374151",
              border: "1px solid #d1d5db",
              borderRadius: "6px",
              cursor: "pointer",
            }}
          >
            Sign out now
          </button>
        </div>
      </div>
    </div>
  );
}
