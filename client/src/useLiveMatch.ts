import { useCallback, useEffect, useRef, useState } from "react";
import { api, wsUrl, ApiError } from "./api";
import { Ball, BallMsg, LeaderboardEntry, ChatMsg, MatchState, WsMsg, CommentaryItem } from "./types";

export type LiveStatus = "loading" | "connecting" | "live" | "reconnecting" | "error";

const FEED_LIMIT = 300; // keep the DOM light; the server keeps full history

function ballsToOvers(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function runRate(runs: number, legalBalls: number): number {
  if (legalBalls === 0) return 0;
  return Number((runs / (legalBalls / 6)).toFixed(2));
}

/** Apply one delivery to the scoreboard snapshot (mirrors server scoring). */
function applyBall(m: MatchState, b: BallMsg): MatchState {
  const runs = m.score.runs + b.totalRuns;
  const wickets = m.score.wickets + (b.wicket ? 1 : 0);
  const legalBalls = m.legalBalls + (b.legal ? 1 : 0);
  return {
    ...m,
    score: { runs, wickets },
    legalBalls,
    overs: ballsToOvers(legalBalls),
    runRate: runRate(runs, legalBalls),
    currentOver: b.over,
    openOver: Math.min(b.over + 1, m.maxOvers),
    seq: b.seq,
    gameNo: b.gameNo,
    inningsDone: b.gameNo !== m.gameNo ? m.inningsDone : m.inningsDone,
  };
}

export interface LiveMatch {
  match: MatchState | null;
  balls: Ball[];
  commentary: Record<number, CommentaryItem>;
  leaderboard: LeaderboardEntry[];
  chat: ChatMsg[];
  status: LiveStatus;
  error: string | null;
  lastSeq: number;
  refetch(): void;
  /**
   * Send a chat message (M5). Resolves with the send result so the panel can
   * show moderation/rate-limit errors; on success the message is appended
   * locally (the WS echo is deduped by id).
   */
  sendChat(text: string): Promise<{ ok: true } | { ok: false; status: number; message: string }>;
  /** Ask the match assistant a question (M6). */
  ask(question: string): Promise<{ ok: true; answer: string } | { ok: false; status: number; message: string }>;
}

/**
 * Owns the match lifecycle: REST bootstrap, WebSocket with exponential
 * backoff + jitter reconnect (since=<lastSeq>), duplicate suppression and
 * gap detection (REST refetch when a seq is skipped).
 */
export function useLiveMatch(matchId: string): LiveMatch {
  const [match, setMatch] = useState<MatchState | null>(null);
  const [balls, setBalls] = useState<Ball[]>([]);
  const [commentary, setCommentary] = useState<Record<number, CommentaryItem>>({});
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [chat, setChat] = useState<ChatMsg[]>([]);
  const [status, setStatus] = useState<LiveStatus>("loading");
  const [error, setError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const lastSeqRef = useRef(0);
  const attemptRef = useRef(0);
  const disposedRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const gapRef = useRef(false);
  const pendingRef = useRef<BallMsg[]>([]);
  const bootstrappedRef = useRef(false);
  const matchRef = useRef<MatchState | null>(null);
  const refreshTimerRef = useRef<number | null>(null);

  matchRef.current = match;

  const appendBall = useCallback((b: Ball) => {
    setBalls((prev) => {
      const next = prev.length >= FEED_LIMIT ? prev.slice(prev.length - FEED_LIMIT + 1) : prev.slice();
      next.push(b);
      return next;
    });
    if (b.wicket || (b.legal && b.ballInOver === 6)) {
      // New batter / new bowler appear only on the server - resync shortly.
      if (refreshTimerRef.current) window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = window.setTimeout(() => void refreshMatch(), 600);
    }
  }, []);

  const refreshMatch = useCallback(async () => {
    try {
      const r = await api<{ match: MatchState }>(`/matches/${matchId}`);
      if (disposedRef.current) return;
      setMatch(r.match);
      matchRef.current = r.match;
    } catch (e) {
      if (!disposedRef.current) setError(e instanceof Error ? e.message : "Failed to load match");
    }
  }, [matchId]);

  /* ---------------- gap handling ---------------- */

  const handleBall = useCallback(
    (b: BallMsg) => {
      if (gapRef.current) {
        pendingRef.current.push(b);
        return;
      }
      if (b.seq <= lastSeqRef.current) return; // duplicate - ignore (M3)

      if (b.seq === lastSeqRef.current + 1) {
        lastSeqRef.current = b.seq;
        appendBall(b);
        const m = matchRef.current;
        if (m && b.gameNo === m.gameNo) setMatch(applyBall(m, b));
        else if (m) void refreshMatch(); // new game - resync score
        // drain anything queued while a gap refetch was in flight
        const queued = pendingRef.current;
        if (queued.length) {
          pendingRef.current = [];
          for (const q of queued) handleBall(q);
        }
        return;
      }

      // GAP: we skipped at least one seq - refetch everything after lastSeq.
      gapRef.current = true;
      api<{ balls: Ball[] }>(`/matches/${matchId}/balls?since=${lastSeqRef.current}`)
        .then((r) => {
          for (const nb of r.balls) {
            if (nb.seq > lastSeqRef.current) {
              lastSeqRef.current = nb.seq;
              appendBall(nb);
            }
          }
        })
        .catch(() => {
          if (!disposedRef.current) setStatus("error");
        })
        .finally(() => {
          gapRef.current = false;
          const queued = pendingRef.current;
          if (queued.length) {
            pendingRef.current = [];
            for (const q of queued) handleBall(q);
          }
        });
    },
    [appendBall, matchId, refreshMatch]
  );

  /* ---------------- websocket ---------------- */

  const connect = useCallback(() => {
    if (disposedRef.current) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl(`/ws?matchId=${encodeURIComponent(matchId)}&since=${lastSeqRef.current}`));
    } catch {
      scheduleReconnect();
      return;
    }
    wsRef.current = ws;

    ws.onopen = () => {
      // status becomes 'live' when the server says ready
    };

    ws.onmessage = (ev) => {
      let msg: WsMsg;
      try {
        msg = JSON.parse(ev.data as string) as WsMsg;
      } catch {
        return;
      }
      switch (msg.type) {
        case "ready": {
          attemptRef.current = 0;
          if (msg.lastSeq < lastSeqRef.current) {
            // Server is behind us (data rollback) - reset to its tip.
            lastSeqRef.current = msg.lastSeq;
            setBalls((prev) => prev.filter((b) => b.seq <= msg.lastSeq));
          }
          setStatus("live");
          setError(null);
          void refreshMatch(); // resync everything after replay
          break;
        }
        case "ball":
          handleBall(msg);
          break;
        case "commentary":
          setCommentary((prev) => ({ ...prev, [msg.seq]: { text: msg.text, fallback: msg.fallback } }));
          break;
        case "leaderboard":
          setLeaderboard(msg.entries);
          break;
        case "chat":
          setChat((prev) => (prev.some((c) => c.id === msg.id) ? prev : [...prev, msg]));
          break;
        case "error":
          setError(msg.message);
          break;
      }
    };

    ws.onclose = () => {
      if (disposedRef.current) return;
      setStatus("reconnecting");
      scheduleReconnect();
    };

    ws.onerror = () => {
      /* close handler drives the retry */
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matchId, handleBall, refreshMatch]);

  const scheduleReconnect = useCallback(() => {
    if (disposedRef.current) return;
    attemptRef.current += 1;
    const base = Math.min(30_000, 1000 * 2 ** Math.min(attemptRef.current, 5));
    const delay = base * (0.5 + Math.random() * 0.5); // full jitter: 50-150% of base
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(connect, delay);
  }, [connect]);

  /* ---------------- bootstrap ---------------- */

  useEffect(() => {
    disposedRef.current = false;
    bootstrappedRef.current = false;
    setStatus("loading");
    setBalls([]);
    setCommentary({});
    setChat([]);
    setLeaderboard([]);

    (async () => {
      try {
        const r = await api<{ match: MatchState }>(`/matches/${matchId}`);
        if (disposedRef.current) return;
        setMatch(r.match);
        matchRef.current = r.match;
        const tip = Math.max(r.match.seq, 0);
        lastSeqRef.current = tip;

        // recent feed (last ~100 balls) - contract: ascending after since
        const from = Math.max(0, tip - 100);
        const fb = await api<{ balls: Ball[] }>(`/matches/${matchId}/balls?since=${from}`);
        if (disposedRef.current) return;
        const seen = new Set<number>();
        const initial: Ball[] = [];
        for (const b of fb.balls) {
          if (b.seq > lastSeqRef.current) lastSeqRef.current = b.seq;
          if (!seen.has(b.seq)) {
            seen.add(b.seq);
            initial.push(b);
          }
        }
        setBalls(initial);

        // initial leaderboard (WS pushes updates from here on)
        try {
          const lb = await api<{ leaderboard: LeaderboardEntry[] }>(`/matches/${matchId}/leaderboard`);
          if (!disposedRef.current) setLeaderboard(lb.leaderboard);
        } catch {
          /* non-fatal: WS broadcasts will still fill it in */
        }

        // recent chat history (WS pushes new messages from here on)
        try {
          const ch = await api<{ messages: ChatMsg[] }>(`/matches/${matchId}/chat`);
          if (!disposedRef.current) {
            setChat(ch.messages.map((m) => ({ ...m, type: "chat" as const })));
          }
        } catch {
          /* non-fatal: chat is optional context */
        }

        bootstrappedRef.current = true;
        setStatus("connecting");
        connect();
      } catch (e) {
        if (!disposedRef.current) {
          setError(e instanceof Error ? e.message : "Failed to load match");
          setStatus("error");
        }
      }
    })();

    return () => {
      disposedRef.current = true;
      if (timerRef.current) window.clearTimeout(timerRef.current);
      if (refreshTimerRef.current) window.clearTimeout(refreshTimerRef.current);
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }
    };
  }, [matchId, connect]);

  const refetch = useCallback(() => {
    setError(null);
    setStatus("connecting");
    void refreshMatch().then(() => {
      if (disposedRef.current) return;
      if (wsRef.current?.readyState !== WebSocket.OPEN) connect();
    });
  }, [connect, refreshMatch]);

  const sendChat = useCallback(
    async (text: string): Promise<{ ok: true } | { ok: false; status: number; message: string }> => {
      try {
        const r = await api<{ message: ChatMsg }>(`/matches/${matchId}/chat`, {
          method: "POST",
          body: { text },
        });
        const msg: ChatMsg = { ...r.message, type: "chat" };
        // Append locally; the WS echo arrives with the same id and is deduped.
        setChat((prev) => (prev.some((c) => c.id === msg.id) ? prev : [...prev, msg]));
        return { ok: true };
      } catch (e) {
        if (e instanceof ApiError) return { ok: false, status: e.status, message: e.message };
        return { ok: false, status: 0, message: "Could not reach the server - try again." };
      }
    },
    [matchId]
  );

  const ask = useCallback(
    async (question: string): Promise<{ ok: true; answer: string } | { ok: false; status: number; message: string }> => {
      try {
        const r = await api<{ answer: string }>(`/matches/${matchId}/ask`, {
          method: "POST",
          body: { question },
        });
        return { ok: true, answer: r.answer };
      } catch (e) {
        if (e instanceof ApiError) return { ok: false, status: e.status, message: e.message };
        return { ok: false, status: 0, message: "Could not reach the server - try again." };
      }
    },
    [matchId]
  );

  return {
    match,
    balls,
    commentary,
    leaderboard,
    chat,
    status,
    error,
    lastSeq: lastSeqRef.current,
    refetch,
    sendChat,
    ask,
  };
}
